import { useCallback, useEffect, useRef, useState, type CompositionEvent, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import { shouldSuppressKeyboardCommand } from '@/features/canvas/application/compositionInputState';
import { isReferenceTypingInput, resolveImageReferencePickerQuery, resolveReferenceTriggerOffset } from '@/features/canvas/application/imageReferencePicker';
import { insertReferenceToken, removeTextRange, resolveReferenceAwareDeleteRange } from '@/features/canvas/application/referenceTokenEditing';

export interface PickerAnchor {
  left: number;
  top: number;
}

export const PICKER_FALLBACK_ANCHOR: PickerAnchor = { left: 8, top: 8 };

export interface ReferenceItem {
  type: 'image' | 'video' | 'audio';
  index: number;
  label: string;
  previewUrl?: string;
}

function getTextareaCaretOffset(
  textarea: HTMLTextAreaElement,
  caretIndex: number
): PickerAnchor {
  const mirror = document.createElement('div');
  const computed = window.getComputedStyle(textarea);
  const mirrorStyle = mirror.style;

  mirrorStyle.position = 'absolute';
  mirrorStyle.visibility = 'hidden';
  mirrorStyle.pointerEvents = 'none';
  mirrorStyle.whiteSpace = 'pre-wrap';
  mirrorStyle.overflowWrap = 'break-word';
  mirrorStyle.wordBreak = 'break-word';
  mirrorStyle.boxSizing = computed.boxSizing;
  mirrorStyle.width = `${textarea.clientWidth}px`;
  mirrorStyle.font = computed.font;
  mirrorStyle.lineHeight = computed.lineHeight;
  mirrorStyle.letterSpacing = computed.letterSpacing;
  mirrorStyle.padding = computed.padding;
  mirrorStyle.border = computed.border;
  mirrorStyle.textTransform = computed.textTransform;
  mirrorStyle.textIndent = computed.textIndent;

  mirror.textContent = textarea.value.slice(0, caretIndex);

  const marker = document.createElement('span');
  marker.textContent = textarea.value.slice(caretIndex, caretIndex + 1) || ' ';
  mirror.appendChild(marker);

  document.body.appendChild(mirror);

  const left = marker.offsetLeft - textarea.scrollLeft;
  const top = marker.offsetTop - textarea.scrollTop;

  document.body.removeChild(mirror);

  return {
    left: Math.max(0, left),
    top: Math.max(0, top),
  };
}

function resolveLocalAnchor(container: HTMLDivElement, screen: PickerAnchor, offset: PickerAnchor, zoom: number): PickerAnchor {
  const rect = container.getBoundingClientRect();
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return {
    left: Math.max(0, (screen.left - rect.left) / safeZoom + offset.left),
    top: Math.max(0, (screen.top - rect.top) / safeZoom + offset.top),
  };
}

export function resolvePointerPickerAnchor(
  container: HTMLDivElement | null, clientX: number, clientY: number, zoom: number
): PickerAnchor {
  return container
    ? resolveLocalAnchor(container, { left: clientX, top: clientY }, { left: 0, top: 0 }, zoom)
    : PICKER_FALLBACK_ANCHOR;
}

export function resolveTextareaPickerAnchor(
  container: HTMLDivElement | null, textarea: HTMLTextAreaElement, caretIndex: number, zoom: number, gap: number
): PickerAnchor {
  if (!container) return PICKER_FALLBACK_ANCHOR;
  const caret = getTextareaCaretOffset(textarea, caretIndex);
  return resolveLocalAnchor(container, textarea.getBoundingClientRect(), { left: caret.left, top: caret.top + gap }, zoom);
}

interface PickerSession<Field> {
  field: Field;
  textarea: HTMLTextAreaElement;
  start: number;
  query: string;
  anchor: PickerAnchor;
  activeIndex: number;
}

export function useReferencePicker<Field, Item extends Pick<ReferenceItem, 'index' | 'label'>>({ rootRef, items, onSelect, syncScroll }: {
  rootRef: RefObject<HTMLDivElement>;
  items: Item[];
  onSelect: (field: Field, value: string) => void;
  syncScroll: (field: Field) => void;
}) {
  const [session, setSession] = useState<PickerSession<Field> | null>(null);
  const sessionRef = useRef<PickerSession<Field> | null>(null);
  const compositionStartValue = useRef<string | null>(null);
  const itemCount = items.length;
  const matchingItems = (query: string) => query ? items.filter(({ index }) => String(index).startsWith(query)) : items;
  const visibleItems = session ? matchingItems(session.query) : [];

  // An Enter dispatched in the same batch as arrow keys must see their latest selection.
  const updateSession = useCallback((next: PickerSession<Field> | null) => {
    sessionRef.current = next;
    setSession(next);
  }, []);

  useEffect(() => {
    if (itemCount === 0) {
      updateSession(null);
      return;
    }
    const outside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) updateSession(null);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [itemCount, rootRef, updateSession]);

  function applyEdit(field: Field, textarea: HTMLTextAreaElement, { nextText, nextCursor }: ReturnType<typeof insertReferenceToken>) {
    onSelect(field, nextText);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(nextCursor, nextCursor);
      syncScroll(field);
    });
  }

  function setActiveIndex(activeIndex: number) {
    const current = sessionRef.current;
    if (current && current.activeIndex !== activeIndex) updateSession({ ...current, activeIndex });
  }

  function select(index: number) {
    const current = sessionRef.current;
    if (!current) return;
    const { field, textarea, start, query } = current;
    const item = matchingItems(query)[index];
    if (!item) return;
    updateSession(null);
    const text = textarea.value;
    const end = start + 1 + query.length;
    if (!textarea.isConnected || resolveImageReferencePickerQuery(text, start, end) !== query) return;
    applyEdit(field, textarea, insertReferenceToken(text.slice(0, start) + text.slice(end), start, `@${item.label}`));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>, field: Field, deletionLimit: number | null) {
    if (compositionStartValue.current !== null || shouldSuppressKeyboardCommand(event.nativeEvent)) return;
    const { currentTarget: textarea, key } = event;
    if (deletionLimit !== null && (key === 'Backspace' || key === 'Delete')) {
      const range = resolveReferenceAwareDeleteRange(textarea.value, textarea.selectionStart, textarea.selectionEnd,
        key === 'Backspace' ? 'backward' : 'forward', deletionLimit);
      if (!range) return;
      event.preventDefault();
      updateSession(null);
      applyEdit(field, textarea, removeTextRange(textarea.value, range));
      return;
    }
    const current = sessionRef.current;
    if (current?.textarea !== textarea) return;
    const count = matchingItems(current.query).length;
    if (count === 0) return;
    const activeIndex = Math.min(current.activeIndex, count - 1);
    if (key === 'Escape') {
      event.stopPropagation();
      updateSession(null);
    } else if (key === 'Enter') {
      select(activeIndex);
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      setActiveIndex((activeIndex + (key === 'ArrowDown' ? 1 : -1) + count) % count);
    } else {
      return;
    }
    event.preventDefault();
  }

  function inputProps(field: Field, deletionLimit: number | null, anchorAt: (textarea: HTMLTextAreaElement, start: number) => PickerAnchor) {
    const updateFromInput = (textarea: HTMLTextAreaElement, data: string | null, canOpen: boolean) => {
      const { value, selectionStart } = textarea;
      const current = sessionRef.current;
      const start = canOpen && itemCount > 0 ? resolveReferenceTriggerOffset(value, selectionStart, data) : null;
      if (start !== null && (current?.textarea !== textarea || current.start !== start)) {
        updateSession({ field, textarea, start, query: '', anchor: anchorAt(textarea, start), activeIndex: 0 });
        return;
      }
      if (current?.textarea === textarea) {
        const query = resolveImageReferencePickerQuery(value, current.start, selectionStart);
        if (query !== null && matchingItems(query).length > 0) {
          if (current.query !== query) updateSession({ ...current, query, activeIndex: 0 });
          return;
        }
      }
      updateSession(null);
    };
    return {
      onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => handleKeyDown(event, field, deletionLimit),
      onInput(event: FormEvent<HTMLTextAreaElement>) {
        const input = event.nativeEvent as InputEvent;
        if (compositionStartValue.current !== null || input.isComposing) return;
        if (isReferenceTypingInput(input.inputType)) updateFromInput(event.currentTarget, input.data, true);
        else if (input.inputType?.startsWith('delete')) updateFromInput(event.currentTarget, null, false);
        else updateSession(null);
      },
      onCompositionStart(event: CompositionEvent<HTMLTextAreaElement>) {
        compositionStartValue.current = event.currentTarget.value;
        updateSession(null);
      },
      onCompositionEnd(event: CompositionEvent<HTMLTextAreaElement>) {
        const changed = event.currentTarget.value !== compositionStartValue.current;
        compositionStartValue.current = null;
        if (event.data || changed) updateFromInput(event.currentTarget, event.data, true);
      },
    };
  }

  const activeIndex = Math.min(session?.activeIndex ?? 0, visibleItems.length - 1);
  return { anchor: visibleItems.length > 0 ? session?.anchor : undefined, visibleItems, activeIndex, setActiveIndex, select, inputProps };
}
