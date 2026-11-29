import { createHash } from 'node:crypto'
import webpmux from 'node-webpmux'

/** Tipos de mensagem que viram a parte visual de uma figurinha. */
export const VISUAL_MESSAGE_TYPES = ['sticker', 'image', 'video', 'gif'] as const
/** Tipos de mensagem que viram o som de uma figurinha. */
export const AUDIO_MESSAGE_TYPES = ['ptt', 'audio'] as const

export function isVisualMessageType(type: string | undefined): boolean {
  return (VISUAL_MESSAGE_TYPES as readonly string[]).includes(type ?? '')
}

export function isAudioMessageType(type: string | undefined): boolean {
  return (AUDIO_MESSAGE_TYPES as readonly string[]).includes(type ?? '')
}

/**
 * Decide se video com audio vira figurinha com som.
 * Grupo: opcao `som` do grupo. Privado: `!set som` da pessoa. Sem escolha: padrao global.
 */
export function resolveKeepAudio(input: {
  isGroup: boolean
  groupSom?: boolean
  userSom?: boolean
  globalKeepAudio: boolean
}): boolean {
  const local = input.isGroup ? input.groupSom : input.userSom
  return local ?? input.globalKeepAudio
}

/** sha256 em base64, no mesmo formato do `filehash` do WhatsApp e do `sound-sha256` do EXIF. */
export function sha256Base64(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('base64')
}

/** Le o JSON de metadados (EXIF) de uma figurinha WebP. */
export async function readStickerExif(webp: Buffer): Promise<Record<string, unknown> | null> {
  try {
    const image = new webpmux.Image()
    await image.load(webp)
    const exif = image.exif as Buffer | undefined
    if (!exif) return null
    const text = exif.toString('utf8')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end < start) return null
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * O criador de figurinhas oficial grava o sha256 do som no EXIF (`sound-sha256`).
 * Se a figurinha chega com esse campo mas sem audio, o som se perdeu no caminho.
 */
export function getSoundSha256(exif: Record<string, unknown> | null): string | undefined {
  const value = exif?.['sound-sha256']
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
