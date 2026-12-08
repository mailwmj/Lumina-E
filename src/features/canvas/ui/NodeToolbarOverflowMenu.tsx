import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { UiChipButton, UiTooltip } from '@/components/ui';
import { MoreHorizontal } from '@/components/ui/icons';
import { usePopoverDismiss } from '@/components/ui/usePopoverDismiss';
import type { NodeToolbarActionId } from './nodeToolbarConfig';

export interface NodeToolbarAction {
  id: NodeToolbarActionId;
  icon: ReactNode;
  label: string;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  /** Tone classes for the inline chip (feedback, error, danger). */
  chipClassName?: string;
  danger?: boolean;
  /** Copy actions keep the menu open so their "copied" feedback stays visible. */
  keepMenuOpen?: boolean;
  alert?: string | null;
}

const MENU_ITEM_CLASS =
  'flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-xs text-text-dark transition-colors hover:bg-[var(--ui-hover)] focus-visible:bg-[var(--ui-hover)] focus-visible:outline-none disabled:cursor-not-allowed disabled:text-text-muted/50 disabled:hover:bg-transparent';

/**
 * Trigger plus dropdown. The menu is absolutely positioned against the node
 * toolbar wrapper, outside the scrolling chip row, so the row cannot clip it.
 */
export function NodeToolbarOverflowMenu({
  sections,
  triggerClassName,
}: {
  sections: NodeToolbarAction[][];
  triggerClassName: string;
}) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const close = useCallback(() => setIsOpen(false), []);
  usePopoverDismiss({ isOpen, onDismiss: close, triggerRef, panelRef: menuRef });

  useEffect(() => {
    if (isOpen) menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [isOpen]);

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = current === -1
      ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };

  const label = t('nodeToolbar.more');
  return <>
    <UiTooltip content={label}>
      <UiChipButton
        ref={triggerRef}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        active={isOpen}
        className={triggerClassName}
        onClick={(event) => { event.stopPropagation(); setIsOpen((open) => !open); }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          setIsOpen(true);
        }}
      >
        <MoreHorizontal className="h-4 w-4" />
      </UiChipButton>
    </UiTooltip>
    {isOpen && (
      <div
        ref={menuRef}
        role="menu"
        aria-label={label}
        onKeyDown={moveFocus}
        className="nodrag nowheel absolute right-0 top-full z-[60] mt-2 min-w-44 rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] p-1 shadow-[var(--ui-shadow-panel)]"
      >
        {sections.map((section, index) => (
          <Fragment key={section[0].id}>
            {index > 0 && <div role="separator" className="mx-2 my-1 h-px bg-[var(--ui-border-soft)]" />}
            {section.map((action) => (
              <Fragment key={action.id}>
                <button
                  type="button"
                  role="menuitem"
                  disabled={action.disabled}
                  className={`${MENU_ITEM_CLASS} ${action.danger ? 'hover:!bg-amber-500/15 hover:text-amber-200' : ''}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    action.onSelect(event);
                    if (action.keepMenuOpen) return;
                    close();
                    // Activating an item returns focus to the trigger, as Escape does.
                    triggerRef.current?.focus();
                  }}
                >
                  {action.icon}
                  <span className="truncate">{action.label}</span>
                </button>
                {action.alert && <p role="alert" className="max-w-xs px-2.5 pb-1 text-xs text-red-500">{action.alert}</p>}
              </Fragment>
            ))}
          </Fragment>
        ))}
      </div>
    )}
  </>;
}
