import { useTranslation } from 'react-i18next';
import { UiTooltip } from '@/components/ui';
import { Minus, Plus } from '@/components/ui/icons';

const GRID_CONTROL_CONTAINER_CLASS = 'flex h-5 items-center gap-0.5 rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-1';
const GRID_CONTROL_LABEL_CLASS = 'text-[9px] text-text-muted';
const GRID_CONTROL_BUTTON_CLASS = 'nodrag flex h-3 w-3 items-center justify-center rounded text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark';
const GRID_CONTROL_ICON_CLASS = 'h-1.5 w-1.5';
const GRID_CONTROL_VALUE_CLASS = 'min-w-[14px] text-center text-[9px] font-semibold text-text-dark';

type GridStepperControlProps = {
  label: string;
  value: number;
  onDecrease: () => void;
  onIncrease: () => void;
};

export function StoryboardGridStepper({
  label,
  value,
  onDecrease,
  onIncrease,
}: GridStepperControlProps) {
  const { t } = useTranslation();
  const decreaseLabel = t('common.decrease', { name: label });
  const increaseLabel = t('common.increase', { name: label });

  return (
    <div className={`frame-stepper ${GRID_CONTROL_CONTAINER_CLASS}`}>
      <span className={GRID_CONTROL_LABEL_CLASS}>{label}</span>
      <UiTooltip content={decreaseLabel}>
        <button
          type="button"
          aria-label={decreaseLabel}
          className={GRID_CONTROL_BUTTON_CLASS}
          onClick={(event) => {
            event.stopPropagation();
            onDecrease();
          }}
        >
          <Minus className={GRID_CONTROL_ICON_CLASS} />
        </button>
      </UiTooltip>
      <span className={GRID_CONTROL_VALUE_CLASS}>{value}</span>
      <UiTooltip content={increaseLabel}>
        <button
          type="button"
          aria-label={increaseLabel}
          className={GRID_CONTROL_BUTTON_CLASS}
          onClick={(event) => {
            event.stopPropagation();
            onIncrease();
          }}
        >
          <Plus className={GRID_CONTROL_ICON_CLASS} />
        </button>
      </UiTooltip>
    </div>
  );
}
