import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import type { WhatsappMessageLike } from '../../whatsapp/whatsapp-adapter.js'
import { sha256Base64 } from './sticker-sound.js'

const DEFAULT_MAX_FILES = 500

function fileNameFor(sha256: string): string {
  // base64 tem "/" e "+": troca para um nome de arquivo seguro
  return `${sha256.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.ogg`
}

/**
 * Guarda o som das figurinhas que o bot ve, pela chave sha256 do audio.
 * Usado pelo autofix: figurinha que chega sem som, mas com `sound-sha256` no EXIF,
 * recupera o audio daqui se o bot ja viu aquele som antes.
 */
export class StickerAudioCacheService {
  constructor(
    private readonly dir: string,
    private readonly maxFiles = DEFAULT_MAX_FILES
  ) {}

  /** Salva o audio e devolve a chave sha256 (base64). */
  async save(audio: Buffer): Promise<string> {
    const sha256 = sha256Base64(audio)
    const file = join(this.dir, fileNameFor(sha256))
    const exists = await stat(file).then(() => true, () => false)
    if (!exists) {
      await mkdir(this.dir, { recursive: true })
      await writeFile(file, audio)
      await this.prune()
    }
    return sha256
  }

  async get(sha256: string): Promise<Buffer | undefined> {
    return readFile(join(this.dir, fileNameFor(sha256))).catch(() => undefined)
  }

  /** Mantem so os `maxFiles` mais recentes. */
  private async prune(): Promise<void> {
    const names = await readdir(this.dir).catch(() => [] as string[])
    if (names.length <= this.maxFiles) return
    const files = await Promise.all(
      names.map(async (name) => ({ name, mtime: (await stat(join(this.dir, name))).mtimeMs }))
    )
    files.sort((a, b) => a.mtime - b.mtime)
    for (const file of files.slice(0, files.length - this.maxFiles)) {
      await rm(join(this.dir, file.name), { force: true })
    }
  }
}

/** Salva no cache o som de uma figurinha recebida. Falha aqui nunca derruba a mensagem. */
export async function cacheStickerAudio(message: WhatsappMessageLike, cache: StickerAudioCacheService): Promise<void> {
  if (message.type !== 'sticker' || !message.hasStickerAudio || !message.downloadStickerAudio) return
  try {
    const audio = await message.downloadStickerAudio()
    if (audio) await cache.save(Buffer.from(audio.data, 'base64'))
  } catch {
    // Cache e otimizacao: sem audio, segue a vida
  }
}
