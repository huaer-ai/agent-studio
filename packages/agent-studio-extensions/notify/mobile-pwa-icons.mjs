// Zero-dependency valid RGBA PNG icon generator for Mobile PWA (180x180 iOS, 192x192 & 512x512 Android/Web) (UX-P1-5).
import { deflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function inRoundedRect(nx, ny, radius) {
  const dx = Math.max(0, Math.abs(nx - 0.5) - (0.5 - radius));
  const dy = Math.max(0, Math.abs(ny - 0.5) - (0.5 - radius));
  return dx * dx + dy * dy <= radius * radius;
}

function inStudioChevron(nx, ny) {
  // Matches ICON_SVG: M36 88 L64 28 L92 88 H78 L64 57 L50 88 Z (normalized to [0..1])
  if (ny < 0.22 || ny > 0.69) return false;
  const t = (ny - 0.22) / (0.69 - 0.22);
  const outerHalf = t * 0.22;
  const dist = Math.abs(nx - 0.5);
  if (dist > outerHalf) return false;
  if (ny >= 0.445) {
    const innerT = (ny - 0.445) / (0.69 - 0.445);
    const innerHalf = innerT * 0.11;
    if (dist < innerHalf) return false;
  }
  return true;
}

/** Generate a valid RGBA PNG brand icon of the requested square pixel dimension. */
export function generateStudioIconPng(size) {
  const dim = Math.max(16, Math.min(512, Math.floor(Number(size) || 192)));
  const stride = 1 + dim * 4;
  const raw = Buffer.alloc(stride * dim);
  for (let y = 0; y < dim; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // PNG filter type 0 (None)
    const ny = (y + 0.5) / dim;
    for (let x = 0; x < dim; x += 1) {
      const nx = (x + 0.5) / dim;
      const off = rowOff + 1 + x * 4;
      if (!inRoundedRect(nx, ny, 0.22)) {
        raw[off] = 15; raw[off + 1] = 23; raw[off + 2] = 42; raw[off + 3] = 255; // #0f172a solid maskable backdrop
        continue;
      }
      const dxDot = nx - 0.5;
      const dyDot = ny - 0.656;
      if (dxDot * dxDot + dyDot * dyDot <= 0.0625 * 0.0625) {
        raw[off] = 34; raw[off + 1] = 197; raw[off + 2] = 94; raw[off + 3] = 255; // #22c55e live status dot
      } else if (inStudioChevron(nx, ny)) {
        raw[off] = 56; raw[off + 1] = 189; raw[off + 2] = 248; raw[off + 3] = 255; // #38bdf8 studio chevron
      } else {
        raw[off] = 15; raw[off + 1] = 23; raw[off + 2] = 42; raw[off + 3] = 255; // #0f172a background
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const ICON_PNG_180 = generateStudioIconPng(180);
export const ICON_PNG_192 = generateStudioIconPng(192);
export const ICON_PNG_512 = generateStudioIconPng(512);
