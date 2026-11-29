import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineCommand, type CommandContext } from '@deadbyte/runtime'
import { stickerSoundMessages } from '../../messages/sticker-sound.messages.js'
import type { BufferMedia } from '../../services/media/media.types.js'
import { getSoundSha256, isAudioMessageType, isVisualMessageType, readStickerExif } from '../../services/stickers/sticker-sound.js'
import { downloadMessageMedia } from '../../whatsapp/media.mapper.js'
import { matchesCommandAlias, matchesExplicitAlias } from '../../utils/commands.js'
import { reportCommandError } from '../../logging/trace.js'
import { joinAudioWithQuotedVisual, resetStickerMetadata, sendVisualWithAudio, soundServicesOf } from './sticker-sound.shared.js'

const ASSETS_DIR = join(fileURLToPath(import.meta.url), '..', '..', '..', 'assets')
/** Versoes do gemidao; o !gemidao alterna entre elas em cada chat. */
const GEMIDAO_FILES = ['gemidao-1.ogg', 'gemidao-2.ogg']
const OGG_OPUS = 'audio/ogg; codecs=opus'

export const STICKER_SOUND_REPLYABLE_TYPE = 'sticker.sound'

type SoundReplyPayload = { visualMessageId: string }

const gemidaoCache = new Map<string, Promise<BufferMedia>>()
// Proxima versao por chat: no mesmo chat elas se intercalam (1, 2, 1, 2...)
const nextGemidaoByChat = new Map<string, number>()

/** Indice da proxima versao do gemidao no chat, ja avancando para a seguinte. */
export function nextGemidaoIndex(chatId: string, total = GEMIDAO_FILES.length): number {
  const index = nextGemidaoByChat.get(chatId) ?? 0
  nextGemidaoByChat.set(chatId, (index + 1) % total)
  return index
}

function loadGemidao(chatId: string): Promise<BufferMedia> {
  const file = GEMIDAO_FILES[nextGemidaoIndex(chatId)]!
  if (!gemidaoCache.has(file)) {
    gemidaoCache.set(file, readFile(join(ASSETS_DIR, file)).then((buffer) => ({ buffer, mimeType: OGG_OPUS, filename: 'gemidao.ogg' })))
  }
  return gemidaoCache.get(file)!
}

/** Audio respondendo a figurinha/foto/video dispara sozinho no privado e em grupo com figurinha automatica. */
function canAutoAddSound(ctx: CommandContext): boolean {
  if (!ctx.chat.isGroup) return true
  return soundServicesOf(ctx).groupConfigs?.get(ctx.chat.id).sticker === true
}

/**
 * Coloca som numa figurinha, foto ou video.
 * - Audio respondendo a figurinha/foto/video (automatico no privado e em grupo com figurinha automatica).
 * - `!som` respondendo ao audio que respondeu a figurinha.
 * - `!som` respondendo a figurinha: o bot pede o audio.
 */
