import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpeg from 'fluent-ffmpeg'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'
import { setAnimationFrames, type RawFrames } from './webp-animation.js'

/**
 * Esforco de compactacao do libwebp (0 a 6; o padrao do ffmpeg e 4).
 * Nao muda a qualidade (isso e o -q:v), so o quanto ele tenta espremer o arquivo.
 * Medido num video de celular (7 s, 512 px): nivel 4 = 2,6 s / 610 KB; nivel 2 = 1,0 s / 650 KB.
 */
const WEBP_COMPRESSION_LEVEL = '2'

export type RenderVideoOptions = {
  size: number
  fit: 'contain' | 'cover' | 'stretch'
  fps: number
  maxSeconds: number
  quality: number
}

export class FfmpegService {
  constructor(private readonly paths: { ffmpegPath?: string; ffprobePath?: string } = {}) {
    ffmpeg.setFfmpegPath(paths.ffmpegPath || ffmpegStatic || '')
    ffmpeg.setFfprobePath(paths.ffprobePath || ffprobeStatic.path)
  }

  async probeAspectRatio(input: Buffer): Promise<{ width: number; height: number }> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-probe-'))
    const inputPath = join(dir, 'input')
    await writeFile(inputPath, input)
    try {
      return await new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, data) => {
          if (err) return reject(err)
          const stream = data.streams.find((s) => s.codec_type === 'video')
          resolve({ width: stream?.width ?? 1, height: stream?.height ?? 1 })
        })
      })
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  async extractFirstFrame(input: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-frame-'))
    const inputPath = join(dir, 'input')
    const outputPath = join(dir, 'frame.png')
    await writeFile(inputPath, input)

    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(inputPath)
          .outputOptions(['-frames:v', '1', '-f', 'image2'])
          .save(outputPath)
          .on('end', () => resolve())
          .on('error', (error: Error) => reject(error))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  /**
   * Quadros crus (RGB, fundo branco) de um WebP animado ou estatico.
   * O ffmpeg nao decodifica WebP animado; o caminho antigo (WebP -> GIF -> MP4) gastava
   * ~12 s numa figurinha de 73 quadros so no GIF. Quadros crus levam uma fracao disso.
   */
  private async webpToRawFrames(
    input: Buffer,
    options: { keepAlpha?: boolean } = {}
  ): Promise<RawFrames> {
    // O sharp (libvips) ja entrega cada quadro inteiro, compondo os quadros delta
    const image = sharp(input, { animated: true })
    const meta = await image.metadata()
    const { data, info } = await (options.keepAlpha ? image.ensureAlpha() : image.flatten({ background: '#ffffff' }))
      .raw()
      .toBuffer({ resolveWithObject: true })
    const height = meta.pageHeight ?? info.height
    const delays = (meta.delay ?? []).map((delay) => (delay > 0 ? delay : 100))
    const averageDelay = delays.length ? delays.reduce((total, delay) => total + delay, 0) / delays.length : 1000
    const fps = Math.min(60, Math.max(1, 1000 / averageDelay))
    return { data, width: info.width, height, fps, delays, pixFmt: options.keepAlpha ? 'rgba' : 'rgb24' }
  }

  /** Comando ffmpeg lendo os quadros crus de um arquivo. */
  private rawFramesInput(rawPath: string, frames: Omit<RawFrames, 'data' | 'delays'>, loop = false) {
    return ffmpeg()
      .input(rawPath)
      .inputOptions([
        ...(loop ? ['-stream_loop', '-1'] : []),
        '-f', 'rawvideo',
        '-pix_fmt', frames.pixFmt,
        '-s', `${frames.width}x${frames.height}`,
        '-framerate', frames.fps.toFixed(3)
      ])
  }

  /**
   * Refaz uma figurinha animada com todos os quadros inteiros (sem delta).
   *
   * Figurinhas de outros apps costumam ser codificadas em delta: cada quadro so redesenha
   * o que mudou e deixa o resto transparente, contando com o quadro anterior por baixo.
   * O celular toca em ordem e fica certo; o WhatsApp Web pula quadros e o delta cai em cima
   * do quadro errado, aparecendo "quadrados" de outro momento da animacao.
   * Aqui o sharp compoe cada quadro inteiro e o ffmpeg (libwebp) codifica um por um,
   * mantendo o tempo de cada quadro e desligando a mistura com o anterior.
   */
  async webpToKeyframeWebp(webp: Buffer, options: { size: number; quality: number }): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-keyframe-'))
    const rawPath = join(dir, 'frames.rgba')
    const outputPath = join(dir, 'output.webp')

    try {
      const frames = await this.webpToRawFrames(webp, { keepAlpha: true })
      await writeFile(rawPath, frames.data)
      const size = options.size

      await new Promise<void>((resolve, reject) => {
        this.rawFramesInput(rawPath, frames)
          .videoFilters(
            `scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba,setsar=1`
          )
          .outputOptions([
            '-vcodec', 'libwebp', '-compression_level', WEBP_COMPRESSION_LEVEL,
            '-lossless', '0',
            '-q:v', String(options.quality),
            '-loop', '0',
            '-an',
            '-fps_mode', 'passthrough'
          ])
          .save(outputPath)
          .on('end', () => resolve())
          .on('error', (error: Error) => reject(error))
      })

      return setAnimationFrames(await readFile(outputPath), { delays: frames.delays, blend: false })
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  async webpToMp4(input: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-to-mp4-'))
    const rawPath = join(dir, 'frames.rgb')
    const outputPath = join(dir, 'output.mp4')

    try {
      const frames = await this.webpToRawFrames(input)
      await writeFile(rawPath, frames.data)

      await new Promise<void>((resolve, reject) => {
        this.rawFramesInput(rawPath, frames)
          .outputOptions([
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-movflags', '+faststart'
          ])
          .save(outputPath)
          .on('end', () => resolve())
          .on('error', (error: Error) => reject(error))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  /**
   * Trilha de audio de um video, ja no formato de figurinha com som (OGG Opus mono, 48 kHz).
   * Devolve undefined quando o video nao tem audio. Feito uma vez por comando: a inteira e a
   * cortada usam o mesmo audio, e o video inteiro nao precisa ir para o navegador duas vezes.
   */
  async extractStickerAudio(input: Buffer, maxSeconds: number): Promise<Buffer | undefined> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-sticker-audio-'))
    const inputPath = join(dir, 'input')
    const outputPath = join(dir, 'audio.ogg')
    await writeFile(inputPath, input)
    try {
      const ok = await new Promise<boolean>((resolve) => {
        ffmpeg(inputPath)
          .duration(maxSeconds)
          .outputOptions(['-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '64k', '-map_metadata', '-1'])
          .toFormat('ogg')
          .save(outputPath)
          .on('end', () => resolve(true))
          // Sem trilha de audio o ffmpeg falha ("does not contain any stream"): video mudo
          .on('error', () => resolve(false))
      })
      if (!ok) return undefined
      const audio = await readFile(outputPath)
      return audio.length > 0 ? audio : undefined
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  /** Diz se a midia tem trilha de audio (video mudo, gif e imagem dao false). */
  async hasAudioStream(input: Buffer): Promise<boolean> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-probe-audio-'))
    const inputPath = join(dir, 'input')
    await writeFile(inputPath, input)
    try {
      return await new Promise((resolve) => {
        ffmpeg.ffprobe(inputPath, (err, data) => {
          if (err) return resolve(false)
          resolve(data.streams.some((s) => s.codec_type === 'audio'))
        })
      })
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  /**
   * Figurinha animada + som -> MP4 com audio.
   * A animacao repete ate o fim do som (a figurinha costuma ser mais curta que o audio).
   */
  async webpToMp4WithAudio(webp: Buffer, audio: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-to-mp4-audio-'))
    const rawPath = join(dir, 'frames.rgb')
    const audioPath = join(dir, 'audio.ogg')
    const outputPath = join(dir, 'output.mp4')

    try {
      const frames = await this.webpToRawFrames(webp)
      await writeFile(rawPath, frames.data)
      await writeFile(audioPath, audio)

      // Uma passada so: quadros em loop + audio, cortado no fim do audio
      await new Promise<void>((resolve, reject) => {
        this.rawFramesInput(rawPath, frames, true)
          .input(audioPath)
          .outputOptions([
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-c:a', 'aac',
            '-shortest',
            '-movflags', '+faststart'
          ])
          .save(outputPath)
          .on('end', () => resolve())
          .on('error', (error: Error) => reject(error))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  /**
   * Sobrepoem uma imagem de legenda no rodape de um sticker WebP 512x512.
   *
   * A legenda e escalonada para 512px de largura via ffmpeg antes de ser
   * composited, garantindo proporcao correta independente das dimensoes
   * originais da imagem (horizontal, vertical ou quadrada).
   *
   * Funciona com WebP estatico e animado.
   */
  async overlaySubtitleOnSticker(stickerBuffer: Buffer, subtitleBuffer: Buffer): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-subtitle-'))
    const stickerPath = join(dir, 'sticker.webp')
    const subtitlePath = join(dir, 'subtitle.png')
    const outputPath = join(dir, 'output.webp')

    await writeFile(stickerPath, stickerBuffer)
    await writeFile(subtitlePath, subtitleBuffer)

    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(stickerPath)
          .input(subtitlePath)
          .complexFilter([
            // Escala a legenda para 512px de largura, mantendo proporcao
            '[1:v]scale=512:-1[sub]',
            // Sobrepoem a legenda no rodape do sticker
            '[0:v][sub]overlay=0:H-h:format=auto[out]'
          ], 'out')
          .outputOptions([
            '-vcodec', 'libwebp', '-compression_level', WEBP_COMPRESSION_LEVEL,
            '-lossless', '0',
            '-q:v', '90',
            '-loop', '0',
            '-an',
            '-vsync', '0'
          ])
          .save(outputPath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  async grayscale(input: Buffer, inputExt: string, outputExt: string): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-gray-'))
    const inputPath = join(dir, `input.${inputExt}`)
    const outputPath = join(dir, `output.${outputExt}`)
    await writeFile(inputPath, input)
    try {
      await new Promise<void>((resolve, reject) => {
        const filter =
          outputExt === 'mp4'
            ? 'hue=s=0,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
            : 'hue=s=0'
        const cmd = ffmpeg(inputPath).videoFilter(filter)
        if (outputExt === 'mp4') cmd.outputOptions(['-c:v', 'libx264', '-movflags', '+faststart'])
        if (outputExt === 'webp') cmd.outputOptions(['-vcodec', 'libwebp', '-compression_level', WEBP_COMPRESSION_LEVEL, '-lossless', '0', '-q:v', '90', '-loop', '0', '-an', '-vsync', '0'])
        cmd.save(outputPath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  async overlayFull(input: Buffer, inputExt: string, outputExt: string, overlay: Buffer, opacity: number): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-overlay-'))
    const inputPath = join(dir, `input.${inputExt}`)
    const overlayPath = join(dir, 'overlay.png')
    const outputPath = join(dir, `output.${outputExt}`)
    await writeFile(inputPath, input)
    await writeFile(overlayPath, overlay)
    try {
      await new Promise<void>((resolve, reject) => {
        const finalFilter = outputExt === 'mp4'
          ? ',scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
          : ''
        const cmd = ffmpeg(inputPath)
          .input(overlayPath)
          .complexFilter([
            `[1:v]format=rgba,colorchannelmixer=aa=${opacity}[ov]`,
            `[0:v][ov]overlay=0:0:format=auto${finalFilter}[out]`,
          ], 'out')
        if (outputExt === 'mp4') cmd.outputOptions(['-c:v', 'libx264', '-movflags', '+faststart'])
        if (outputExt === 'webp') cmd.outputOptions(['-vcodec', 'libwebp', '-compression_level', WEBP_COMPRESSION_LEVEL, '-lossless', '0', '-q:v', '90', '-loop', '0', '-an', '-vsync', '0'])
        cmd.save(outputPath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  async overlayTopRight(input: Buffer, inputExt: string, outputExt: string, overlay: Buffer): Promise<Buffer> {
    const { width, height } = await this.probeAspectRatio(input)
    // 65% do lado menor, mas nunca mais que 55% do lado maior — evita dominar em aspect ratios extremos
    const overlayW = Math.round(Math.min(Math.min(width, height) * 0.65, Math.max(width, height) * 0.55))

    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-craque-'))
    const inputPath = join(dir, `input.${inputExt}`)
    const overlayPath = join(dir, 'overlay.png')
    const outputPath = join(dir, `output.${outputExt}`)
    await writeFile(inputPath, input)
    await writeFile(overlayPath, overlay)
    try {
      await new Promise<void>((resolve, reject) => {
        const finalFilter = outputExt === 'mp4'
          ? ',scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
          : ''
        const cmd = ffmpeg(inputPath)
          .input(overlayPath)
          .complexFilter([
            `[1:v]scale=${overlayW}:-1,format=rgba[ov]`,
            `[0:v][ov]overlay=W-w:0:format=auto${finalFilter}[out]`,
          ], 'out')
        if (outputExt === 'mp4') cmd.outputOptions(['-c:v', 'libx264', '-movflags', '+faststart'])
        if (outputExt === 'webp') cmd.outputOptions(['-vcodec', 'libwebp', '-compression_level', WEBP_COMPRESSION_LEVEL, '-lossless', '0', '-q:v', '90', '-loop', '0', '-an', '-vsync', '0'])
        cmd.save(outputPath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
      })
      return await readFile(outputPath)
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }

  async renderVideoToWebp(input: Buffer, options: RenderVideoOptions): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'deadbyte-sticker-'))
    const inputPath = join(dir, 'input')
    const outputPath = join(dir, 'output.webp')
    await writeFile(inputPath, input)

    const filter =
      options.fit === 'contain'
        ? `fps=${options.fps},scale=${options.size}:${options.size}:force_original_aspect_ratio=decrease,pad=${options.size}:${options.size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba,setsar=1`
        : options.fit === 'cover'
          ? `fps=${options.fps},scale=${options.size}:${options.size}:force_original_aspect_ratio=increase,crop=${options.size}:${options.size},format=rgba,setsar=1`
          : `fps=${options.fps},scale=${options.size}:${options.size},format=rgba,setsar=1`

    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(inputPath)
          .duration(options.maxSeconds)
          .outputOptions([
            '-vcodec', 'libwebp', '-compression_level', WEBP_COMPRESSION_LEVEL,
            '-lossless', '0',
            '-q:v', String(options.quality),
            '-loop', '0',
            '-an',
            '-vsync', '0'
          ])
          .videoFilters(filter)
          .save(outputPath)
          .on('end', () => resolve())
          .on('error', (error) => reject(error))
      })

      // Quadros do ffmpeg ja sao inteiros; sem mistura, cada um substitui o anterior
      return setAnimationFrames(await readFile(outputPath), { blend: false })
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }
}
