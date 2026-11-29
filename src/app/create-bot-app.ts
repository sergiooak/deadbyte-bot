import {
  DeadByteEventNames,
  createCommandRegistry,
  type DeadByteBot,
  type DeadByteCommand,
  type DeadByteEventLogger,
  type ResolvedDeadByteConfig
} from '@deadbyte/runtime'
import { createMessageContext } from '../context/create-message-context.js'
import { ensureCommandEnabled } from '../middlewares/command-disabled.middleware.js'
import { runCommandWithBoundary } from '../middlewares/error-boundary.middleware.js'
import { ensureOwnerAllowed } from '../middlewares/owner-only.middleware.js'
import { CommandQueue } from '../queue/command-queue.js'
import { FfmpegService } from '../services/media/ffmpeg.service.js'
import { StickerCompressorService } from '../services/stickers/sticker-compressor.service.js'
import { StickerExifService } from '../services/stickers/sticker-exif.service.js'
import { StickerRendererService } from '../services/stickers/sticker-renderer.service.js'
import { StickerService } from '../services/stickers/sticker.service.js'
import { StickerLyService } from '../services/stickers/sticker-ly.service.js'
import { ReplyableService } from '../services/replyable/replyable.service.js'
import { SoundPreferencesService } from '../services/stickers/sound-preferences.service.js'
import { StickerAudioCacheService, cacheStickerAudio } from '../services/stickers/sticker-audio-cache.service.js'
import { registerReplyableHandlers } from '../services/replyable/register-handlers.js'
import { SpintaxService } from '../services/text/spintax.service.js'
import { GroupConfigService } from '../groups/group-config.service.js'
import { readBotEnv } from '../utils/env.js'
import type { WhatsappChatLike, WhatsappClientLike, WhatsappMessageLike } from '../whatsapp/whatsapp-adapter.js'
import { createMessageLogger } from '../logging/evlog.js'
import { currentTraceState, runWithTrace, setCommandErrorReporter, setTraceCommand, type MessageTrace } from '../logging/trace.js'
import { join } from 'pathe'
import type { CatchUpResult } from '../whatsapp/catch-up.js'
import { CheckpointStore } from '../whatsapp/checkpoint.js'

export type BotState = {
  status: 'created' | 'starting' | 'waiting_qr' | 'authenticated' | 'ready' | 'disconnected' | 'stopping' | 'stopped' | 'error'
  startedAt: number
  lastQr?: string
  /** Pareamento por número em andamento. Fica só em memória: o número não é persistido. */
  pairing?: {
    phoneNumber: string
    code: string
    updatedAt: string
  }
  /** Último reprocessamento de mensagens pendentes (whatsapp/catch-up.ts). */
  lastCatchUp?: CatchUpResult
}

export type BotApp = {
  bot: DeadByteBot
  config: ResolvedDeadByteConfig
  client: WhatsappClientLike
  events: DeadByteEventLogger
  state: BotState
  services: Record<string, unknown>
  handleMessage: (message: WhatsappMessageLike) => Promise<void>
  sendMessage: (chatId: string, text: string) => Promise<void>
  shutdown: () => Promise<void>
}

