import { Image, Sparkles, Type } from './icons';

/** Inputs, a generation node and its result, using the current canvas palette. */
export function NodeFlowIllustration() {
  return (
    <svg viewBox="0 0 240 112" width="240" height="112" fill="none" aria-hidden="true" className="max-w-full">
      <g stroke="var(--ui-border-strong)" strokeWidth="2">
        <path d="M48 28C76 28 64 48 92 48M48 84C76 84 64 64 92 64M148 56H184" />
      </g>
      <g fill="var(--ui-surface-panel)" stroke="var(--ui-border-strong)">
        <rect x="8" y="8" width="40" height="40" rx="8" />
        <rect x="8" y="64" width="40" height="40" rx="8" />
        <rect x="92" y="28" width="56" height="56" rx="10" />
        <rect x="184" y="24" width="48" height="64" rx="8" />
      </g>
      <Image x="18" y="18" size={20} className="text-text-muted" />
      <Type x="18" y="74" size={20} className="text-text-muted" />
      <rect x="96" y="32" width="48" height="48" rx="8" className="fill-accent/15" />
      <Sparkles x="108" y="44" size={24} className="text-accent-ink" />
      <rect x="190" y="30" width="36" height="52" rx="4" fill="var(--ui-hover)" />
      <circle cx="214" cy="42" r="5" className="fill-accent" />
      <path d="M190 68L202 52L218 74L226 64V78Q226 82 222 82H194Q190 82 190 78Z" className="fill-text-muted/50" />
      <g fill="var(--text-muted)">
        <circle cx="48" cy="28" r="3" />
        <circle cx="48" cy="84" r="3" />
        <circle cx="92" cy="48" r="3" />
        <circle cx="92" cy="64" r="3" />
        <circle cx="148" cy="56" r="3" />
        <circle cx="184" cy="56" r="3" />
      </g>
    </svg>
  );
}
