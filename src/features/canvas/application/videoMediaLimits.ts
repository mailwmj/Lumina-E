import { canvasAssetId } from '@/platform/assetUrl';
import { isDesktop } from '@/platform/runtime';
import type { TFunction } from 'i18next';
import type { VideoRules } from '@/commands/managed';
import type { VideoRequest } from './videoGenerationPlan';
import { resolveAudioDisplayUrl, resolveVideoDisplayUrl } from './imageData';

class ReferenceSizeError extends Error {}

async function readReference(url: string, remaining: number, tooLarge: string) {
  const local = isDesktop() ? /^(?:asset:|https?:\/\/asset\.localhost\/|data:)/i.test(url) : canvasAssetId(url);
  if (!local) throw new Error('Expected local media');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) throw new Error('Unreadable local media');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > remaining) throw new ReferenceSizeError(tooLarge);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks);
}

async function durationMs(blob: Blob, kind: 'audio' | 'video') {
  const { Input, BlobSource, MP4, QTFF, WEBM, WAVE, OGG, FLAC, MP3, ADTS } = await import('mediabunny');
  const input = new Input({ source: new BlobSource(blob), formats: [MP4, QTFF, WEBM, WAVE, OGG, FLAC, MP3, ADTS] });
  try {
    const track = kind === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
    if (!track) throw new Error('Missing media track');
    const ms = Math.round(await input.computeDuration() * 1000);
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Invalid duration');
    return ms;
  } finally {
    input.dispose();
  }
}

export async function validateVideoMedia(request: VideoRequest, rules: VideoRules, t: TFunction) {
  let remaining = 35 * 1024 * 1024;
  let combined = 0;
  for (const kind of ['video', 'audio'] as const) {
    const min = rules[`${kind}_min_ms`];
    const max = rules[`${kind}_max_ms`];
    const limit = rules[`${kind}_total_ms`];
    const checkOutput = kind === 'video' && rules.video_total_lte_output;
    const checkTime = min || max || limit || checkOutput || rules.media_total_ms;
    const bytes = kind === 'audio' ? rules.audio_max_bytes : undefined;
    if (!checkTime && !bytes) continue;
    const label = t(kind === 'audio' ? 'node.videoGen.audioLabel' : 'node.videoGen.videoLabel');
    let total = 0;
    for (const [i, path] of request[`${kind}s`].entries()) {
      const url = kind === 'audio' ? resolveAudioDisplayUrl(path) : resolveVideoDisplayUrl(path);
      let ms: number;
      const sizeMessage = bytes && bytes < remaining
        ? t('node.videoGen.audioBytes', { bytes: bytes.toLocaleString() }) : t('node.videoGen.fileLimit');
      try {
        const blob = await readReference(url, Math.min(bytes ?? remaining, remaining), sizeMessage);
        remaining -= blob.size;
        if (!checkTime) continue;
        ms = await durationMs(blob, kind);
      } catch (error) {
        if (error instanceof ReferenceSizeError) throw error;
        throw Object.assign(new Error(t('node.videoGen.mediaInvalid', { label, index: i + 1 })), { cause: error });
      }
      if (min && ms < min) throw new Error(t('node.videoGen.clipMin', { label, seconds: min / 1000 }));
      if (max && ms > max) throw new Error(t('node.videoGen.clipMax', { label, seconds: max / 1000 }));
      total += ms;
    }
    if (limit && total > limit) throw new Error(t('node.videoGen.totalMax', { label, seconds: limit / 1000 }));
    if (checkOutput && total > request.params.seconds * 1000) throw new Error(t('node.videoGen.outputLimit'));
    combined += total;
  }
  if (rules.media_total_ms && combined > rules.media_total_ms) {
    throw new Error(t('node.videoGen.combinedMax', { seconds: rules.media_total_ms / 1000 }));
  }
}
