import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AiEraserIcon, BlocksIcon, BubbleChatAddIcon, CenterFocusIcon, CubeIcon, InformationCircleIcon,
} from '@hugeicons/core-free-icons';
import { UiChipButton, UiIcon, UiPanel, UiTooltip } from '@/components/ui';
import { Check, ChevronDown } from '@/components/ui/icons';
import { NODE_CONTROL_CHIP_CLASS, NODE_CONTROL_MODEL_CHIP_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import type { ViewSlotKey } from '../types';

export const OPTION_ACTIVE_CLASS = 'bg-accent/15 text-text-dark ring-1 ring-inset ring-accent/50';
export const OPTION_IDLE_CLASS = 'text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark';
export const SEGMENTED_GROUP_CLASS = 'flex gap-0.5 rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] p-0.5';

export const CubeGlyph = ({ className = 'h-3.5 w-3.5' }: { className?: string }) => <UiIcon icon={CubeIcon} className={className} />;
export const SplitGlyph = ({ className = 'h-3.5 w-3.5' }: { className?: string }) => <UiIcon icon={BlocksIcon} className={className} />;
export const LocateGlyph = ({ className = 'h-3 w-3' }: { className?: string }) => <UiIcon icon={CenterFocusIcon} className={className} />;
export const MattingGlyph = ({ className = 'h-3 w-3' }: { className?: string }) => <UiIcon icon={AiEraserIcon} className={className} />;
export const ChatAddGlyph = ({ className = 'h-3.5 w-3.5' }: { className?: string }) => <UiIcon icon={BubbleChatAddIcon} className={className} />;

export function HandleDot({ side }: { side: 'left' | 'right' }) {
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-[var(--canvas-handle-border)] bg-[var(--edge)] shadow-[var(--canvas-handle-shadow)] ${side === 'left' ? '-left-[7px]' : '-right-[7px]'}`}
    />
  );
}

export function InfoHint({ content }: { content: string }) {
  return (
    <UiTooltip content={content} delay={160}>
      <button
        type="button"
        aria-label={content}
        onClick={(e) => e.stopPropagation()}
        className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-text-muted/80 transition-colors hover:text-text-dark"
      >
        <UiIcon icon={InformationCircleIcon} className="h-3 w-3" />
      </button>
    </UiTooltip>
  );
}

export function UiSwitch({ checked, onCheckedChange, ariaLabel, disabled = false }: {
  checked: boolean; onCheckedChange: (checked: boolean) => void; ariaLabel: string; disabled?: boolean;
}) {
  return (
    <button
      type="button" role="switch" aria-checked={checked} aria-label={ariaLabel} disabled={disabled}
      onClick={(e) => { e.stopPropagation(); if (!disabled) onCheckedChange(!checked); }}
      className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? 'border-accent/70 bg-accent/25'
          : 'border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] hover:border-text-muted/60'
      }`}
    >
      <span
        className={`pointer-events-none block h-3 w-3 rounded-full transition-transform duration-150 ${
          checked
            ? 'translate-x-[15px] bg-accent ring-1 ring-black/20'
            : 'translate-x-[2px] bg-text-muted/80'
        }`}
      />
    </button>
  );
}

export function UiSlider({ value, min, max, step, onChange, ariaLabel, disabled = false }: {
  value: number; min: number; max: number; step: number; onChange: (v: number) => void; ariaLabel: string; disabled?: boolean;
}) {
  const pct = `${((max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0) * 100).toFixed(2)}%`;
  return (
    <div className={`relative flex h-5 flex-1 items-center ${disabled ? 'opacity-50' : ''}`} onClick={(e) => e.stopPropagation()}>
      <div className="relative h-1 w-full rounded-full bg-[var(--ui-border-strong)]">
        <div className="absolute left-0 top-0 h-full rounded-full bg-accent" style={{ width: pct }} />
      </div>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-[1.5px] border-accent bg-[var(--surface)] shadow-sm"
        style={{ left: pct }}
      />
      <input
        type="range" aria-label={ariaLabel} min={min} max={max} step={step} value={value} disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
    </div>
  );
}

