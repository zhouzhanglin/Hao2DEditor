/**
 * 纯 TypeScript 无损 RGBA8 PNG 编码器（不做 alpha 预乘）。
 *
 * 为什么不能用 Canvas2D `putImageData` + `toBlob('image/png')`：
 * 浏览器 Canvas2D 内部使用预乘 alpha，一旦把 16-bit 位置数据的低字节放进 A 通道，
 * A=0 时 RGB 会被清零、A 较小时 RGB 会产生严重量化失真。
 * 本编码器直接把原始 RGBA 字节流打包成标准 8-bit Truecolour+Alpha PNG，
 * 在桌面 WebView、浏览器与 Node/Vitest 环境下逐字节一致。
 */

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function adler32(bytes: Uint8Array): number {
  let a = 1
  let b = 0
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

function writeU32BE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff
  out[offset + 1] = (value >>> 16) & 0xff
  out[offset + 2] = (value >>> 8) & 0xff
  out[offset + 3] = value & 0xff
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  writeU32BE(chunk, 0, data.length)
  chunk[4] = type.charCodeAt(0)
  chunk[5] = type.charCodeAt(1)
  chunk[6] = type.charCodeAt(2)
  chunk[7] = type.charCodeAt(3)
  chunk.set(data, 8)
  const crc = crc32(chunk, 4, 8 + data.length)
  writeU32BE(chunk, 8 + data.length, crc)
  return chunk
}

/** 兜底：标准 zlib 存储块（无压缩，100% 符合 RFC 1950 / 1951，零依赖） */
function zlibStore(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535
  const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock))
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4)
  out[0] = 0x78
  out[1] = 0x01
  let pos = 2
  let src = 0
  for (let i = 0; i < blockCount; i++) {
    const len = Math.min(maxBlock, raw.length - src)
    const isFinal = i === blockCount - 1 ? 1 : 0
    out[pos++] = isFinal
    out[pos++] = len & 0xff
    out[pos++] = (len >>> 8) & 0xff
    const nlen = ~len & 0xffff
    out[pos++] = nlen & 0xff
    out[pos++] = (nlen >>> 8) & 0xff
    out.set(raw.subarray(src, src + len), pos)
    pos += len
    src += len
  }
  writeU32BE(out, pos, adler32(raw))
  return out
}

async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'function') {
    try {
      const stream = new CompressionStream('deflate')
      const writer = stream.writable.getWriter()
      const copy = new Uint8Array(raw.byteLength)
      copy.set(raw)
      const writing = writer.write(copy).then(() => writer.close())
      const response = new Response(stream.readable)
      const [buffer] = await Promise.all([response.arrayBuffer(), writing])
      return new Uint8Array(buffer)
    } catch {
      // 环境不支持 deflate 时静默回退到无压缩 zlib 存储块
    }
  }
  return zlibStore(raw)
}

/**
 * 将原始 RGBA8 像素（长度 = width * height * 4，行序自顶向下）无损编码为 PNG。
 */
export async function encodeRawRgbaPng(
  width: number,
  height: number,
  rgba: Uint8Array
): Promise<Uint8Array> {
  const w = Math.max(1, Math.floor(width))
  const h = Math.max(1, Math.floor(height))
  if (rgba.length < w * h * 4) {
    throw new Error(`RGBA buffer too small: expected ${w * h * 4}, got ${rgba.length}`)
  }

  // 每行前面加 1 字节过滤类型（0 = None）
  const stride = w * 4
  const scanlines = new Uint8Array((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1)
    scanlines[dst] = 0
    scanlines.set(rgba.subarray(y * stride, (y + 1) * stride), dst + 1)
  }

  const ihdr = new Uint8Array(13)
  writeU32BE(ihdr, 0, w)
  writeU32BE(ihdr, 4, h)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression: deflate
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace: none

  const compressed = await zlibDeflate(scanlines)
  const chunks = [
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', new Uint8Array(0))
  ]

  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}
