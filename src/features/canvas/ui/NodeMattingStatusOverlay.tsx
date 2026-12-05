import { memo, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, X } from '@/components/ui/icons';
import {
  MATTING_EXPECTED_DURATION_MS,
  type ImageMattingNodeState,
} from '@/features/canvas/application/imageMattingRun';
import { NodeInlineError } from './NodeInlineError';
import { NodeProgressOverlay } from './NodeProgressOverlay';

interface NodeMattingStatusOverlayProps {
  state: ImageMattingNodeState | null;
  onDismissError: () => void;
}

/** Memory-only busy and failure feedback rendered directly on the source image node. */
export const NodeMattingStatusOverlay = memo(({
  state,
  onDismissError,
}: NodeMattingStatusOverlayProps) => {
  const { t } = useTranslation();
  const isRunning = state?.status === 'running';
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 300);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  if (!state) return null;

  if (state.status === 'running') {
    const startedAt = state.startedAt ?? now;
    const progress = Math.min(Math.max(0, now - startedAt) / MATTING_EXPECTED_DURATION_MS, 0.96);
    return (
      <>
        <NodeProgressOverlay progress={progress} />
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/40 p-3"
        >
          <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] px-2.5 py-1 text-node-sm font-medium text-text-dark shadow-[var(--ui-shadow-toolbar)]">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
            <span className="truncate">{t('nodeToolbar.removeBackgroundRunning')}</span>
          </div>
        </div>
      </>
    );
  }

  if (state.status === 'error' && state.errorMessage) {
    return (
      <div className="nodrag nowheel absolute inset-x-1.5 bottom-1.5 z-10 rounded-md bg-[var(--ui-surface-elevated)] shadow-[var(--ui-shadow-toolbar)]">
        <div className="relative">
          <NodeInlineError message={state.errorMessage} className="pr-6 text-left" />
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={(event) => {
              event.stopPropagation();
              onDismissError();
            }}
            className="nodrag nowheel absolute right-1 top-1 inline-flex h-4 w-4 items-center justify-center rounded text-danger/80 transition-colors hover:bg-danger/15 hover:text-danger"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>
    );
  }

  return null;
});

NodeMattingStatusOverlay.displayName = 'NodeMattingStatusOverlay';
