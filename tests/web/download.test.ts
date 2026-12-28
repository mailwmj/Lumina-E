// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { files } from '@/platform/web/commands/files';

vi.mock('@/platform/web/commands/assets', () => ({
  sourceBlob: async (source: string) => new Blob([source], { type: source === 'video' ? 'video/mp4' : 'image/png' }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps each download URL alive for a full minute from its own click', async () => {
  vi.useFakeTimers();
  vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:video').mockReturnValueOnce('blob:frame');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await files.save_video_source_to_path({ videoUrl: 'video', targetPath: 'clip.mp4' });
  vi.advanceTimersByTime(1000);
  await files.save_image_source_to_directory({ source: 'frame', suggestedFileName: 'frame' });
  vi.advanceTimersByTime(58999);
  expect(revoke).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(revoke.mock.calls).toEqual([['blob:video']]);
  vi.advanceTimersByTime(1000);
  expect(revoke.mock.calls).toEqual([['blob:video'], ['blob:frame']]);
});
