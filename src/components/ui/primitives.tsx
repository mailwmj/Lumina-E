import {
  Children,
  forwardRef,
  isValidElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { Cancel01Icon, CheckmarkCircle02Icon, ChevronDownIcon } from '@hugeicons/core-free-icons';
import { cn } from '@/components/beui/lib/utils';
import {
  UI_CONTENT_OVERLAY_INSET_CLASS,
  UI_DIALOG_TRANSITION_MS,
  UI_POPOVER_TRANSITION_MS,
} from './motion';
import { useDialogTransition } from './useDialogTransition';
import { useModalFocus } from './useModalFocus';
import { usePopoverDismiss } from './usePopoverDismiss';
import { UiIcon } from './Icon';
import { UiTooltip } from './Tooltip';
import {
  resolveSelectMenuHorizontalGeometry,
  resolveSelectMenuVerticalGeometry,
} from './selectMenuGeometry';

type ButtonVariant = 'primary' | 'muted' | 'ghost' | 'danger';

type ButtonSize = 'sm' | 'md';

interface UiButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

interface UiIconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  label: string;
  tooltip?: string;
}

interface UiChipButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
}

interface UiCheckboxProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

export interface UiSwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  ariaLabel: string;
}

export interface UiSliderProps {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}

interface UiSelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  menuMinWidth?: number;
  compact?: boolean;
}

interface UiSelectOption {
  value: string;
  label: ReactNode;
  disabled: boolean;
  disabledReason?: ReactNode;
}

interface UiModalProps {
  isOpen: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  widthClassName?: string;
  containerClassName?: string;
  closeLabel?: string;
  closeOnBackdrop?: boolean;
}

export function UiButton({
  className = '',
  variant = 'muted',
  size = 'md',
  ...props
}: UiButtonProps) {
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center ui-button font-medium transition-colors disabled:cursor-not-allowed',
        { primary: 'ui-primary', muted: 'ui-secondary', danger: 'ui-danger', ghost: 'ui-ghost' }[variant],
        size === 'sm' && 'ui-small',
        className,
      )}
      {...props}
    />
  );
}

export function UiIconButton({
  className = '',
  active = false,
  label,
  tooltip = label,
  type = 'button',
  ...props
}: UiIconButtonProps) {
  return (
    <UiTooltip content={tooltip}>
      <button
        type={type}
        aria-label={label}
        className={cn(
          'inline-flex ui-icon-button items-center justify-center border ui-field transition-colors disabled:cursor-not-allowed disabled:opacity-50',
          active ? 'border-accent/45 bg-accent/18 text-accent-ink' : 'text-text-muted enabled:hover:bg-[var(--ui-hover)] enabled:hover:text-text-dark',
          className,
        )}
        {...props}
      />
    </UiTooltip>
  );
}

export const UiChipButton = forwardRef<HTMLButtonElement, UiChipButtonProps>(
  ({ className = '', active = false, ...props }, ref) => (
    <button
      ref={ref}
      className={`inline-flex ui-chip items-center gap-2 border ui-field transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${active ? 'border-accent/45 bg-accent/15 text-text-dark' : 'text-text-dark hover:bg-[var(--ui-hover)]'} ${className}`}
      {...props}
    />
  )
);

UiChipButton.displayName = 'UiChipButton';

export const UiPanel = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className = '', ...props }, ref) => (
    <div ref={ref} className={`border ui-panel ${className}`} {...props} />
  )
);
UiPanel.displayName = 'UiPanel';

export function UiTextArea({ className = '', ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={`w-full resize-none border ui-field ui-input text-text-dark outline-none transition-colors placeholder:text-text-muted ${className}`}
      {...props}
    />
  );
}

export const UiTextAreaField = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className = '', ...props }, ref) => (
    <textarea
      ref={ref}
      className={`w-full resize-none border ui-field ui-input text-text-dark outline-none transition-colors placeholder:text-text-muted ${className}`}
      {...props}
    />
  )
);