export function CompactChipDropdown({ value, options, onChange, ariaLabel, mono = false, width = 176 }: {
  value: string; options: readonly string[]; onChange: (v: string) => void; ariaLabel: string; mono?: boolean; width?: number;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (!triggerRef.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [open]);

  return (
    <>
      <UiChipButton
        ref={triggerRef} type="button" active={open} aria-label={ariaLabel} aria-expanded={open}
        className={`${NODE_CONTROL_CHIP_CLASS} ${NODE_CONTROL_MODEL_CHIP_CLASS}`}
        onClick={(e) => {
          e.stopPropagation();
          if (open) return setOpen(false);
          const rect = triggerRef.current?.getBoundingClientRect();
          if (rect) setAnchor({ left: rect.left, top: rect.top - 8 });
          setOpen(true);
        }}
      >
        <span className={`truncate text-[10px] font-medium leading-none ${mono ? 'font-mono' : ''}`}>{value}</span>
        <ChevronDown className="h-2.5 w-2.5 shrink-0 text-text-muted" />
      </UiChipButton>
      {open && anchor && createPortal(
        <div ref={panelRef} className="fixed z-[90]" style={{ left: anchor.left, top: anchor.top, width, transform: 'translateY(-100%)' }}>
          <UiPanel className="space-y-0.5 p-1">
            {options.map((opt) => {
              const active = opt === value;
              return (
                <button
                  key={opt} type="button"
                  className={`flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors ${active ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
                  onClick={(e) => { e.stopPropagation(); onChange(opt); setOpen(false); }}
                >
                  <span className={`truncate ${mono ? 'font-mono' : ''}`}>{opt}</span>
                  {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                </button>
              );
            })}
          </UiPanel>
        </div>,
        document.body,
      )}
    </>
  );
}

const VIEW_GLYPH_PATHS: Record<ViewSlotKey, string[]> = {
  front: ['M12 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M5.5 19.5c.8-3.2 3.3-5 6.5-5s5.7 1.8 6.5 5', 'M10.7 8.3h.1M13.3 8.3h.1'],
  back: ['M12 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M5.5 19.5c.8-3.2 3.3-5 6.5-5s5.7 1.8 6.5 5', 'M10 15.8h4'],
  left: ['M13 5a3.5 3.5 0 0 1 0 7h-2.5l-1-1.6 1-1.4A3.5 3.5 0 0 1 13 5Z', 'M8.5 19.5c.5-3.2 2.4-5 5-5 1.8 0 3.2.8 4 2.5'],
  right: ['M11 5a3.5 3.5 0 0 0 0 7h2.5l1-1.6-1-1.4A3.5 3.5 0 0 0 11 5Z', 'M15.5 19.5c-.5-3.2-2.4-5-5-5-1.8 0-3.2.8-4 2.5'],
  left_front: ['M11.5 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M10 8.3h.1', 'M6.5 19.5c.7-3.2 2.8-5 5.5-5 2.4 0 4.4 1.3 5.3 3.8'],
  right_front: ['M12.5 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M14 8.3h.1', 'M17.5 19.5c-.7-3.2-2.8-5-5.5-5-2.4 0-4.4 1.3-5.3 3.8'],
  top: ['M12 7.5c2.2 0 4 2 4 4.5s-1.8 4.5-4 4.5-4-2-4-4.5 1.8-4.5 4-4.5Z', 'M5.5 13.5c0-2 1.2-3.5 2.6-3.8M18.5 13.5c0-2-1.2-3.5-2.6-3.8', 'M12 5v2'],
  bottom: ['M12 7.8c2.2 0 4 1.7 4 3.7s-1.8 3.7-4 3.7-4-1.7-4-3.7 1.8-3.7 4-3.7Z', 'M6.5 15c1.5 1.5 3.3 2.3 5.5 2.3s4-.8 5.5-2.3', 'M12 17.5v2'],
};

export function ViewAngleIcon({ view, className = 'h-[18px] w-[18px]' }: { view: ViewSlotKey; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      {VIEW_GLYPH_PATHS[view].map((d) => <path key={d} d={d} />)}
    </svg>
  );
}
