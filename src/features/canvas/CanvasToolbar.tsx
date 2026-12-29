import { memo, type ButtonHTMLAttributes, type MouseEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Hand,
  MousePointer2,
  Plus,
  Minus,
  Maximize2,
  Grid3X3,
} from '@/components/ui/icons';
import { useReactFlow, useViewportStore } from '@xyflow/react';

import { fitViewPadding } from './application/fitViewPadding';
import { UiTooltip } from '@/components/ui';
import { useSettingsStore } from '@/stores/settingsStore';

interface CanvasToolbarProps {
  isLocked?: boolean;
  interactionMode: CanvasInteractionMode;
  onInteractionModeChange: (mode: CanvasInteractionMode) => void;
  trailingActions?: ReactNode;
  onAddNode?: MouseEventHandler<HTMLButtonElement>;
  addMenuOpen?: boolean;
}

export type CanvasInteractionMode = 'select' | 'pan';

interface CanvasToolbarButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  active?: boolean;
  danger?: boolean;
  children: ReactNode;
}

export function CanvasToolbarButton({
  label,
  active = false,
  danger = false,
  className = '',
  children,
  type = 'button',
  ...props
}: CanvasToolbarButtonProps) {
  return (
    <UiTooltip content={label}>
      <button
        type={type}
        aria-label={label}
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
          active
            ? 'bg-accent/15 text-accent-ink enabled:hover:bg-accent/25'
            : danger
              ? 'text-text-muted enabled:hover:bg-danger/10 enabled:hover:text-danger'
              : 'text-text-muted enabled:hover:bg-[var(--ui-hover)] enabled:hover:text-text-dark'
        } ${className}`}
        {...props}
      >
        {children}
      </button>
    </UiTooltip>
  );
}

function ZoomLevel() {
  const percent = useViewportStore((state) => Math.round(state.transform[2] * 100));
  return <span className="w-10 shrink-0 text-center text-xs font-medium tabular-nums">{percent}%</span>;
}

export const CanvasToolbar = memo(({
  isLocked = false,
  interactionMode,
  onInteractionModeChange,
  trailingActions,
  onAddNode,
  addMenuOpen,
}: CanvasToolbarProps) => {
  const { t } = useTranslation();
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const snapToGridEnabled = useSettingsStore((state) => state.snapToGridEnabled);
  const setSnapToGridEnabled = useSettingsStore((state) => state.setSnapToGridEnabled);

  return (
    <div
      style={{ transform: 'translateX(min(50vw - 50%, 100vw - var(--canvas-toolbar-clearance, 0px) - 100% - 8px))' }}
      className="canvas-toolbar absolute bottom-4 left-0 z-10 flex h-11 w-max max-w-[calc(100%-16px)] items-center gap-1 rounded-[var(--ui-radius-panel)] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-1 shadow-[var(--ui-shadow-toolbar)]"
    >
      {onAddNode && (
        <>
          <CanvasToolbarButton label={t('canvas.addNode')} aria-haspopup="menu" aria-expanded={addMenuOpen} onClick={onAddNode}>
            <Plus className="h-4 w-4" />
          </CanvasToolbarButton>
          <div className="h-5 w-px shrink-0 bg-[var(--ui-border-soft)]" />
        </>
      )}
      <div className="flex items-center gap-1">
        <CanvasToolbarButton
          label={t('canvas.toolbar.panMode')}
          onClick={() => onInteractionModeChange('pan')}
          active={interactionMode === 'pan'}
          aria-pressed={interactionMode === 'pan'}
        >
          <Hand className="h-4 w-4" />
        </CanvasToolbarButton>
        <CanvasToolbarButton
          label={t('canvas.toolbar.selectMode')}
          onClick={() => onInteractionModeChange('select')}
          active={interactionMode === 'select'}
          aria-pressed={interactionMode === 'select'}
        >
          <MousePointer2 className="h-4 w-4" />
        </CanvasToolbarButton>
      </div>

      <div className="h-5 w-px shrink-0 bg-[var(--ui-border-soft)]" />

      <div className="flex items-center">
        <CanvasToolbarButton
          label={t('canvas.toolbar.zoomOut')}
          onClick={() => zoomOut()}
          disabled={isLocked}
        >
          <Minus className="h-4 w-4" />
        </CanvasToolbarButton>
        <ZoomLevel />
        <CanvasToolbarButton
          label={t('canvas.toolbar.zoomIn')}
          onClick={() => zoomIn()}
          disabled={isLocked}
        >
          <Plus className="h-4 w-4" />
        </CanvasToolbarButton>
      </div>

      <CanvasToolbarButton
        label={t('canvas.toolbar.fitView')}
        onClick={() => fitView({ padding: fitViewPadding(0.2) })}
      >
        <Maximize2 className="h-4 w-4" />
      </CanvasToolbarButton>

      <CanvasToolbarButton
        label={t('canvas.toolbar.toggleGrid')}
        onClick={() => setSnapToGridEnabled(!snapToGridEnabled)}
        active={snapToGridEnabled}
        aria-pressed={snapToGridEnabled}
      >
        <Grid3X3 className="h-4 w-4" />
      </CanvasToolbarButton>

      {trailingActions ? (
        <>
          <div className="h-5 w-px shrink-0 bg-[var(--ui-border-soft)]" />
          {trailingActions}
        </>
      ) : null}
    </div>
  );
});

CanvasToolbar.displayName = 'CanvasToolbar';
