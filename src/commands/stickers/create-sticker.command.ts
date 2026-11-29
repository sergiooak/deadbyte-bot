import { defineCommand, type CommandContext } from '@deadbyte/runtime'
import sharp from 'sharp'
import { stickerMessages } from '../../messages/sticker.messages.js'
import type { FfmpegService } from '../../services/media/ffmpeg.service.js'
import type { BufferMedia } from '../../services/media/media.types.js'
import { overlaySubtitle } from '../../services/stickers/ttp.service.js'
import { StickerCommandConfigSchema, type StickerMetadata, type StickerRenderOptions } from '../../services/stickers/sticker.types.js'
import type { StickerService } from '../../services/stickers/sticker.service.js'
import { matchesExplicitAlias } from '../../utils/commands.js'
import type { GroupConfigService } from '../../groups/group-config.service.js'
import type { UserPreferencesService } from '../../services/users/user-preferences.service.js'
import { reportCommandError } from '../../logging/trace.js'
import { isAudioMessageType } from '../../services/stickers/sticker-sound.js'
import type { WhatsappMessageLike } from '../../whatsapp/whatsapp-adapter.js'
import { joinAudioWithQuotedVisual, soundServicesOf } from './sticker-sound.shared.js'

type StickerCommandServices = {
  stickers?: StickerService
  ffmpeg?: FfmpegService
  groupConfigs?: GroupConfigService
  resolveTargetMedia?: () => Promise<BufferMedia | undefined>
  rawTargetMessage?: WhatsappMessageLike
}

export function resolveStickerOptions(rawConfig: unknown): {
  metadata: StickerMetadata
  options: StickerRenderOptions
  squareThreshold: number
} {
  const config = StickerCommandConfigSchema.parse(rawConfig ?? {})
  return {
    metadata: {
      packName: config.defaultPackName,
      packPublisher: config.defaultPackPublisher,
      emojis: ['\u{1F916}']
    },
    options: {
      fit: config.defaultFit,
      videoFps: config.videoFps,
      maxVideoSeconds: config.maxVideoSeconds,
      imageQuality: config.imageQuality,
      videoQuality: config.videoQuality,
      fallbackRenderSizes: config.compressionEnabled ? config.fallbackRenderSizes : []
    },
    squareThreshold: config.squareThreshold
  }
}

/**
 * Aplica as configuracoes de autor/pacote do grupo sobre os metadados base do sticker.
 * Todos os comandos de sticker devem chamar isso para seguir o config do grupo.
 */
export function applyGroupMetadata(
  metadata: StickerMetadata,
  chat: { isGroup: boolean; id: string },
  groupConfigs?: GroupConfigService,
  user?: { preferences?: UserPreferencesService; senderId: string }
): StickerMetadata {
  // Privado: `!set autor` / `!set pacote` da pessoa
  if (!chat.isGroup) {
    const prefs = user?.preferences?.get(user.senderId)
    if (!prefs) return metadata
    return {
      ...metadata,
      packName: prefs.pacote ?? metadata.packName,
      packPublisher: prefs.autor ?? metadata.packPublisher
    }
  }
  if (!groupConfigs) return metadata
  const groupConfig = groupConfigs.get(chat.id)
  return {
    ...metadata,
    packName: groupConfig?.pacote ?? metadata.packName,
    packPublisher: groupConfig?.autor ?? metadata.packPublisher
  }
}

/**
 * Metadados (pacote/autor) que toda figurinha do bot deve ter: padrao global,
 * sobrescrito pelo grupo ou, no privado, pela pessoa.
 */
export function applyChatMetadata(metadata: StickerMetadata, ctx: CommandContext): StickerMetadata {
  const services = ctx.services as { groupConfigs?: GroupConfigService; userPreferences?: UserPreferencesService }
  return applyGroupMetadata(metadata, ctx.chat, services.groupConfigs, {
    preferences: services.userPreferences,
    senderId: ctx.sender.id
  })
}

/** Metadados padrao do chat, prontos para regravar numa figurinha editada. */
export function resolveChatStickerMetadata(ctx: CommandContext): StickerMetadata {
  return applyChatMetadata(resolveStickerOptions(ctx.config.commands['sticker.create']?.config).metadata, ctx)
}

async function isSquareEnough(media: BufferMedia, squareThreshold: number, ffmpeg?: FfmpegService): Promise<boolean> {
  if (media.mimeType === 'image/webp') return true

  let width = 1
  let height = 1

  if (media.mimeType.startsWith('image/')) {
    const meta = await sharp(media.buffer).metadata()
    width = meta.width ?? 1
    height = meta.height ?? 1
  } else if (ffmpeg) {
    const dims = await ffmpeg.probeAspectRatio(media.buffer)
    width = dims.width
    height = dims.height
  }

  const ratio = Math.min(width, height) / Math.max(width, height)
  return ratio >= squareThreshold
}

