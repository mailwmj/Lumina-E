import { UiTooltip } from '@/components/ui';
import { Info } from '@/components/ui/icons';
import type { View3d } from '@/features/canvas/domain/canvasNodes';

export const MODEL3D_OPTION_ACTIVE_CLASS = 'bg-accent/15 text-text-dark ring-1 ring-inset ring-accent/50';
export const MODEL3D_OPTION_IDLE_CLASS = 'text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark';
export const MODEL3D_SEGMENTED_GROUP_CLASS =
  'flex gap-0.5 rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] p-0.5';

export function Model3DInfoHint({ content }: { content: string }) {
  return (
    <UiTooltip content={content} delay={160}>
      <button
        type="button" aria-label={content} onClick={(e) => e.stopPropagation()}
        className="nodrag nowheel inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-text-muted/80 transition-colors hover:text-text-dark"
      >
        <Info className="h-3 w-3" />
      </button>
    </UiTooltip>
  );
}

const VIEW_GLYPH_PATHS: Record<View3d, readonly string[]> = {
  front: ['M12 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M5.5 19.5c.8-3.2 3.3-5 6.5-5s5.7 1.8 6.5 5', 'M10.7 8.3h.1M13.3 8.3h.1'],
  back: ['M12 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M5.5 19.5c.8-3.2 3.3-5 6.5-5s5.7 1.8 6.5 5', 'M10 15.8h4'],
  left: ['M13 5a3.5 3.5 0 0 1 0 7h-2.5l-1-1.6 1-1.4A3.5 3.5 0 0 1 13 5Z', 'M8.5 19.5c.5-3.2 2.4-5 5-5 1.8 0 3.2.8 4 2.5'],
  right: ['M11 5a3.5 3.5 0 0 0 0 7h2.5l1-1.6-1-1.4A3.5 3.5 0 0 0 11 5Z', 'M15.5 19.5c-.5-3.2-2.4-5-5-5-1.8 0-3.2.8-4 2.5'],
  left_front: ['M11.5 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M10 8.3h.1', 'M6.5 19.5c.7-3.2 2.8-5 5.5-5 2.4 0 4.4 1.3 5.3 3.8'],
  right_front: ['M12.5 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M14 8.3h.1', 'M17.5 19.5c-.7-3.2-2.8-5-5.5-5-2.4 0-4.4 1.3-5.3 3.8'],
  top: ['M12 7.5c2.2 0 4 2 4 4.5s-1.8 4.5-4 4.5-4-2-4-4.5 1.8-4.5 4-4.5Z', 'M5.5 13.5c0-2 1.2-3.5 2.6-3.8M18.5 13.5c0-2-1.2-3.5-2.6-3.8', 'M12 5v2'],
  bottom: ['M12 7.8c2.2 0 4 1.7 4 3.7s-1.8 3.7-4 3.7-4-1.7-4-3.7 1.8-3.7 4-3.7Z', 'M6.5 15c1.5 1.5 3.3 2.3 5.5 2.3s4-.8 5.5-2.3', 'M12 17.5v2'],
};

export function Model3DViewAngleIcon({ view, className = 'h-[18px] w-[18px]' }: { view: View3d; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      {VIEW_GLYPH_PATHS[view].map((d) => <path key={d} d={d} />)}
    </svg>
  );
}
