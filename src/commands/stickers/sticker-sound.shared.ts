import type { CommandContext } from '@deadbyte/runtime'
import type { GroupConfigService } from '../../groups/group-config.service.js'
import type { BufferMedia } from '../../services/media/media.types.js'
import type { ReplyableService } from '../../services/replyable/replyable.service.js'
import type { StickerAudioCacheService } from '../../services/stickers/sticker-audio-cache.service.js'
import { isVisualMessageType } from '../../services/stickers/sticker-sound.js'
import type { StickerService } from '../../services/stickers/sticker.service.js'
import { downloadMessageMedia } from '../../whatsapp/media.mapper.js'
import type { WhatsappClientLike, WhatsappMessageLike } from '../../whatsapp/whatsapp-adapter.js'
import { applyChatMetadata, resolveChatStickerMetadata, resolveStickerOptions } from './create-sticker.command.js'

/** Servicos que os comandos de figurinha com som usam (montados no contexto da mensagem). */
export type StickerSoundServices = {
  stickers?: StickerService
  groupConfigs?: GroupConfigService
  replyables?: ReplyableService
  stickerAudioCache?: StickerAudioCacheService
  whatsappClient?: WhatsappClientLike
  rawMessage?: WhatsappMessageLike
  rawTargetMessage?: WhatsappMessageLike
  resolveTargetMedia?: () => Promise<BufferMedia | undefined>
  resolveTargetStickerAudio?: () => Promise<BufferMedia | undefined>
  replyWithStickerAudio?: (sticker: Buffer, audio: BufferMedia | null, mimeType?: string) => Promise<void>
  replyWithVoice?: (audio: BufferMedia) => Promise<void>
  sendReplyable?: (text: string, meta: { type: string; payload: unknown }) => Promise<void>
}

export function soundServicesOf(ctx: CommandContext): StickerSoundServices {
  return ctx.services as StickerSoundServices
}

/**
 * Parte visual da figurinha a partir de uma mensagem.
 * Figurinha pronta reaproveita o WebP (com o EXIF original); foto e video viram figurinha nova.
 */
export async function buildStickerFromMessage(
  ctx: CommandContext,
  services: StickerSoundServices,
  visual: WhatsappMessageLike
): Promise<Buffer | undefined> {
  const media = await downloadMessageMedia(visual)
  if (!media) return undefined
  if (media.mimeType === 'image/webp') return resetStickerMetadata(ctx, services, media.buffer)

  const { metadata, options } = resolveStickerOptions(ctx.config.commands['sticker.create']?.config)
  const groupMetadata = applyChatMetadata(metadata, ctx)
  const sticker = await services.stickers?.createSticker(media, groupMetadata, { ...options, fit: 'contain' })
  if (!sticker) throw new Error('Sticker service is not available.')
  return sticker.buffer
}

/**
 * Figurinha editada pelo bot sai com pacote/autor padrao do chat (grupo ou pessoa),
 * nao com os de quem fez a original.
 */
export async function resetStickerMetadata(
  ctx: CommandContext,
  services: StickerSoundServices,
  webp: Buffer
): Promise<Buffer> {
  if (!services.stickers) return webp
  return services.stickers.reapplyMetadata(webp, resolveChatStickerMetadata(ctx)).catch(() => webp)
}

/** Monta a figurinha da mensagem visual e envia com o audio dado. */
export async function sendVisualWithAudio(
  ctx: CommandContext,
  services: StickerSoundServices,
  visual: WhatsappMessageLike,
  audio: BufferMedia
): Promise<boolean> {
  const sticker = await buildStickerFromMessage(ctx, services, visual)
  if (!sticker || !services.replyWithStickerAudio) return false
  await services.replyWithStickerAudio(sticker, audio)
  return true
}

/**
 * Audio (voz, arquivo de audio ou documento de audio) que responde a uma figurinha,
 * foto ou video: junta os dois.
 * Devolve false quando nao e audio ou nao responde a nada visual.
 */
export async function joinAudioWithQuotedVisual(
  ctx: CommandContext,
  services: StickerSoundServices,
  audioMessage: WhatsappMessageLike,
  audioMedia?: BufferMedia
): Promise<boolean> {
  if (!audioMessage.hasQuotedMsg || !audioMessage.getQuotedMessage) return false
  const visual = await audioMessage.getQuotedMessage()
  if (!isVisualMessageType(visual.type)) return false
  const audio = audioMedia ?? (await downloadMessageMedia(audioMessage))
  // Documento so serve se for audio (mp3, ogg, m4a...)
  if (!audio?.mimeType.startsWith('audio/')) return false
  return sendVisualWithAudio(ctx, services, visual, audio)
}