export function resolveCaptionText(ctx: CommandContext): string | undefined {
  // Documento: o corpo e o nome do arquivo ("tenor (1).gif"); ignora por completo, usa so o arquivo
  if (ctx.message.type === 'document') return undefined
  // Modo explicito: argsText ja tem o texto sem o alias (!figurinha bom dia -> "bom dia")
  if (ctx.parsedCommand?.explicit) {
    return ctx.parsedCommand.argsText?.trim() || undefined
  }
  // Modo implicito: usa o body inteiro -- nao pode descartar a primeira palavra
  const body = ctx.message.body?.trim()
  if (!body || /^\S+\.\w{2,5}$/.test(body)) return undefined
  return body
}

const DOCUMENT_TYPES = ['document']
const MEDIA_TYPES = ['image', 'video', 'gif', ...DOCUMENT_TYPES]

export const createStickerCommand = defineCommand({
  id: 'sticker.create',
  group: 'sticker',
  name: 'Criar sticker',
  description: 'Converte imagem, video, sticker, gif ou documento em sticker webp.',
  aliases: ['figurinha', 'fig', 'f', 's', 'sticker'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 1,
  supports: { private: true, groups: true, implicit: true },
  configFields: [
    { key: 'defaultPackName', label: 'Nome do pacote', type: 'string', defaultValue: 'DeadByte.com.br' },
    { key: 'defaultPackPublisher', label: 'Publicador', type: 'string', defaultValue: 'bot de figurinhas' },
    { key: 'defaultFit', label: 'Fit', type: 'select', defaultValue: 'contain', options: ['contain', 'cover'] }
  ],
  async match(ctx) {
    if (matchesExplicitAlias(ctx, 'sticker.create', createStickerCommand.aliases)) return true
    const isPrivate = !ctx.chat.isGroup
    const isMedia = ctx.message.hasMedia && MEDIA_TYPES.includes(ctx.message.type ?? '')
    if (isPrivate) return isMedia
    const services = ctx.services as StickerCommandServices
    return isMedia && services.groupConfigs?.get(ctx.chat.id).sticker === true
  },
  async run(ctx) {
    const services = ctx.services as StickerCommandServices

    // !s respondendo a um audio que respondeu a uma figurinha/foto/video: junta os dois
    if (isAudioMessageType(ctx.targetMessage?.type) && services.rawTargetMessage) {
      try {
        if (!(await joinAudioWithQuotedVisual(ctx, soundServicesOf(ctx), services.rawTargetMessage))) {
          await ctx.reply(stickerMessages.missingCreationMedia)
        }
      } catch (error) {
        reportCommandError(error)
        await ctx.reply(stickerMessages.creationFailed)
      }
      return
    }

    let media: BufferMedia | undefined
    try {
      media = await services.resolveTargetMedia?.()
    } catch (error) {
      reportCommandError(error)
      await ctx.reply(stickerMessages.mediaDownloadFailed)
      return
    }
    if (!media) {
      await ctx.reply(stickerMessages.missingCreationMedia)
      return
    }

    // Documento de audio (mp3, ogg...) respondendo a figurinha/foto/video vira o som dela
    if (media.mimeType.startsWith('audio/')) {
      try {
        const joined = services.rawTargetMessage
          ? await joinAudioWithQuotedVisual(ctx, soundServicesOf(ctx), services.rawTargetMessage, media)
          : false
        if (!joined) await ctx.reply(stickerMessages.missingCreationMedia)
      } catch (error) {
        reportCommandError(error)
        await ctx.reply(stickerMessages.creationFailed)
      }
      return
    }

    try {
      const { metadata, options, squareThreshold } = resolveStickerOptions(ctx.config.commands['sticker.create']?.config)
      const groupMetadata = applyChatMetadata(metadata, ctx)

      const caption = resolveCaptionText(ctx)
      const isDocument = DOCUMENT_TYPES.includes(ctx.targetMessage?.type ?? '')
      const isWebp = media.mimeType === 'image/webp'

      const stickers = services.stickers
      if (!stickers) throw new Error('Sticker service is not available.')

      const build = async (fit: 'contain' | 'cover'): Promise<Buffer> => {
        const sticker = await stickers.createSticker(media, groupMetadata, { ...options, fit })
        if (!caption) return sticker.buffer
        return overlaySubtitle(caption, sticker.buffer)
          .then((buf) => stickers.reapplyMetadata(buf, groupMetadata))
          .catch(() => sticker.buffer)
      }

      // A inteira comeca ja; o teste de "e quadrado?" e a cortada rodam em paralelo com ela
      const fitPromise = build('contain')
      const cropPromise = (async () => {
        if (isDocument || isWebp || (await isSquareEnough(media, squareThreshold, services.ffmpeg))) return undefined
        return build('cover')
      })().catch((error: unknown) => {
        // A cortada e um extra: se falhar, a inteira ainda sai
        reportCommandError(error)
        return undefined
      })

      await ctx.replyWithSticker(await fitPromise, 'image/webp')
      const cropBuffer = await cropPromise
      if (cropBuffer) await ctx.replyWithSticker(cropBuffer, 'image/webp')
    } catch (error) {
      reportCommandError(error)
      await ctx.reply(stickerMessages.creationFailed)
    }
  }
})
