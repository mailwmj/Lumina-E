import i18n from 'i18next';
import type { StoryboardImageMetadata } from '@/commands/image';

const key = 'LuminaCanvasMetadata';
const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });

function crc32(bytes: Uint8Array) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

// Input is freshly encoded, so there is no stale text or EXIF orientation.
// Rust's read_info stops at IDAT. Place uncompressed UTF-8 immediately after IHDR.
export function embedMetadata(png: Blob, metadata: StoryboardImageMetadata) {
  const data = encoder.encode('iTXt' + key + '\0\0\0\0\0' + JSON.stringify(metadata));
  const chunk = new Uint8Array(data.length + 8);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length - 4);
  chunk.set(data, 4);
  view.setUint32(data.length + 4, crc32(data));
  return new Blob([png.slice(0, 33), chunk, png.slice(33)], { type: 'image/png' });
}

function invalid() {
  return new Error(i18n.t('studio.invalidMetadata'));
}

async function inflate(data: Uint8Array<ArrayBuffer>) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 2 * 1024 * 1024) {
      await reader.cancel();
      throw invalid();
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function parseText(type: string, data: Uint8Array<ArrayBuffer>): Promise<StoryboardImageMetadata> {
  const compressed = type === 'zTXt' || (type === 'iTXt' && data[0] === 1);
  if (type === 'iTXt') {
    const languageEnd = data.indexOf(0, 2);
    const keywordEnd = data.indexOf(0, languageEnd + 1);
    if (languageEnd < 0 || keywordEnd < 0 || data[0] > 1 || data[1] !== 0) throw invalid();
    data = data.subarray(keywordEnd + 1);
  } else if (type === 'zTXt') {
    if (data[0] !== 0) throw invalid();
    data = data.subarray(1);
  }
  if (compressed) data = await inflate(data);
  const text = type === 'iTXt' ? utf8.decode(data) : Array.from(data, n => String.fromCharCode(n)).join('');
  const metadata = JSON.parse(text);
  const validSize = (n: number) => Number.isInteger(n) && n > 0 && n <= 0xffffffff;
  if (!validSize(metadata?.gridRows) || !validSize(metadata.gridCols) ||
      !Array.isArray(metadata.frameNotes) || !metadata.frameNotes.every((note: unknown) => typeof note === 'string')) {
    throw invalid();
  }
  return metadata;
}

export async function readMetadata(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (bytes.length < 8 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return null;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const end = offset + 8 + view.getUint32(offset);
    if (end + 4 > bytes.length) throw invalid();
    const type = utf8.decode(bytes.subarray(offset + 4, offset + 8));
    if (type === 'IDAT') return null;
    const data = bytes.subarray(offset + 8, end);
    if (['iTXt', 'tEXt', 'zTXt'].includes(type) && data[key.length] === 0 &&
        String.fromCharCode(...data.subarray(0, key.length)) === key) {
      if (crc32(bytes.subarray(offset + 4, end)) !== view.getUint32(end)) throw invalid();
      return parseText(type, data.subarray(key.length + 1));
    }
    offset = end + 4;
  }
  throw invalid();
}