UiTextAreaField.displayName = 'UiTextAreaField';

export const UiInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({ className = '', ...props }, ref) => (
    <input
      ref={ref}
      className={cn('w-full border ui-field ui-input text-text-dark outline-none transition-colors placeholder:text-text-muted', className)}
      {...props}
    />
  )
);

UiInput.displayName = 'UiInput';

export const UiCheckbox = forwardRef<HTMLButtonElement, UiCheckboxProps>(
  ({ className = '', checked, onCheckedChange, onClick, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={checked}
      className={`ui-checkbox inline-flex items-center justify-center border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? 'border-accent bg-accent text-accent-foreground'
          : 'border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] text-transparent hover:border-accent/45'
      } ${className}`}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          onCheckedChange?.(!checked);
        }
      }}
      {...props}
    >
      <UiIcon icon={CheckmarkCircle02Icon} className="h-3.5 w-3.5" />
    </button>
  )
);

UiCheckbox.displayName = 'UiCheckbox';

export const UiSwitch = forwardRef<HTMLButtonElement, UiSwitchProps>(
  ({ className = '', checked, onCheckedChange, ariaLabel, disabled = false, onClick, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) {
          onCheckedChange(!checked);
        }
      }}
      className={`nodrag nowheel relative inline-flex ui-switch shrink-0 items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? 'border-accent bg-accent'
          : 'border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] hover:border-text-muted/60'
      } ${className}`}
      {...props}
    >
      <span
        className={`pointer-events-none block ui-thumb rounded-full transition-transform ${
          checked
            ? 'translate-x-[var(--ui-thumb-on)] bg-[var(--ui-glyph)]'
            : 'translate-x-[var(--ui-thumb-off)] bg-[var(--ui-thumb-color)]'
        }`}
      />
    </button>
  )
);

UiSwitch.displayName = 'UiSwitch';

export function UiSlider({
  value,
  min,
  max,
  step,
  onChange,
  ariaLabel,
  disabled = false,
  className = '',
}: UiSliderProps) {
  const ratio = max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0;
  const pct = `${(ratio * 100).toFixed(2)}%`;
  return (
    <div
      className={`ui-slider nodrag nowheel relative flex h-5 flex-1 items-center ${disabled ? 'opacity-50' : ''} ${className}`}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="relative h-1 w-full rounded-full bg-[var(--ui-border-strong)]">
        <div className="absolute left-0 top-0 h-full rounded-full bg-accent" style={{ width: pct }} />
      </div>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-[1.5px] border-accent bg-[var(--surface)] shadow-sm"
        style={{ left: pct }}
      />
      <input
        type="range"
        aria-label={ariaLabel}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        className="nodrag nowheel absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
    </div>
  );
}

