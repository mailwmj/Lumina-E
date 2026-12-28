import { useState } from 'react';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { useTranslation } from 'react-i18next';
import { Blocks, EyeOff, Pencil, Trash2 } from '@/components/ui/icons';
import { UiIconButton } from '@/components/ui';
import type { ProjectSummary } from '@/stores/projectStore';
import { recordProjectOpenClick } from '@/features/app/projectOpenPaneClickGuard';

interface ProjectCardProps {
  project: ProjectSummary;
  disabled: boolean;
  onOpen: (mode: 'normal' | 'safe') => void;
  onRename: () => void;
  onDelete: () => void;
}

export function ProjectCard({ project, disabled, onOpen, onRename, onDelete }: ProjectCardProps) {
  const { t, i18n } = useTranslation();
  const [failedThumbnail, setFailedThumbnail] = useState<string | null>(null);
  const thumbnail = project.thumbnailUrl && failedThumbnail !== project.thumbnailUrl
    ? resolveImageDisplayUrl(project.thumbnailUrl) : null;
  const date = new Date(project.updatedAt);

  return (
    <article className="group relative min-w-0 rounded-[var(--ui-radius-panel)] border border-[var(--ui-border-soft)] bg-surface-dark transition-colors hover:border-[var(--ui-border-strong)] focus-within:border-[var(--ui-focus)]">
      <button
        type="button"
        disabled={disabled}
        aria-label={t('project.openNamed', { name: project.name })}
        onClick={(event) => {
          recordProjectOpenClick(event);
          onOpen('normal');
        }}
        className="flex w-full flex-col overflow-hidden rounded-[inherit] text-left disabled:cursor-wait disabled:opacity-50"
      >
        <span className="project-cover relative flex aspect-video w-full items-center justify-center overflow-hidden bg-[var(--ui-surface-field)] text-text-muted">
          {thumbnail ? <img src={thumbnail} alt={project.name} loading="lazy"
            className="absolute inset-0 h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-ui-out motion-safe:group-hover:scale-[1.02]"
            onError={() => setFailedThumbnail(project.thumbnailUrl ?? null)} />
            : (
              <span className="project-preview-placeholder absolute inset-0 grid place-items-center">
                <Blocks className="h-8 w-8" />
              </span>
            )}
        </span>
        <span className="project-label flex w-full min-w-0 flex-col gap-1 px-4 py-3">
          <span className="truncate text-sm font-semibold leading-normal text-text-dark" title={project.name}>{project.name}</span>
          <span className="flex w-full items-center justify-between gap-2 text-xs tabular-nums text-text-muted">
            <span className="truncate">{t('project.nodeCount', { count: project.nodeCount })}</span>
            <time className="shrink-0" dateTime={date.toISOString()} title={date.toLocaleString(i18n.language)}>
              <span className="sr-only">{t('project.updatedAt')} </span>
              {date.toLocaleDateString(i18n.language)}
            </time>
          </span>
        </span>
      </button>
      <div className="project-actions pointer-events-none absolute right-2 top-2 flex items-center gap-1 rounded-lg bg-surface-dark p-1 opacity-0 shadow-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
        <UiIconButton label={t('project.safeOpen')} disabled={disabled} onClick={() => onOpen('safe')} className="h-8 w-8 border-0">
          <EyeOff className="h-3.5 w-3.5" />
        </UiIconButton>
        <UiIconButton label={t('project.rename')} disabled={disabled} onClick={onRename} className="h-8 w-8 border-0">
          <Pencil className="h-3.5 w-3.5" />
        </UiIconButton>
        <UiIconButton label={t('project.delete')} disabled={disabled} onClick={onDelete} className="h-8 w-8 border-0 enabled:hover:bg-danger/10 enabled:hover:text-danger">
          <Trash2 className="h-3.5 w-3.5" />
        </UiIconButton>
      </div>
    </article>
  );
}
