/** Quadros crus de uma animacao, prontos para o ffmpeg ler como rawvideo. */
export type RawFrames = {
  data: Buffer
  width: number
  height: number
  fps: number
  /** Tempo de cada quadro, em ms. */
  delays: number[]
  pixFmt: 'rgba' | 'rgb24'
}

/** Percorre os chunks de primeiro nivel de um RIFF/WEBP. */
function* webpChunks(webp: Buffer): Generator<{ fourcc: string; start: number; size: number }> {
  if (webp.length < 12 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') return
  for (let offset = 12; offset + 8 <= webp.length;) {
    const fourcc = webp.toString('ascii', offset, offset + 4)
    const size = webp.readUInt32LE(offset + 4)
    yield { fourcc, start: offset + 8, size }
    offset += 8 + size + (size % 2)
  }
}

/** WebP com mais de um quadro (chunks ANMF). */
export function isAnimatedWebp(webp: Buffer): boolean {
  for (const chunk of webpChunks(webp)) {
    if (chunk.fourcc === 'ANMF') return true
  }
  return false
}

/**
 * Ajusta os quadros de uma WebP animada, sem recodificar.
 * - `delays`: tempo de cada quadro em ms (quando informado).
 * - `blend: false`: liga "nao misturar com o quadro anterior". Com quadros inteiros,
 *   cada quadro substitui o anterior; evita rastro em figurinha com fundo transparente
 *   e nao depende do player tocar todos os quadros em ordem.
 */
export function setAnimationFrames(webp: Buffer, options: { delays?: number[]; blend: boolean }): Buffer {
  const output = Buffer.from(webp)
  let index = 0
  for (const chunk of webpChunks(output)) {
    if (chunk.fourcc !== 'ANMF' || chunk.size < 16) continue
    const delay = options.delays?.[index]
    if (delay !== undefined) output.writeUIntLE(Math.min(0xffffff, Math.max(1, Math.round(delay))), chunk.start + 12, 3)
    const flagsAt = chunk.start + 15
    // bit 1: metodo de mistura (1 = nao misturar); bit 0: descarte
    output[flagsAt] = options.blend ? output[flagsAt]! & ~0x02 : output[flagsAt]! | 0x02
    index++
  }
  return output
}
