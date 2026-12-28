import { expect, it, vi } from 'vitest';
import { invoke } from '@/platform/web/core';
import { decode, region, saveImage, surface } from '@/platform/web/pixels';

vi.mock('@/platform/web/pixels', () => ({
  decode: vi.fn(async () => ({ width: 121, height: 85, close: vi.fn() })),
  region: vi.fn(async () => new Blob()),
  saveImage: vi.fn(async () => '/result.png'),
  surface: vi.fn(),
  encode: vi.fn(async () => new Blob()),
}));

// Geometry from image.rs on a 121 × 85 grid with 2px separators.
it('skips separators and gives the first row the leftover pixel', async () => {
  const command = invoke('split_image_source', {
    source: 'grid', projectId: 'original', rows: 2, cols: 3, lineThickness: 2,
  });
  await command;
  expect(vi.mocked(region).mock.calls.map(call => call.slice(1))).toEqual([
    [0, 0, 39, 42], [41, 0, 39, 42], [82, 0, 39, 42],
    [0, 44, 39, 41], [41, 44, 39, 41], [82, 44, 39, 41],
  ]);
  expect(vi.mocked(saveImage).mock.calls.map(([id]) => id)).toEqual(Array(6).fill('original'));
});

it('floors the origin and dimensions independently and clamps to the image', async () => {
  const crop = (options: object) => invoke('crop_image_source', {
    payload: { source: 'grid', projectId: 'original', ...options },
  });
  await crop({ cropX: 41.9, cropY: 0.7, cropWidth: 38.5, cropHeight: 41.2 });
  expect(region).toHaveBeenLastCalledWith(expect.anything(), 41, 0, 38, 41);
  await crop({ cropX: -2, cropY: 83.1, cropWidth: 200, cropHeight: 20 });
  expect(region).toHaveBeenLastCalledWith(expect.anything(), 0, 83, 121, 2);
  await crop({ aspectRatio: '1:1' });
  expect(region).toHaveBeenLastCalledWith(expect.anything(), 18, 0, 85, 85);
});

it('clips cover and centers contain while allowing an individual frame to grow', async () => {
  const drawImage = vi.fn();
  const context = { drawImage, fillRect() {}, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {} };
  vi.mocked(surface).mockReturnValue(context as unknown as CanvasRenderingContext2D);
  for (const imageFit of ['cover', 'contain']) {
    vi.mocked(decode)
      .mockResolvedValueOnce({ width: 39, height: 42, close() {} } as ImageBitmap)
      .mockResolvedValueOnce({ width: 10, height: 20, close() {} } as ImageBitmap);
    const result = await invoke('merge_storyboard_images', { payload: {
      frameSources: ['first', 'second'], projectId: 'original', rows: 2, cols: 3,
      cellGap: 6, outerPadding: 5, noteHeight: 0, fontSize: 12, backgroundColor: '#ffffff',
      maxDimension: 1024, imageFit,
    } });
    expect(result).toMatchObject({ canvasWidth: 139, canvasHeight: 100, gap: 6, padding: 5 });
  }
  expect(drawImage.mock.calls.map(call => call.slice(1))).toEqual([
    [5, 5, 39, 42], [50, -13, 39, 78],
    [5, 5, 39, 42], [59, 5, 21, 42],
  ]);
});
