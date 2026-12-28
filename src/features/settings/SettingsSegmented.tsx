import type { ReactNode } from 'react';

interface SettingsSegmentedProps<TValue extends string> {
  value: TValue;
  options: Array<{ value: TValue; label: string; icon?: ReactNode }>;
  onChange: (value: TValue) => void;
  ariaLabel: string;
}

export function SettingsSegmented<TValue extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: SettingsSegmentedProps<TValue>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="ui-segmented grid h-10 w-[212px] auto-cols-fr grid-flow-col rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] p-[3px]"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={`flex items-center justify-center gap-2 rounded-md text-sm transition-colors ${
            value === option.value
              ? 'bg-[var(--ui-surface-panel)] font-medium text-text-dark shadow-sm'
              : 'text-text-muted hover:text-text-dark'
          }`}
        >
          {option.icon}
          {option.label}
        </button>
      ))}
    </div>
  );
}
