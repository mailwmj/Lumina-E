import { it, expect } from 'vitest';
import i18n from '@/i18n';
import { validateVideoMedia } from './videoMediaLimits';
import type { VideoRequest } from './videoGenerationPlan';

function wave(seconds: number) {
  const size = seconds * 8000;
  const bytes = new Uint8Array(44 + size);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('RIFF    WAVEfmt '));
  bytes.set(new TextEncoder().encode('data'), 36);
  for (const [offset, value] of [[4, size + 36], [16, 16], [24, 8000], [28, 8000], [40, size]]) {
    view.setUint32(offset, value, true);
  }
  for (const [offset, value] of [[20, 1], [22, 1], [32, 1], [34, 8]]) view.setUint16(offset, value, true);
  return 'data:audio/wav;base64,' + btoa(String.fromCharCode(...bytes));
}

it('checks actual PCM clip lengths, total, file sizes and invalid content before submitting', async () => {
  await i18n.changeLanguage('zh');
  const request: VideoRequest = {
    public_model_id: 'test-video', prompt: '海边', images: [], videos: [], audios: [wave(1), wave(2)],
    params: { mode: 'reference', seconds: 5, aspect_ratio: '16:9', resolution: '720p' },
  };
  await validateVideoMedia(request, { audio_min_ms: 1000, audio_max_ms: 2000, audio_total_ms: 3000 }, i18n.t);
  await expect(validateVideoMedia(request, { audio_min_ms: 1001 }, i18n.t)).rejects.toThrow('至少');
  await expect(validateVideoMedia(request, { audio_max_ms: 1999 }, i18n.t)).rejects.toThrow('单段');
  await expect(validateVideoMedia(request, { audio_total_ms: 2999 }, i18n.t)).rejects.toThrow('合计');
  await expect(validateVideoMedia(request, { media_total_ms: 2999 }, i18n.t)).rejects.toThrow('音视频');
  await expect(validateVideoMedia(request, { audio_max_bytes: 16043 }, i18n.t)).rejects.toThrow('字节');
  await expect(validateVideoMedia({ ...request, audios: ['data:audio/wav;base64,AAAA'] },
    { audio_max_ms: 3000 }, i18n.t)).rejects.toThrow('无法读取');
});