export function formatUptime(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m ${seconds % 60}s`
}

export function createBotApp(options: {
  bot: DeadByteBot
  config: ResolvedDeadByteConfig
  client: WhatsappClientLike
  events: DeadByteEventLogger
}): BotApp {
  const state: BotState = {
    status: 'created',
    startedAt: Date.now()
  }
  const queue = new CommandQueue()
  const env = readBotEnv()
  const ffmpeg = new FfmpegService({ ffmpegPath: env.FFMPEG_PATH, ffprobePath: env.FFPROBE_PATH })
  const stickers = new StickerService(
    new StickerRendererService(ffmpeg),
    new StickerExifService(),
    new StickerCompressorService(options.events),
    options.events
  )
  const spintax = new SpintaxService()
  const groupConfigs = new GroupConfigService()
  const stickerLy = new StickerLyService()
  const replyables = new ReplyableService()
  const checkpoints = new CheckpointStore(join(options.config.sessionPath, 'deadbyte-checkpoint.json'))
  const soundPreferences = new SoundPreferencesService(join(options.config.sessionPath, 'deadbyte-sound-preferences.json'))
  const stickerAudioCache = new StickerAudioCacheService(join(options.config.sessionPath, 'sticker-audio-cache'))
  // Ids recentes: evita processar duas vezes a mesma mensagem (evento ao vivo + reprocessamento).
  const recentMessageIds = new Set<string>()
  registerReplyableHandlers(replyables)
  const services: Record<string, unknown> = {
    stickers,
    stickerLy,
    ffmpeg,
    spintax,
    groupConfigs,
    replyables,
    checkpoints,
    soundPreferences,
    stickerAudioCache,
    whatsappClient: options.client,
    runtime: state,
    commands: options.bot.commands
  }
  const registry = createCommandRegistry(options.bot.commands, options.config)

  // Fecha o wide event da mensagem com o resultado, o comando e os passos.
  function finishMessageLog(wide: ReturnType<typeof createMessageLogger>, startedAt: number) {
    const context = wide.getContext() as { error?: unknown }
    const state = currentTraceState()
    const steps = state?.steps ?? []
    const outcome = context.error ? 'error' : steps.includes('command.executed') ? 'ok' : steps.includes('command.permission_denied') ? 'denied' : steps.includes('command.disabled') ? 'disabled' : steps.includes('command.matched') ? 'incomplete' : 'ignored'
    wide.set({ outcome, command: state?.command, steps, durationMs: Date.now() - startedAt })
    // Mensagem sem comando é ruído: só guarda se deu erro.
    if (outcome === 'ignored') wide.setLevel('debug')
    wide.emit()
  }

  setCommandErrorReporter((error) => {
    void options.events.emit({
      id: crypto.randomUUID(),
      name: 'command.error',
      level: 'error',
      instanceId: options.config.instanceId,
      message: error instanceof Error ? error.message : String(error),
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined
      },
      timestamp: new Date().toISOString()
    })
  })

  async function executeCommand(command: DeadByteCommand, rawMessage: WhatsappMessageLike): Promise<void> {
    const ctx = await createMessageContext(rawMessage, {
      client: options.client,
      config: options.config,
      services,
      spintax
    })

    if (!ctx.parsedCommand?.explicit && !command.supports.implicit) {
      return
    }

    if (!(await ensureCommandEnabled(command, ctx))) {
      await options.events.emit({
        id: crypto.randomUUID(),
        name: DeadByteEventNames.CommandDisabled,
        level: 'info',
        instanceId: options.config.instanceId,
        payload: { commandId: command.id },
        timestamp: new Date().toISOString()
      })
      return
    }

    if (!(await ensureOwnerAllowed(command, ctx))) {
      await options.events.emit({
        id: crypto.randomUUID(),
        name: DeadByteEventNames.CommandPermissionDenied,
        level: 'warn',
        instanceId: options.config.instanceId,
        payload: { commandId: command.id },
        timestamp: new Date().toISOString()
      })
      return
    }

    setTraceCommand({ id: command.id, alias: ctx.parsedCommand?.rawName, group: command.group })
    await options.events.emit({
      id: crypto.randomUUID(),
      name: DeadByteEventNames.CommandMatched,
      level: 'info',
      instanceId: options.config.instanceId,
      payload: { commandId: command.id, alias: ctx.parsedCommand?.rawName },
      timestamp: new Date().toISOString()
    })

    await runCommandWithBoundary(command, ctx, options.events)
  }

  return {
    bot: options.bot,
    config: options.config,
    client: options.client,
    events: options.events,
    state,
    services,
    async handleMessage(rawMessage) {
      const messageId = rawMessage.id?._serialized
      if (messageId) {
        if (recentMessageIds.has(messageId)) return
        recentMessageIds.add(messageId)
        if (recentMessageIds.size > 2000) recentMessageIds.delete(recentMessageIds.values().next().value as string)
      }
      await queue.enqueue(async () => {
        const previewContext = await createMessageContext(rawMessage, {
          client: options.client,
          config: options.config,
          services,
          spintax
        })

        const senderNumber = previewContext.sender.number?.replace(/\D/g, '')
        const trace: MessageTrace = {
          traceId: previewContext.message.id || crypto.randomUUID(),
          chat: { name: previewContext.chat.name, type: previewContext.chat.isGroup ? 'group' : 'private' },
          sender: {
            name: previewContext.sender.pushname || previewContext.sender.name,
            number: senderNumber || undefined
          },
          messageType: (rawMessage as { type?: string }).type
        }

        const wide = createMessageLogger(trace.traceId)
        wide.set({
          operation: 'message',
          instanceId: options.config.instanceId,
          chat: trace.chat,
          sender: trace.sender,
          messageType: trace.messageType,
          hasMedia: previewContext.message.hasMedia
        })
        const startedAt = Date.now()

        await runWithTrace(trace, wide, async () => {
        try {
        await options.events.emit({
          id: crypto.randomUUID(),
          name: DeadByteEventNames.MessageReceived,
          level: 'debug',
          instanceId: options.config.instanceId,
          payload: {
            messageId: previewContext.message.id,
            chatId: previewContext.chat.id,
            hasMedia: previewContext.message.hasMedia
          },
          timestamp: new Date().toISOString()
        })

        if (previewContext.chat.isGroup) {
          await groupConfigs.ensureLoaded(previewContext.services.rawChat as WhatsappChatLike)
        }

        // Guarda o som de toda figurinha com som que chega (alimenta o autofix)
        await cacheStickerAudio(rawMessage, stickerAudioCache)

        const isExplicit = previewContext.parsedCommand?.explicit === true
        const normalized = previewContext.parsedCommand?.normalizedName
        const registryMatch = isExplicit && normalized ? registry.byAlias.get(normalized) : undefined
        const candidates = registryMatch
          ? [registryMatch]
          : options.bot.commands.filter((command) => isExplicit || command.supports.implicit)

        for (const command of candidates) {
          const shouldRun = registryMatch ? true : await command.match(previewContext)
          if (!shouldRun) {
            continue
          }
          await executeCommand(command, rawMessage)
          return
        }

        await options.events.emit({
          id: crypto.randomUUID(),
          name: DeadByteEventNames.MessageIgnored,
          level: 'debug',
          instanceId: options.config.instanceId,
          payload: { reason: 'no_command_match' },
          timestamp: new Date().toISOString()
        })
        } catch (error) {
          wide.error(error instanceof Error ? error : String(error), { step: 'handleMessage' })
          throw error
        } finally {
          finishMessageLog(wide, startedAt)
          checkpoints.record(rawMessage, previewContext.chat.name)
        }
        })
      })
    },
    async sendMessage(chatId, text) {
      await options.client.sendMessage(chatId, spintax.render(text))
    },
    async shutdown() {
      state.status = 'stopping'
      await checkpoints.flush().catch(() => undefined)
      await options.client.destroy()
      state.status = 'stopped'
      await options.events.emit({
        id: crypto.randomUUID(),
        name: DeadByteEventNames.RuntimeStopped,
        level: 'info',
        instanceId: options.config.instanceId,
        timestamp: new Date().toISOString()
      })
    }
  }
}