export function UiSelect({ className = '', children, menuMinWidth, compact = false, ...props }: UiSelectProps) {
  const {
    value,
    defaultValue,
    onChange,
    onBlur,
    onFocus,
    disabled,
    name,
    'aria-label': ariaLabel,
    ...selectProps
  } = props;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hiddenSelectRef = useRef<HTMLSelectElement | null>(null);
  const listboxIdRef = useRef(`ui-select-${Math.random().toString(36).slice(2, 10)}`);
  const [isOpen, setIsOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  }>({
    left: 0,
    top: 0,
    width: 0,
    maxHeight: 0,
  });
  const { shouldRender: shouldRenderMenu, isVisible: isMenuVisible } = useDialogTransition(
    isOpen,
    UI_POPOVER_TRANSITION_MS
  );
  const parsedOptions = useMemo<UiSelectOption[]>(() => {
    return Children.toArray(children).flatMap((child) => {
      if (!isValidElement(child) || child.type !== 'option') {
        return [];
      }

      const optionValue = child.props.value ?? child.props.children;
      return [
        {
          value: String(optionValue ?? ''),
          label: child.props.children,
          disabled: Boolean(child.props.disabled),
          disabledReason: child.props['data-disabled-reason'],
        },
      ];
    });
  }, [children]);
  const initialValue = useMemo(() => {
    if (value != null) {
      return String(value);
    }

    if (defaultValue != null) {
      return String(defaultValue);
    }

    return parsedOptions.find((option) => !option.disabled)?.value ?? '';
  }, [defaultValue, parsedOptions, value]);
  const [uncontrolledValue, setUncontrolledValue] = useState(initialValue);
  const isControlled = value != null;
  const selectedValue = isControlled ? String(value) : uncontrolledValue;
  const selectedOption =
    parsedOptions.find((option) => option.value === selectedValue) ??
    parsedOptions.find((option) => !option.disabled) ??
    null;

  useEffect(() => {
    if (!isControlled) {
      setUncontrolledValue(initialValue);
    }
  }, [initialValue, isControlled]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const updatePosition = () => {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) {
        return;
      }

      const rect = trigger.getBoundingClientRect();
      const horizontalGeometry = resolveSelectMenuHorizontalGeometry(
        rect.left,
        rect.width,
        window.innerWidth,
        menuMinWidth
      );
      // scrollHeight includes padding but excludes the border, even when the list is clipped.
      const verticalGeometry = resolveSelectMenuVerticalGeometry(
        rect.top,
        rect.bottom,
        menu.scrollHeight + menu.offsetHeight - menu.clientHeight,
        window.innerHeight
      );
      setMenuStyle({
        left: horizontalGeometry.left,
        top: verticalGeometry.top,
        width: horizontalGeometry.width,
        maxHeight: verticalGeometry.maxHeight,
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, shouldRenderMenu, menuMinWidth, parsedOptions.length]);

  usePopoverDismiss({
    isOpen,
    onDismiss: () => setIsOpen(false),
    triggerRef,
    panelId: listboxIdRef.current,
  });

  const commitValue = (nextValue: string) => {
    if (!isControlled) {
      setUncontrolledValue(nextValue);
    }

    if (hiddenSelectRef.current) {
      hiddenSelectRef.current.value = nextValue;
    }

    onChange?.({
      target: { value: nextValue, name },
      currentTarget: { value: nextValue, name },
    } as ChangeEvent<HTMLSelectElement>);
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || parsedOptions.length === 0) {
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setIsOpen((current) => !current);
      return;
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const enabledOptions = parsedOptions.filter((option) => !option.disabled);
      if (enabledOptions.length === 0) {
        return;
      }

      const currentIndex = enabledOptions.findIndex((option) => option.value === selectedValue);
      const fallbackIndex = event.key === 'ArrowDown' ? 0 : enabledOptions.length - 1;
      const nextIndex =
        currentIndex === -1
          ? fallbackIndex
          : (currentIndex + (event.key === 'ArrowDown' ? 1 : -1) + enabledOptions.length) %
            enabledOptions.length;
      commitValue(enabledOptions[nextIndex].value);
      setIsOpen(false);
    }
  };

  return (
    <div className="relative">
      <select
        ref={hiddenSelectRef}
        tabIndex={-1}
        aria-hidden="true"
        value={selectedValue}
        name={name}
        disabled={disabled}
        className="pointer-events-none absolute inset-0 opacity-0"
        onChange={() => undefined}
        {...selectProps}
      >
        {children}
      </select>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={listboxIdRef.current}
        disabled={disabled}
        className={cn(
          'group ui-select inline-flex w-full items-center justify-between border text-left text-text-dark transition-colors disabled:cursor-not-allowed',
          className,
        )}
        onClick={() => {
          if (!disabled && parsedOptions.length > 0) {
            setIsOpen((current) => !current);
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        onBlur={(event) => onBlur?.(event as never)}
        onFocus={(event) => onFocus?.(event as never)}
      >
        <span className={`min-w-0 truncate ${compact ? 'pr-0' : 'pr-3'}`}>
          {selectedOption?.label ?? ''}
        </span>
        <span className="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted transition-colors group-hover:text-text-dark group-focus-visible:text-accent-ink">
          <UiIcon
            icon={ChevronDownIcon}
            className={`h-3.5 w-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          />
        </span>
      </button>
      {shouldRenderMenu && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              id={listboxIdRef.current}
              role="listbox"
              aria-label={ariaLabel}
              className={`ui-listbox ui-scrollbar fixed z-[140] overflow-x-hidden overflow-y-auto border transition-[opacity,transform] ease-out ${
                isMenuVisible ? 'opacity-100 translate-y-0' : 'pointer-events-none opacity-0 -translate-y-1'
              }`}
              style={{
                left: menuStyle.left,
                top: menuStyle.top,
                width: menuStyle.width,
                maxHeight: menuStyle.maxHeight,
              }}
            >
              <div>
                {parsedOptions.map((option) => {
                  const isSelected = option.value === selectedValue;
                  const optionButton = (
                    <button
                      key={option.value}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={option.disabled || undefined}
                      tabIndex={option.disabled ? -1 : undefined}
                      className={`ui-option flex w-full items-center justify-between transition-colors ${
                        option.disabled
                          ? 'cursor-not-allowed opacity-40'
                          : isSelected
                            ? 'bg-[var(--ui-option-selected)] text-text-dark'
                            : 'text-text-dark hover:bg-[var(--ui-hover)]'
                      }`}
                      onClick={() => {
                        if (option.disabled) {
                          return;
                        }
                        commitValue(option.value);
                        setIsOpen(false);
                        triggerRef.current?.focus();
                      }}
                    >
                      <span className="truncate">{option.label}</span>
                      {isSelected ? <UiIcon icon={CheckmarkCircle02Icon} className="ml-3 h-3.5 w-3.5 shrink-0" /> : null}
                    </button>
                  );
                  return option.disabled && option.disabledReason ? (
                    <UiTooltip key={option.value} content={option.disabledReason}>
                      {optionButton}
                    </UiTooltip>
                  ) : optionButton;
                })}
              </div>
            </div>,
            document.body
          )
        : null}
    </div>
  );
}

export function UiModal({
  isOpen,
  title,
  onClose,
  children,
  footer,
  widthClassName = 'w-[var(--ui-dialog-width)]',
  containerClassName = '',
  closeLabel = 'Close',
  closeOnBackdrop = true,
}: UiModalProps) {
  const { shouldRender, isVisible } = useDialogTransition(isOpen, UI_DIALOG_TRANSITION_MS);
  const titleId = useId();
  const modalRef = useModalFocus(isOpen, shouldRender, onClose);

  if (!shouldRender) {
    return null;
  }

  return (
    <div className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-50 flex items-center justify-center p-3 ${!isOpen ? 'pointer-events-none' : ''} ${containerClassName}`} {...(!isOpen ? { inert: '' } : {})}>
      <div
        data-testid="ui-modal-backdrop"
        className={`absolute inset-0 ui-backdrop transition-opacity ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        onClick={closeOnBackdrop ? onClose : undefined}
      />
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`border ui-panel ui-dialog relative flex max-h-full max-w-full flex-col outline-none transition-opacity ${isVisible ? 'opacity-100' : 'opacity-0'} ${widthClassName}`}
      >
        <div className="ui-dialog-header flex shrink-0 justify-between gap-3">
          <h2 id={titleId} className="ui-dialog-title min-w-0 break-words text-text-dark">{title}</h2>
          <UiIconButton label={closeLabel} className="h-8 w-8" onClick={onClose}>
            <UiIcon icon={Cancel01Icon} className="h-4 w-4" />
          </UiIconButton>
        </div>

        <div className="ui-dialog-body ui-scrollbar min-h-0 overflow-y-auto">{children}</div>

        {footer && (
          <div className="ui-dialog-footer flex shrink-0 flex-wrap justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
