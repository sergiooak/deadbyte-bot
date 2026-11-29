import sharp from 'sharp'
import type { BufferMedia } from '../media/media.types.js'
import { FfmpegService } from '../media/ffmpeg.service.js'
import { isAnimatedWebp } from '../media/webp-animation.js'
import type { StickerFit } from './sticker.types.js'

export type StickerRendererOptions = {
  fit: StickerFit
  size: number
  imageQuality: number
  videoQuality: number
  videoFps: number
  maxVideoSeconds: number
}

export class StickerRendererService {
  constructor(private readonly ffmpegService = new FfmpegService()) { }

  async render(media: BufferMedia, options: StickerRendererOptions): Promise<Buffer> {
    if (media.mimeType === 'image/webp') {
      // Animada de outro app costuma vir em delta (quebra no WhatsApp Web): refaz com quadros inteiros.
      // Tambem e o que permite reduzir uma animada grande nos tamanhos de fallback.
      if (isAnimatedWebp(media.buffer)) {
        return await this.ffmpegService.webpToKeyframeWebp(media.buffer, { size: options.size, quality: options.videoQuality })
      }
      return media.buffer
    }

    // GIF (inclusive enviado como documento) e animacao: vai pelo ffmpeg, nao pelo sharp
    if (media.mimeType.startsWith('video/') || media.mimeType === 'image/gif') {
      return await this.ffmpegService.renderVideoToWebp(media.buffer, {
        size: options.size,
        fit: options.fit,
        fps: options.videoFps,
        maxSeconds: options.maxVideoSeconds,
        quality: options.videoQuality
      })
    }

    if (media.mimeType.startsWith('image/')) {
      return await this.renderImage(media.buffer, options)
    }

    throw new Error(`Unsupported media type for sticker: ${media.mimeType}`)
  }

  private async renderImage(input: Buffer, options: StickerRendererOptions): Promise<Buffer> {
    const fit = options.fit === 'cover' ? 'cover' : options.fit === 'stretch' ? 'fill' : 'contain'
    return await sharp(input)
      .resize(options.size, options.size, {
        fit,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      })
      .webp({ quality: options.imageQuality })
      .toBuffer()
  }
}
