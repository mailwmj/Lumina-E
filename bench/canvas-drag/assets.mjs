// Generates the 2048x2048 fixture images into a temp directory (gitignored).
// Pure Node: a minimal PNG encoder on top of zlib, no extra dependency.
import { deflateSync } from 'node:zlib';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width, height, rgb) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function paint(size, seed) {
  const buffer = Buffer.alloc(size * size * 3);
  const palette = [
    [246, 176, 96], [96, 168, 246], [150, 226, 170], [232, 148, 196],
    [186, 158, 236], [240, 214, 128], [132, 206, 210], [226, 148, 140],
    [170, 186, 226],
  ][seed % 9];
  const twoPi = Math.PI * 2;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      // Smooth, photo-ish structure: two low-frequency blobs plus a soft gradient.
      const blobA = Math.sin((u * 2.1 + seed * 0.7) * twoPi) * Math.cos((v * 1.7 - seed) * twoPi);
      const blobB = Math.sin((u * 5.3 - v * 3.1 + seed) * twoPi) * 0.5;
      const vignette = 1 - 0.55 * ((u - 0.5) ** 2 + (v - 0.5) ** 2) * 2;
      const shade = 0.55 + 0.28 * blobA + 0.12 * blobB;
      const offset = (y * size + x) * 3;
      buffer[offset] = Math.max(0, Math.min(255, palette[0] * shade * vignette));
      buffer[offset + 1] = Math.max(0, Math.min(255, palette[1] * shade * vignette));
      buffer[offset + 2] = Math.max(0, Math.min(255, palette[2] * shade * vignette));
    }
  }
  return buffer;
}

async function writeIfMissing(filePath, size, seed) {
  try {
    const info = await stat(filePath);
    if (info.size > 512) return filePath;
  } catch {
    // missing: regenerate below
  }
  await writeFile(filePath, encodePng(size, size, paint(size, seed)));
  return filePath;
}

/**
 * Full-size originals (2048) plus the 512px previews the canvas shows while the
 * node is not focused, matching how real projects store both.
 */
export async function ensureAssets(assetDir, count, size, previewSize = 512) {
  await mkdir(assetDir, { recursive: true });
  const created = [];
  for (let index = 1; index <= count; index += 1) {
    created.push(await writeIfMissing(path.join(assetDir, `bench-${index}.png`), size, index));
    created.push(
      await writeIfMissing(path.join(assetDir, `bench-${index}-preview.png`), previewSize, index)
    );
  }
  return created;
}