export const stickerSoundCommand = defineCommand({
  id: 'sticker.sound',
  group: 'sticker',
  name: 'Figurinha com som',
  description: 'Coloca um áudio numa figurinha, foto ou vídeo. Responda à figurinha com um áudio, ou use !som.',
  aliases: ['som', 'comsom'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 7,
  supports: { private: true, groups: true, implicit: true },
  configFields: [],
  async match(ctx) {
    if (ctx.parsedCommand?.explicit) return matchesCommandAlias(ctx, 'sticker.sound', stickerSoundCommand.aliases)
    return isAudioMessageType(ctx.message.type) && isVisualMessageType(ctx.quotedMessage?.type) && canAutoAddSound(ctx)
  },
  async run(ctx) {
    const services = soundServicesOf(ctx)
    try {
      // Audio respondendo a figurinha (sem comando)
      if (!ctx.parsedCommand?.explicit && services.rawMessage) {
        if (!(await joinAudioWithQuotedVisual(ctx, services, services.rawMessage))) {
          await ctx.reply(stickerSoundMessages.soundFailed)
        }
        return
      }

      const target = services.rawTargetMessage
      const isOwnMessage = target === services.rawMessage

      // !som respondendo ao audio (voz, arquivo ou documento) que respondeu a figurinha
      if (target && !isOwnMessage && (isAudioMessageType(target.type) || target.type === 'document')) {
        if (!(await joinAudioWithQuotedVisual(ctx, services, target))) {
          await ctx.reply(stickerSoundMessages.soundUsage)
        }
        return
      }

      // !som respondendo a figurinha/foto/video: pede o audio
      const targetId = target?.id?._serialized
      if (target && !isOwnMessage && targetId && isVisualMessageType(target.type) && services.sendReplyable) {
        await services.sendReplyable(stickerSoundMessages.soundAskAudio, {
          type: STICKER_SOUND_REPLYABLE_TYPE,
          payload: { visualMessageId: targetId } satisfies SoundReplyPayload
        })
        return
      }

      await ctx.reply(stickerSoundMessages.soundUsage)
    } catch (error) {
      reportCommandError(error)
      await ctx.reply(stickerSoundMessages.soundFailed)
    }
  }
})

/** Resposta (com audio) ao pedido do `!som`. */
export async function handleStickerSoundReply(ctx: CommandContext, payload: unknown): Promise<void> {
  const services = soundServicesOf(ctx)
  const maybeAudio = isAudioMessageType(ctx.message.type) || ctx.message.type === 'document'
  if (!maybeAudio || !services.rawMessage) {
    await ctx.reply(stickerSoundMessages.soundReplyNotAudio)
    return
  }

  const { visualMessageId } = payload as SoundReplyPayload
  const visual = await services.whatsappClient?.getMessageById?.(visualMessageId)
  if (!visual) {
    await ctx.reply(stickerSoundMessages.soundTargetGone)
    return
  }

  try {
    const audio = await downloadMessageMedia(services.rawMessage)
    if (!audio?.mimeType.startsWith('audio/')) {
      await ctx.reply(stickerSoundMessages.soundReplyNotAudio)
      return
    }
    if (!(await sendVisualWithAudio(ctx, services, visual, audio))) {
      await ctx.reply(stickerSoundMessages.soundFailed)
    }
  } catch (error) {
    reportCommandError(error)
    await ctx.reply(stickerSoundMessages.soundFailed)
  }
}

/** `!gemidao`: figurinha com o gemidao, ou so o audio quando usado sozinho. */
export const gemidaoCommand = defineCommand({
  id: 'sticker.gemidao',
  group: 'sticker',
  name: 'Gemidão',
  description: 'Coloca o gemidão em qualquer figurinha, foto ou vídeo. Sozinho, manda só o áudio.',
  aliases: ['gemidao'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 8,
  supports: { private: true, groups: true, implicit: false },
  configFields: [],
  async match(ctx) {
    return matchesExplicitAlias(ctx, 'sticker.gemidao', gemidaoCommand.aliases)
  },
  async run(ctx) {
    const services = soundServicesOf(ctx)
    try {
      const audio = await loadGemidao(ctx.chat.id)
      const target = services.rawTargetMessage

      // Sozinho (sem midia e sem responder nada): manda so o audio
      if (!target || (target === services.rawMessage && !target.hasMedia)) {
        await services.replyWithVoice?.(audio)
        return
      }

      if (!isVisualMessageType(target.type)) {
        await ctx.reply(stickerSoundMessages.gemidaoMissingMedia)
        return
      }

      if (!(await sendVisualWithAudio(ctx, services, target, audio))) {
        await ctx.reply(stickerSoundMessages.soundFailed)
      }
    } catch (error) {
      reportCommandError(error)
      await ctx.reply(stickerSoundMessages.soundFailed)
    }
  }
})

/** `!mudo`: mesma figurinha, sem o som. */
export const muteStickerCommand = defineCommand({
  id: 'sticker.mute',
  group: 'sticker',
  name: 'Tirar o som',
  description: 'Devolve a figurinha com som sem o áudio.',
  aliases: ['mudo', 'silencio', 'semsom'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 9,
  supports: { private: true, groups: true, implicit: false },
  configFields: [],
  async match(ctx) {
    return matchesExplicitAlias(ctx, 'sticker.mute', muteStickerCommand.aliases)
  },
  async run(ctx) {
    const services = soundServicesOf(ctx)
    if (services.rawTargetMessage?.type !== 'sticker') {
      await ctx.reply(stickerSoundMessages.muteMissing)
      return
    }
    try {
      const audio = await services.resolveTargetStickerAudio?.()
      if (!audio) {
        await ctx.reply(stickerSoundMessages.muteNoSound)
        return
      }
      const sticker = await services.resolveTargetMedia?.()
      if (!sticker) throw new Error('Sticker media is not available.')
      const webp = await resetStickerMetadata(ctx, services, sticker.buffer)
      await services.replyWithStickerAudio?.(webp, null, sticker.mimeType)
    } catch (error) {
      reportCommandError(error)
      await ctx.reply(stickerSoundMessages.soundFailed)
    }
  }
})

/** `!voz`: so o som da figurinha, como audio de voz. */
export const stickerVoiceCommand = defineCommand({
  id: 'sticker.voice',
  group: 'sticker',
  name: 'Pegar o som',
  description: 'Manda o áudio de uma figurinha com som.',
  aliases: ['voz', 'fala'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 10,
  supports: { private: true, groups: true, implicit: false },
  configFields: [],
  async match(ctx) {
    return matchesExplicitAlias(ctx, 'sticker.voice', stickerVoiceCommand.aliases)
  },
  async run(ctx) {
    const services = soundServicesOf(ctx)
    if (services.rawTargetMessage?.type !== 'sticker') {
      await ctx.reply(stickerSoundMessages.voiceMissing)
      return
    }
    try {
      const audio = await services.resolveTargetStickerAudio?.()
      if (!audio) {
        await ctx.reply(stickerSoundMessages.voiceNoSound)
        return
      }
      await services.replyWithVoice?.(audio)
    } catch (error) {
      reportCommandError(error)
      await ctx.reply(stickerSoundMessages.soundFailed)
    }
  }
})

/**
 * Autofix: figurinha que chega sem som, mas com `sound-sha256` no EXIF, perdeu o audio no caminho
 * (quem fez nao fez do jeito certo). Se o bot ja viu aquele som, explica e manda a figurinha consertada.
 * Sem como consertar, nao faz nada.
 */
export const stickerAutofixCommand = defineCommand({
  id: 'sticker.autofix',
  group: 'sticker',
  name: 'Conserto de figurinha com som',
  description: 'Conserta figurinha com som que chegou bugada, quando dá.',
  aliases: [],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  hiddenFromMenu: true,
  supports: { private: true, groups: true, implicit: true },
  configFields: [],
  async match(ctx) {
    if (ctx.parsedCommand?.explicit || ctx.message.type !== 'sticker') return false
    return soundServicesOf(ctx).rawMessage?.hasStickerAudio === false
  },
  async run(ctx) {
    const services = soundServicesOf(ctx)
    try {
      const sticker = await downloadMessageMedia(services.rawMessage)
      if (!sticker) return
      const soundSha256 = getSoundSha256(await readStickerExif(sticker.buffer))
      if (!soundSha256) return
      const audio = await services.stickerAudioCache?.get(soundSha256)
      if (!audio) return

      await ctx.reply(stickerSoundMessages.autofixExplain)
      const webp = await resetStickerMetadata(ctx, services, sticker.buffer)
      await services.replyWithStickerAudio?.(webp, { buffer: audio, mimeType: OGG_OPUS, filename: 'sticker-audio.ogg' })
    } catch (error) {
      // Autofix e silencioso: erro aqui nao vira mensagem para o usuario
      reportCommandError(error)
    }
  }
})
