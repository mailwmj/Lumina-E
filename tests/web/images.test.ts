import { embedMetadata, readMetadata } from '@/platform/web/storyboardPng';
import { expect, it } from 'vitest';
import { invoke } from '@/platform/web/core';
import { save } from '@/platform/web/plugin-dialog';
import { openUrl } from '@/platform/web/plugin-opener';

// Encoded by image.rs encode_png_with_storyboard_metadata (transparent 2 × 2).
const source = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAWmlUWHRMdW1pbmFDYW52YXNNZXRhZGF0YQAAAAAAeyJncmlkUm93cyI6MSwiZ3JpZENvbHMiOjIsImZyYW1lTm90ZXMiOlsi5Lit5paHXG7nrKzkuozooYwiLCIiXX0ka1GvAAAAHUlEQVR4AQESAO3/AAAAAAAAAAAAAAAAAAAAAAAAABIAAYmOiYwAAAAASUVORK5CYII=';
const metadata = { gridRows: 1, gridCols: 2, frameNotes: ['中文\n第二行', ''] };

it('reads Rust iTXt without decoding the image', async () => {
  expect(await invoke('read_storyboard_image_metadata', { source })).toEqual(metadata);
});

it('emits byte-identical iTXt including CRC before IDAT and rejects corruption', async () => {
  const rust = await (await fetch(source)).blob();
  const bytes = new Uint8Array(await rust.arrayBuffer());
  const end = 33 + 12 + new DataView(bytes.buffer).getUint32(33);
  const plain = new Blob([rust.slice(0, 33), rust.slice(end)]);
  expect(await readMetadata(plain)).toBeNull();
  expect(await embedMetadata(plain, metadata).arrayBuffer()).toEqual(bytes.buffer);
  bytes[end - 1] ^= 1;
  await expect(readMetadata(new Blob([bytes]))).rejects.toThrow();
});

it('returns a filename for browser downloads and refuses script links', async () => {
  expect(await save({ defaultPath: '帧.png' })).toBe('帧.png');
  await expect(openUrl('javascript:alert(1)')).rejects.toThrow();
});
