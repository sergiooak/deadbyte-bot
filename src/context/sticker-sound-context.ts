import type { ResolvedDeadByteConfig } from '@deadbyte/runtime'
import type { GroupConfigService } from '../groups/group-config.service.js'
import { stickerSoundMessages } from '../messages/sticker-sound.messages.js'
import type { FfmpegService } from '../services/media/ffmpeg.service.js'
import type { BufferMedia } from '../services/media/media.types.js'
import type { UserPreferencesService } from '../services/users/user-preferences.service.js'
import { resolveKeepAudio } from '../services/stickers/sticker-sound.js'
import { StickerCommandConfigSchema } from '../services/stickers/sticker.types.js'
import type { SpintaxService } from '../services/text/spintax.service.js'
import { bufferMediaToWhatsappMedia, whatsappMediaToBufferMedia } from '../whatsapp/media.mapper.js'
import type { WhatsappClientLike, WhatsappMessageLike } from '../whatsapp/whatsapp-adapter.js'

export type StickerSoundContextDeps = {
  client: WhatsappClientLike
  config: ResolvedDeadByteConfig
  services: Record<string, unknown>
  spintax?: SpintaxService
  chatId: string
  isGroup: boolean
  senderId: string
  rawTargetMessage: WhatsappMessageLike
  resolveTargetMedia: () => Promise<BufferMedia | undefined>
}

export type StickerSoundHelpers = {
  /** Som da figurinha alvo (funciona tambem em figurinha citada). */
  resolveTargetStickerAudio: () => Promise<BufferMedia | undefined>
  /** Som ou mudo conforme a configuracao (grupo, privado ou global). */
  shouldKeepAudio: () => boolean
  /** Envia figurinha com o audio dado. `null` envia muda. */
  replyWithStickerAudio: (sticker: Buffer, audio: BufferMedia | null, mimeType?: string) => Promise<void>
  /**
   * Figurinha "esperta": mantem o som da figurinha alvo, ou usa o som do video alvo
   * quando a configuracao permite. Substitui o `replyWithSticker` do contexto.
   */
  replyWithSticker: (sticker: Buffer, mimeType?: string) => Promise<void>
  /** Envia um audio como mensagem de voz. */
  replyWithVoice: (audio: BufferMedia) => Promise<void>
}

// Chats ja avisados de que a conta do bot nao tem figurinha com som (avisa uma vez por chat)
const warnedSoundNotEnabled = new Set<string>()

function isSoundNotEnabledError(error: unknown): boolean {
  return error instanceof Error && /Sound stickers are not enabled/i.test(error.message)
}

export function createStickerSoundHelpers(deps: StickerSoundContextDeps): StickerSoundHelpers {
  const stickerConfig = StickerCommandConfigSchema.parse(deps.config.commands['sticker.create']?.config ?? {})
  let targetStickerAudio: Promise<BufferMedia | undefined> | undefined

  const resolveTargetStickerAudio = () => {
    targetStickerAudio ??= (async () => {
      const target = deps.rawTargetMessage
      if (target.type !== 'sticker' || !target.downloadStickerAudio) return undefined
      const audio = await target.downloadStickerAudio()
      return audio ? whatsappMediaToBufferMedia(audio) : undefined
    })()
    return targetStickerAudio
  }

  const shouldKeepAudio = () => {
    const groupConfigs = deps.services.groupConfigs as GroupConfigService | undefined
    const preferences = deps.services.userPreferences as UserPreferencesService | undefined
    return resolveKeepAudio({
      isGroup: deps.isGroup,
      groupSom: deps.isGroup ? groupConfigs?.get(deps.chatId).som : undefined,
      userSom: deps.isGroup ? undefined : preferences?.get(deps.senderId).som,
      globalKeepAudio: stickerConfig.keepAudio
    })
  }

  // Audio do video alvo, extraido uma vez so (a inteira e a cortada usam o mesmo)
  let videoAudio: Promise<BufferMedia | null> | undefined
  const resolveVideoAudio = () => {
    videoAudio ??= (async () => {
      const media = await deps.resolveTargetMedia()
      if (!media?.mimeType.startsWith('video/')) return null
      const ffmpeg = deps.services.ffmpeg as FfmpegService | undefined
      const audio = await ffmpeg?.extractStickerAudio(media.buffer, stickerConfig.maxVideoSeconds)
      return audio ? { buffer: audio, mimeType: 'audio/ogg; codecs=opus', filename: 'sticker-audio.ogg' } : null
    })()
    return videoAudio
  }

  const resolveAutoAudio = async (): Promise<BufferMedia | null> => {
    // Figurinha com som que passa por fit, crop, steal etc. continua com som
    if (deps.rawTargetMessage.type === 'sticker') return (await resolveTargetStickerAudio()) ?? null
    if (!shouldKeepAudio()) return null
    return resolveVideoAudio()
  }

  const replyWithStickerAudio = async (sticker: Buffer, audio: BufferMedia | null, mimeType = 'image/webp') => {
    const stickerMedia = bufferMediaToWhatsappMedia({ buffer: sticker, mimeType, filename: 'sticker.webp' })
    if (!audio) {
      await deps.client.sendMessage(deps.chatId, stickerMedia, { sendMediaAsSticker: true })
      return
    }

    try {
      await deps.client.sendMessage(deps.chatId, stickerMedia, {
        sendMediaAsSticker: true,
        stickerAudio: bufferMediaToWhatsappMedia(audio),
        stickerAudioMaxDuration: stickerConfig.maxVideoSeconds
      })
    } catch (error) {
      if (!isSoundNotEnabledError(error)) throw error
      // Conta sem o recurso: manda muda e avisa uma vez por chat
      await deps.client.sendMessage(deps.chatId, stickerMedia, { sendMediaAsSticker: true })
      if (!warnedSoundNotEnabled.has(deps.chatId)) {
        warnedSoundNotEnabled.add(deps.chatId)
        const text = stickerSoundMessages.soundNotEnabled
        await deps.client.sendMessage(deps.chatId, deps.spintax?.render(text) ?? text)
      }
    }
  }

  return {
    resolveTargetStickerAudio,
    shouldKeepAudio,
    replyWithStickerAudio,
    async replyWithSticker(sticker, mimeType = 'image/webp') {
      // Falha ao descobrir o som nao pode impedir a figurinha de sair
      const audio = await resolveAutoAudio().catch(() => null)
      await replyWithStickerAudio(sticker, audio, mimeType)
    },
    async replyWithVoice(audio) {
      const media = bufferMediaToWhatsappMedia({ ...audio, filename: audio.filename ?? 'audio.ogg' })
      await deps.client.sendMessage(deps.chatId, media, { sendAudioAsVoice: true })
    }
  }
}
