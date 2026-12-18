import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton } from '@/components/ui';
import { resolveImageFileName } from '@/features/canvas/application/imageMetadata';
import { useProjectStore } from '@/stores/projectStore';
import { projectImageSources, setPausedPreviews } from './application/projectPreviews';

export function ProjectRecovery() {
  const { t } = useTranslation();
  const project = useProjectStore(state => state.currentProject);
  const enterCanvas = useProjectStore(state => state.enterRecoveredProject);
  const sources = useMemo(() => project ? projectImageSources(project.nodes) : [], [project]);
  const [paused, setPaused] = useState(() => new Set(sources));
  if (!project) return null;

  return (
    <form
      className="mx-auto flex h-full max-w-2xl flex-col gap-4 px-8 py-10"
      onSubmit={event => {
        event.preventDefault();
        enterCanvas(project.id, setPausedPreviews(project.nodes, paused));
      }}
    >
      <h1 className="text-xl font-semibold text-text-dark">{t('project.safeOpen')}</h1>
      <p className="text-sm leading-6 text-text-muted">{t('project.safeOpenHint')}</p>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-text-dark">{t('project.pausedCount', { count: paused.size })}</span>
        <UiButton type="button" size="sm" onClick={() => setPaused(new Set(paused.size === sources.length ? [] : sources))}>
          {paused.size === sources.length ? t('project.resumeAll') : t('project.pauseAll')}
        </UiButton>
      </div>
      <div className="ui-scrollbar min-h-0 overflow-y-auto rounded-lg border border-[var(--ui-border-soft)]">
        {sources.map((source, index) => (
          <label key={index} className="flex cursor-pointer items-center gap-3 px-4 py-3 text-sm hover:bg-[var(--ui-hover)]">
            <input
              type="checkbox"
              checked={paused.has(source)}
              onChange={event => {
                const next = new Set(paused);
                if (event.target.checked) next.add(source);
                else next.delete(source);
                setPaused(next);
              }}
            />
            <span className="truncate">{resolveImageFileName(source, t('project.inlineImage', { index: index + 1 }))}</span>
          </label>
        ))}
      </div>
      <UiButton type="submit" variant="primary" className="self-end">{t('project.enterCanvas')}</UiButton>
    </form>
  );
}
