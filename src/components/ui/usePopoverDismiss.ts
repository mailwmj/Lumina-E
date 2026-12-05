import { useEffect, type RefObject } from 'react';

export interface PopoverDismissOptions {
  isOpen: boolean;
  onDismiss: () => void;
  /** Element that opened the popover; focus returns here when requested. */
  triggerRef: RefObject<HTMLElement | null>;
  panelRef?: RefObject<HTMLElement | null>;
  /** For popovers rendered through a portal by id instead of a ref. */
  panelId?: string;
  restoreFocusOnEscape?: boolean;
  restoreFocusOnOutsideClick?: boolean;
}

/**
 * Shared dismissal for popovers: outside pointerdown and Escape close the panel,
 * optionally returning focus to the trigger. Same behaviour as the select menu.
 */
export function usePopoverDismiss({
  isOpen,
  onDismiss,
  triggerRef,
  panelRef,
  panelId,
  restoreFocusOnEscape = true,
  restoreFocusOnOutsideClick = false,
}: PopoverDismissOptions): void {
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target ?? null)) return;
      const panel = panelRef?.current ?? (panelId ? document.getElementById(panelId) : null);
      if (panel?.contains(target ?? null)) return;
      onDismiss();
      if (restoreFocusOnOutsideClick) triggerRef.current?.focus();
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      onDismiss();
      if (restoreFocusOnEscape) triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen, onDismiss, panelId, panelRef, restoreFocusOnEscape, restoreFocusOnOutsideClick, triggerRef]);
}
