import type { CommandContext } from '@deadbyte/runtime'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { resolveCaptionText } from '../src/commands/stickers/create-sticker.command.js'
import type { FfmpegService } from '../src/services/media/ffmpeg.service.js'
import { isAnimatedWebp, setAnimationFrames } from '../src/services/media/webp-animation.js'
import { StickerRendererService } from '../src/services/stickers/sticker-renderer.service.js'

/** WebP animada minima: VP8X + 2 ANMF com payload de 16 bytes (sem bitstream, so cabecalho). */
function fakeAnimatedWebp(): Buffer {
  const chunk = (fourcc: string, data: Buffer) => {
    const header = Buffer.alloc(8)
    header.write(fourcc)
    header.writeUInt32LE(data.length, 4)
    return Buffer.concat([header, data])
  }
  const frame = () => {
    const payload = Buffer.alloc(16)
    payload.writeUIntLE(100, 12, 3) // 100 ms
    payload[15] = 0x00 // mistura ligada
    return chunk('ANMF', payload)
  }
  const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', Buffer.alloc(10)), frame(), frame()])
  const riff = Buffer.alloc(8)
  riff.write('RIFF')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}

function frameFields(webp: Buffer) {
  const frames: Array<{ delay: number; blend: boolean }> = []
  for (let off = 12; off + 8 <= webp.length;) {
    const fourcc = webp.toString('ascii', off, off + 4)
    const size = webp.readUInt32LE(off + 4)
    if (fourcc === 'ANMF') frames.push({ delay: webp.readUIntLE(off + 8 + 12, 3), blend: !(webp[off + 8 + 15]! & 0x02) })
    off += 8 + size + (size % 2)
  }
  return frames
}

const options = { fit: 'contain' as const, size: 512, imageQuality: 80, videoQuality: 70, videoFps: 10, maxVideoSeconds: 7 }

describe('webp animation helpers', () => {
  it('detects animated WebP', async () => {
    const still = await sharp({ create: { width: 4, height: 4, channels: 4, background: '#000' } }).webp().toBuffer()
    expect(isAnimatedWebp(fakeAnimatedWebp())).toBe(true)
    expect(isAnimatedWebp(still)).toBe(false)
  })

  it('turns blending off and keeps or sets each frame delay', () => {
    const fixed = setAnimationFrames(fakeAnimatedWebp(), { delays: [40, 250], blend: false })
    expect(frameFields(fixed)).toEqual([
      { delay: 40, blend: false },
      { delay: 250, blend: false }
    ])
    expect(frameFields(setAnimationFrames(fakeAnimatedWebp(), { blend: false }))).toEqual([
      { delay: 100, blend: false },
      { delay: 100, blend: false }
    ])
  })
})

describe('StickerRendererService', () => {
  function renderer() {
    const ffmpeg = {
      renderVideoToWebp: vi.fn(async () => Buffer.from('video-webp')),
      webpToKeyframeWebp: vi.fn(async () => Buffer.from('keyframe-webp'))
    }
    return { ffmpeg, service: new StickerRendererService(ffmpeg as unknown as FfmpegService) }
  }

  it('renders GIF (also sent as document) through ffmpeg, so it stays animated', async () => {
    const { ffmpeg, service } = renderer()
    await service.render({ buffer: Buffer.from('gif'), mimeType: 'image/gif' }, options)
    expect(ffmpeg.renderVideoToWebp).toHaveBeenCalled()
  })

  it('rebuilds animated WebP with whole frames at the requested size', async () => {
    const { ffmpeg, service } = renderer()
    const out = await service.render({ buffer: fakeAnimatedWebp(), mimeType: 'image/webp' }, { ...options, size: 384 })
    expect(out).toEqual(Buffer.from('keyframe-webp'))
    expect(ffmpeg.webpToKeyframeWebp).toHaveBeenCalledWith(expect.any(Buffer), { size: 384, quality: 70 })
  })

  it('keeps a static WebP as it is', async () => {
    const { ffmpeg, service } = renderer()
    const still = await sharp({ create: { width: 4, height: 4, channels: 4, background: '#000' } }).webp().toBuffer()
    expect(await service.render({ buffer: still, mimeType: 'image/webp' }, options)).toBe(still)
    expect(ffmpeg.webpToKeyframeWebp).not.toHaveBeenCalled()
  })
})

describe('sticker caption', () => {
  const ctx = (type: string, body: string, explicitArgs?: string) =>
    ({
      message: { type, body },
      parsedCommand: explicitArgs === undefined ? undefined : { explicit: true, argsText: explicitArgs }
    }) as unknown as CommandContext

  it('never takes a caption from a document (its body is the file name)', () => {
    expect(resolveCaptionText(ctx('document', 'tenor (1).gif'))).toBeUndefined()
    expect(resolveCaptionText(ctx('document', '!s bom dia', 'bom dia'))).toBeUndefined()
  })

  it('still uses the caption of photos and videos', () => {
    expect(resolveCaptionText(ctx('image', 'bom dia grupo'))).toBe('bom dia grupo')
    expect(resolveCaptionText(ctx('chat', '!s bom dia', 'bom dia'))).toBe('bom dia')
  })
})
