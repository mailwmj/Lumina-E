import { useTranslation } from 'react-i18next';
import type { PublicVideoOptions } from '@/commands/managed';

export function VideoRuleSummary({ options }: { options: PublicVideoOptions }) {
  const { t } = useTranslation();
  const r = options.rules;
  const lines = [
    t('node.videoGen.mediaLimits', { ...options }),
    t('node.videoGen.promptLimit', { max: r?.prompt_max ?? 16_000 }),
  ];
  if (options.min_images) lines.push(t('node.videoGen.minimumImages', { count: options.min_images }));
  if (r?.short_seconds_max_images !== undefined) {
    lines.push(t('node.videoGen.shortLimit', { seconds: Math.min(...options.durations), count: r.short_seconds_max_images }));
  }
  for (const kind of ['video', 'audio'] as const) {
    const label = t(kind === 'audio' ? 'node.videoGen.audioLabel' : 'node.videoGen.videoLabel');
    const min = r?.[`${kind}_min_ms`];
    const max = r?.[`${kind}_max_ms`];
    const total = r?.[`${kind}_total_ms`];
    if (min) lines.push(t('node.videoGen.clipMin', { label, seconds: min / 1000 }));
    if (max) lines.push(t('node.videoGen.clipMax', { label, seconds: max / 1000 }));
    if (total) lines.push(t('node.videoGen.totalMax', { label, seconds: total / 1000 }));
  }
  if (r?.media_total_ms) lines.push(t('node.videoGen.combinedMax', { seconds: r.media_total_ms / 1000 }));
  if (r?.audio_max_bytes) lines.push(t('node.videoGen.audioBytes', { bytes: r.audio_max_bytes.toLocaleString() }));
  if (r?.video_total_lte_output) lines.push(t('node.videoGen.outputLimit'));
  if (r?.reference_cost_warning) lines.push(t('node.videoGen.referenceWarning'));
  return <span className="block text-left">{lines.map(line => <span key={line} className="block">{line}</span>)}</span>;
}
