// Harmonix .png_xbox / .png_ps3 texture decoder (DXT1/DXT5) and PNG writer.
// Pure JavaScript, no Node APIs and no dependencies.

const TEX_HEADER_SIZE = 0x20;
const DXT1_ENCODING = 8;
const DXT5_ENCODING = 24;
// Xbox 360 stores each 16-bit DXT word byte-swapped relative to PC DDS/DXT
// order; .png_ps3 does not.
const XBOX_SWAP16_DEFAULT = true;

/**
 * Parses the 32-byte Harmonix bitmap header (mip 0 comes first, not GPU-tiled).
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

// ---------- PNG reader & DXT1 .png_xbox encoder for Rock Band 3 export ----------

async function inflateBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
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

function pngReadU32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/**
 * Decodes an 8-bit (and low-bit-depth palette/gray) non-interlaced PNG into
 * { width, height, rgba }. Throws a plain error for unsupported or damaged PNGs.
 */
export async function decodePngRgba(pngBytes) {
  if (!(pngBytes instanceof Uint8Array)) pngBytes = new Uint8Array(pngBytes);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngBytes.length < 8 || !signature.every((byte, index) => pngBytes[index] === byte)) {
    throw new Error("Not a PNG image.");
  }
  let at = 8;
  let ihdr = null;
  let palette = null;
  let transparency = null;
  const idat = [];
  let ended = false;
  while (at + 12 <= pngBytes.length) {
    const length = pngReadU32(pngBytes, at);
    const type = String.fromCharCode(pngBytes[at + 4], pngBytes[at + 5], pngBytes[at + 6], pngBytes[at + 7]);
    const dataStart = at + 8;
    if (dataStart + length + 4 > pngBytes.length) throw new Error("PNG chunk is truncated.");
    const data = pngBytes.subarray(dataStart, dataStart + length);
    if (type === "IHDR") {
      if (length !== 13) throw new Error("PNG IHDR chunk has the wrong size.");
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      ihdr = {
        width: view.getUint32(0, false),
        height: view.getUint32(4, false),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === "PLTE") {
      palette = data.slice();
    } else if (type === "tRNS") {
      transparency = data.slice();
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      ended = true;
      break;
    }
    at = dataStart + length + 4;
  }
  if (!ihdr || !ended) throw new Error("PNG is missing its header or end chunk.");
  const { width, height, bitDepth, colorType, compression, filter, interlace } = ihdr;
  if (!width || !height || width > 16384 || height > 16384) throw new Error("PNG dimensions are unsupported.");
  if (compression !== 0 || filter !== 0 || interlace !== 0) {
    throw new Error("Interlaced or compressed-filter PNGs are not supported.");
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG color type ${colorType}.`);
  const allowedDepths = colorType === 3 ? [1, 2, 4, 8] : colorType === 0 ? [1, 2, 4, 8] : [8];
  if (!allowedDepths.includes(bitDepth)) {
    throw new Error(`Unsupported PNG bit depth ${bitDepth} for color type ${colorType}.`);
  }
  if (colorType === 3 && (!palette || palette.length < 3)) throw new Error("Indexed PNG has no palette.");
  if (!idat.length) throw new Error("PNG has no image data.");
  const compressed = new Uint8Array(idat.reduce((sum, part) => sum + part.length, 0));
  let compressedAt = 0;
  for (const part of idat) {
    compressed.set(part, compressedAt);
    compressedAt += part.length;
  }
  const raw = await inflateBytes(compressed);
  const bitsPerPixel = channels * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const expected = (rowBytes + 1) * height;
  if (raw.length < expected) throw new Error("PNG image data is truncated.");
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const rows = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[y * (rowBytes + 1)];
    const src = y * (rowBytes + 1) + 1;
    const row = y * rowBytes;
    const prev = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const value = raw[src + x];
      let a = 0;
      let b = 0;
      let c = 0;
      if (filterType !== 0) {
        if (x >= bpp) a = rows[row + x - bpp];
        if (y > 0) {
          b = rows[prev + x];
          if (x >= bpp) c = rows[prev + x - bpp];
        }
      }
      let out;
      if (filterType === 0) out = value;
      else if (filterType === 1) out = value + a;
      else if (filterType === 2) out = value + b;
      else if (filterType === 3) out = value + Math.floor((a + b) / 2);
      else if (filterType === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        out = value + predictor;
      } else {
        throw new Error(`Unsupported PNG filter type ${filterType}.`);
      }
      rows[row + x] = out & 0xff;
    }
  }
  const sample = (row, x, depth) => {
    if (depth === 8) return rows[row + x];
    const bitOffset = x * depth;
    const byte = rows[row + (bitOffset >> 3)];
    const shift = 8 - depth - (bitOffset & 7);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  const scale = (value, depth) => {
    if (depth === 8) return value;
    return Math.round((value * 255) / ((1 << depth) - 1));
  };
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const row = y * rowBytes;
    for (let x = 0; x < width; x += 1) {
      const outAt = (y * width + x) * 4;
      if (colorType === 6) {
        const at = row + x * 4;
        rgba[outAt] = rows[at];
        rgba[outAt + 1] = rows[at + 1];
        rgba[outAt + 2] = rows[at + 2];
        rgba[outAt + 3] = rows[at + 3];
      } else if (colorType === 2) {
        const at = row + x * 3;
        rgba[outAt] = rows[at];
        rgba[outAt + 1] = rows[at + 1];
        rgba[outAt + 2] = rows[at + 2];
        rgba[outAt + 3] = 255;
      } else if (colorType === 4) {
        const at = row + x * 2;
        rgba[outAt] = rows[at];
        rgba[outAt + 1] = rows[at];
        rgba[outAt + 2] = rows[at];
        rgba[outAt + 3] = rows[at + 1];
      } else if (colorType === 0) {
        const gray = scale(sample(row, x, bitDepth), bitDepth);
        rgba[outAt] = gray;
        rgba[outAt + 1] = gray;
        rgba[outAt + 2] = gray;
        rgba[outAt + 3] = 255;
      } else {
        const index = sample(row, x, bitDepth);
        const palAt = index * 3;
        if (palAt + 2 < palette.length) {
          rgba[outAt] = palette[palAt];
          rgba[outAt + 1] = palette[palAt + 1];
          rgba[outAt + 2] = palette[palAt + 2];
        }
        rgba[outAt + 3] = transparency && index < transparency.length ? transparency[index] : 255;
      }
    }
  }
  return { width, height, rgba };
}

/** Box-filter area downsample of an RGBA buffer to targetW x targetH. */
export function downsampleRgba(rgba, width, height, targetWidth, targetHeight) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("Source dimensions must be positive integers.");
  }
  if (!Number.isInteger(targetWidth) || !Number.isInteger(targetHeight) || targetWidth <= 0 || targetHeight <= 0) {
    throw new RangeError("Target dimensions must be positive integers.");
  }
  if (!rgba || rgba.length < width * height * 4) throw new RangeError("RGBA buffer is too small.");
  if (targetWidth === width && targetHeight === height) return new Uint8Array(rgba.subarray(0, width * height * 4));
  const sums = new Float64Array(targetWidth * targetHeight * 4);
  const scaleX = width / targetWidth;
  const scaleY = height / targetHeight;
  for (let ty = 0; ty < targetHeight; ty += 1) {
    const sy0 = ty * scaleY;
    const sy1 = (ty + 1) * scaleY;
    const yStart = Math.floor(sy0);
    const yEnd = Math.ceil(sy1);
    for (let tx = 0; tx < targetWidth; tx += 1) {
      const sx0 = tx * scaleX;
      const sx1 = (tx + 1) * scaleX;
      const xStart = Math.floor(sx0);
      const xEnd = Math.ceil(sx1);
      const outAt = (ty * targetWidth + tx) * 4;
      let weightSum = 0;
      for (let sy = yStart; sy < yEnd; sy += 1) {
        const wy = Math.min(sy1, sy + 1) - Math.max(sy0, sy);
        if (wy <= 0) continue;
        for (let sx = xStart; sx < xEnd; sx += 1) {
          const wx = Math.min(sx1, sx + 1) - Math.max(sx0, sx);
          if (wx <= 0) continue;
          const weight = wx * wy;
          const at = (sy * width + sx) * 4;
          sums[outAt] += rgba[at] * weight;
          sums[outAt + 1] += rgba[at + 1] * weight;
          sums[outAt + 2] += rgba[at + 2] * weight;
          sums[outAt + 3] += rgba[at + 3] * weight;
          weightSum += weight;
        }
      }
      if (weightSum > 0) {
        sums[outAt] /= weightSum;
        sums[outAt + 1] /= weightSum;
        sums[outAt + 2] /= weightSum;
        sums[outAt + 3] /= weightSum;
      }
    }
  }
  const out = new Uint8Array(targetWidth * targetHeight * 4);
  for (let i = 0; i < out.length; i += 1) out[i] = Math.max(0, Math.min(255, Math.round(sums[i])));
  return out;
}

function expandRgb565(value) {
  const r = (value >> 11) & 0x1f;
  const g = (value >> 5) & 0x3f;
  const b = value & 0x1f;
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

function packRgb565(r, g, b) {
  const r5 = Math.max(0, Math.min(31, Math.round((r * 31) / 255)));
  const g6 = Math.max(0, Math.min(63, Math.round((g * 63) / 255)));
  const b5 = Math.max(0, Math.min(31, Math.round((b * 31) / 255)));
  return (r5 << 11) | (g6 << 5) | b5;
}

function encodeDxt1Level(rgba, width, height, out, outOffset, swapXbox16) {
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  let pos = outOffset;
  const pixels = new Uint8Array(16 * 3);
  const block = new Uint8Array(8);
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      let minR = 255;
      let minG = 255;
      let minB = 255;
      let maxR = 0;
      let maxG = 0;
      let maxB = 0;
      for (let p = 0; p < 16; p += 1) {
        const px = Math.min(width - 1, bx * 4 + (p & 3));
        const py = Math.min(height - 1, by * 4 + (p >> 2));
        const at = (py * width + px) * 4;
        const r = rgba[at];
        const g = rgba[at + 1];
        const b = rgba[at + 2];
        pixels[p * 3] = r;
        pixels[p * 3 + 1] = g;
        pixels[p * 3 + 2] = b;
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (g < minG) minG = g;
        if (g > maxG) maxG = g;
        if (b < minB) minB = b;
        if (b > maxB) maxB = b;
      }
      const insetR = (maxR - minR) >> 4;
      const insetG = (maxG - minG) >> 4;
      const insetB = (maxB - minB) >> 4;
      minR = Math.min(255, minR + insetR);
      maxR = Math.max(0, maxR - insetR);
      minG = Math.min(255, minG + insetG);
      maxG = Math.max(0, maxG - insetG);
      minB = Math.min(255, minB + insetB);
      maxB = Math.max(0, maxB - insetB);
      let c0 = packRgb565(maxR, maxG, maxB);
      let c1 = packRgb565(minR, minG, minB);
      if (c0 < c1) {
        const swap = c0;
        c0 = c1;
        c1 = swap;
      }
      let indices = 0;
      if (c0 !== c1) {
        const p0 = expandRgb565(c0);
        const p1 = expandRgb565(c1);
        const p2 = [
          Math.floor((2 * p0[0] + p1[0]) / 3),
          Math.floor((2 * p0[1] + p1[1]) / 3),
          Math.floor((2 * p0[2] + p1[2]) / 3),
        ];
        const p3 = [
          Math.floor((p0[0] + 2 * p1[0]) / 3),
          Math.floor((p0[1] + 2 * p1[1]) / 3),
          Math.floor((p0[2] + 2 * p1[2]) / 3),
        ];
        const palette = [p0, p1, p2, p3];
        for (let p = 0; p < 16; p += 1) {
          const r = pixels[p * 3];
          const g = pixels[p * 3 + 1];
          const b = pixels[p * 3 + 2];
          let bestIndex = 0;
          let bestDistance = Infinity;
          for (let i = 0; i < 4; i += 1) {
            const dr = r - palette[i][0];
            const dg = g - palette[i][1];
            const db = b - palette[i][2];
            const distance = dr * dr + dg * dg + db * db;
            if (distance < bestDistance) {
              bestDistance = distance;
              bestIndex = i;
            }
          }
          indices |= (bestIndex & 3) << (p * 2);
        }
      }
      block[0] = c0 & 0xff;
      block[1] = (c0 >>> 8) & 0xff;
      block[2] = c1 & 0xff;
      block[3] = (c1 >>> 8) & 0xff;
      block[4] = indices & 0xff;
      block[5] = (indices >>> 8) & 0xff;
      block[6] = (indices >>> 16) & 0xff;
      block[7] = (indices >>> 24) & 0xff;
      if (swapXbox16) {
        for (let k = 0; k < 8; k += 2) {
          const tmp = block[k];
          out[pos + k] = block[k + 1];
          out[pos + k + 1] = tmp;
        }
      } else {
        for (let k = 0; k < 8; k += 1) out[pos + k] = block[k];
      }
      pos += 8;
    }
  }
  return pos - outOffset;
}

/**
 * Encodes RGBA into a Harmonix .png_xbox texture (DXT1, mipmaps extra levels
 * after mip 0, Xbox 360 16-bit pair swap by default).
 */
export function encodeRgbaToXboxTex(width, height, rgba, { mipmaps = 4, swapXbox16 = true } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("Texture dimensions must be positive integers.");
  }
  if (width % 4 !== 0 || height % 4 !== 0) throw new RangeError("Texture dimensions must be multiples of 4.");
  if (!rgba || rgba.length < width * height * 4) throw new RangeError("RGBA buffer is too small.");
  const extra = Math.max(0, Math.floor(Number(mipmaps) || 0));
  const levels = [];
  let levelW = width;
  let levelH = height;
  let levelRgba = rgba;
  for (let level = 0; level <= extra; level += 1) {
    if (level > 0) {
      levelW = Math.floor(levelW / 2);
      levelH = Math.floor(levelH / 2);
    }
    if (levelW < 4 || levelH < 4) {
      throw new RangeError("Mipmap count exceeds the texture dimensions.");
    }
    const dataSize = Math.ceil(levelW / 4) * Math.ceil(levelH / 4) * 8;
    levels.push({ width: levelW, height: levelH, rgba: levelRgba, dataSize });
    if (level < extra) levelRgba = downsampleRgba(levelRgba, levelW, levelH, Math.floor(levelW / 2), Math.floor(levelH / 2));
  }
  const totalData = levels.reduce((sum, level) => sum + level.dataSize, 0);
  const out = new Uint8Array(32 + totalData);
  const view = new DataView(out.buffer);
  out[0] = 1;
  out[1] = 4;
  view.setUint32(2, DXT1_ENCODING, true);
  out[6] = extra;
  view.setUint16(7, width, true);
  view.setUint16(9, height, true);
  view.setUint16(11, width / 2, true);
  let at = 32;
  for (const level of levels) {
    encodeDxt1Level(level.rgba, level.width, level.height, out, at, swapXbox16);
    at += level.dataSize;
  }
  return out;
}
