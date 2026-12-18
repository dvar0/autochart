// Harmonix .png_xbox / .png_ps3 texture decoder (DXT1/DXT5) and PNG writer.
// Sources:
//   https://milo.ipg.pw/index.php/Texture_File_Format
//   https://github.com/maxton/LibForge
// Pure JavaScript, no Node APIs and no dependencies.

const TEX_HEADER_SIZE = 0x20;
const DXT1_ENCODING = 8;
const DXT5_ENCODING = 24;
// verify against real files: Xbox 360 stores each 16-bit DXT word
// byte-swapped relative to PC DDS/DXT order; .png_ps3 does not.
const XBOX_SWAP16_DEFAULT = true;

// verify against real files: the 32-byte Harmonix bitmap header field
// offsets (and mip 0 coming first, not GPU-tiled/swizzled).
/**
 * Parses the 32-byte Harmonix bitmap header.
 * Returns { version, bpp, encoding, mipmaps, width, height, bpl, dataOffset }
 * or null when the bytes are too short or have no dimensions.
 */
export function parseXboxTexHeader(bytes) {
  if (!bytes || bytes.length < TEX_HEADER_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[0];
  const bpp = bytes[1];
  const encoding = view.getUint32(2, true);
  const mipmaps = bytes[6];
  const width = view.getUint16(7, true);
  const height = view.getUint16(9, true);
  const bpl = view.getUint16(11, true);
  if (!width || !height) return null;
  return { version, bpp, encoding, mipmaps, width, height, bpl, dataOffset: TEX_HEADER_SIZE };
}

function expand565(value) {
  const r = (value >> 11) & 0x1f;
  const g = (value >> 5) & 0x3f;
  const b = value & 0x1f;
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

function colorPalette(color0, color1, fourColor) {
  const a = expand565(color0);
  const b = expand565(color1);
  if (fourColor || color0 > color1) {
    return [
      [a[0], a[1], a[2], 255],
      [b[0], b[1], b[2], 255],
      [
        Math.floor((2 * a[0] + b[0]) / 3),
        Math.floor((2 * a[1] + b[1]) / 3),
        Math.floor((2 * a[2] + b[2]) / 3),
        255,
      ],
      [
        Math.floor((a[0] + 2 * b[0]) / 3),
        Math.floor((a[1] + 2 * b[1]) / 3),
        Math.floor((a[2] + 2 * b[2]) / 3),
        255,
      ],
    ];
  }
  return [
    [a[0], a[1], a[2], 255],
    [b[0], b[1], b[2], 255],
    [Math.floor((a[0] + b[0]) / 2), Math.floor((a[1] + b[1]) / 2), Math.floor((a[2] + b[2]) / 2), 255],
    [0, 0, 0, 0],
  ];
}

function alphaPalette(alpha0, alpha1) {
  const palette = new Uint8Array(8);
  palette[0] = alpha0;
  palette[1] = alpha1;
  if (alpha0 > alpha1) {
    for (let i = 1; i <= 6; i += 1) {
      palette[1 + i] = Math.floor(((7 - i) * alpha0 + i * alpha1) / 7);
    }
  } else {
    for (let i = 1; i <= 4; i += 1) {
      palette[1 + i] = Math.floor(((5 - i) * alpha0 + i * alpha1) / 5);
    }
    palette[6] = 0;
    palette[7] = 255;
  }
  return palette;
}

/**
 * Decodes a DXT1 or DXT5 .png_xbox/.png_ps3 texture to RGBA.
 * swapXbox16 swaps each 16-bit word of a DXT block (Xbox 360 order) before
 * standard DXT decoding; pass false for .png_ps3.
 * Returns { width, height, rgba } or null for unsupported/corrupt input.
 */
export function decodeXboxTexRgba(bytes, { swapXbox16 = XBOX_SWAP16_DEFAULT } = {}) {
  const header = parseXboxTexHeader(bytes);
  if (!header) return null;
  const { width, height, encoding, dataOffset } = header;
  if (encoding !== DXT1_ENCODING && encoding !== DXT5_ENCODING) return null;
  if (width > 8192 || height > 8192) return null;
  const isDxt5 = encoding === DXT5_ENCODING;
  const blockSize = isDxt5 ? 16 : 8;
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  const required = blocksX * blocksY * blockSize;
  if (bytes.length < dataOffset + required) return null;

  const rgba = new Uint8Array(width * height * 4);
  const block = new Uint8Array(blockSize);
  let pos = dataOffset;

  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      if (swapXbox16) {
        for (let k = 0; k < blockSize; k += 2) {
          block[k] = bytes[pos + k + 1];
          block[k + 1] = bytes[pos + k];
        }
      } else {
        block.set(bytes.subarray(pos, pos + blockSize));
      }
      pos += blockSize;

      let alphaTable = null;
      const colorOffset = isDxt5 ? 8 : 0;
      if (isDxt5) alphaTable = alphaPalette(block[0], block[1]);
      const color0 = block[colorOffset] | (block[colorOffset + 1] << 8);
      const color1 = block[colorOffset + 2] | (block[colorOffset + 3] << 8);
      const colors = colorPalette(color0, color1, isDxt5);
      const indices = (
        block[colorOffset + 4] |
        (block[colorOffset + 5] << 8) |
        (block[colorOffset + 6] << 16) |
        (block[colorOffset + 7] << 24)
      ) >>> 0;

      for (let p = 0; p < 16; p += 1) {
        const px = bx * 4 + (p & 3);
        const py = by * 4 + (p >> 2);
        if (px >= width || py >= height) continue;
        const colorIndex = (indices >>> (p * 2)) & 3;
        const color = colors[colorIndex];
        let alpha = color[3];
        if (isDxt5) {
          const bitOffset = p * 3;
          const byteIndex = 2 + (bitOffset >> 3);
          const shift = bitOffset & 7;
          let bits = block[byteIndex];
          if (byteIndex + 1 < 8) bits |= block[byteIndex + 1] << 8;
          alpha = alphaTable[(bits >> shift) & 7];
        }
        const at = (py * width + px) * 4;
        rgba[at] = color[0];
        rgba[at + 1] = color[1];
        rgba[at + 2] = color[2];
        rgba[at + 3] = alpha;
      }
    }
  }
  return { width, height, rgba };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, start, length) {
  let crc = 0xffffffff;
  for (let i = start; i < start + length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 4 + data.length), false);
  return out;
}

async function deflateBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Minimal RGBA PNG writer using CompressionStream("deflate"). */
export async function encodeRgbaToPng(width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("PNG width and height must be positive integers.");
  }
  if (!rgba || rgba.length < width * height * 4) {
    throw new RangeError("RGBA buffer is smaller than width * height * 4.");
  }
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 0;
    raw.set(rgba.subarray(y * stride, y * stride + stride), row + 1);
  }
  const compressed = await deflateBytes(raw);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Decodes a .png_xbox/.png_ps3 texture straight to PNG bytes, or null. */
export async function decodeXboxTexToPng(bytes, opts) {
  const decoded = decodeXboxTexRgba(bytes, opts);
  if (!decoded) return null;
  return encodeRgbaToPng(decoded.width, decoded.height, decoded.rgba);
}
