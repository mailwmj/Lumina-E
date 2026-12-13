import { useEffect, useRef, useState, type CompositionEvent, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import { shouldSuppressKeyboardCommand } from '@/features/canvas/application/compositionInputState';
import { isReferenceTypingInput, resolveReferenceTriggerOffset } from '@/features/canvas/application/imageReferencePicker';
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

export function resolveTextareaPickerAnchor(
  container: HTMLDivElement | null, textarea: HTMLTextAreaElement, caretIndex: number, zoom: number, gap: number
): PickerAnchor {
  if (!container) return PICKER_FALLBACK_ANCHOR;
  const containerRect = container.getBoundingClientRect();
  const textareaRect = textarea.getBoundingClientRect();
  const caretOffset = getTextareaCaretOffset(textarea, caretIndex);
  return {
    left: Math.max(0, (textareaRect.left - containerRect.left) / zoom + caretOffset.left),
    top: Math.max(0, (textareaRect.top - containerRect.top) / zoom + caretOffset.top + gap),
  };
}

export function useReferencePicker<Field>({ rootRef, itemCount, markerAt, onSelect, syncScroll }: {
  rootRef: RefObject<HTMLDivElement>;
  itemCount: number;
  markerAt: (index: number) => string;
  onSelect: (field: Field, value: string) => void;
  syncScroll: (field: Field) => void;
}) {
  const [session, setSession] = useState<{ field: Field; textarea: HTMLTextAreaElement; start: number; anchor: PickerAnchor } | null>(null);
  const [index, setActiveIndex] = useState(0);
  const compositionStartValue = useRef<string | null>(null);
  const activeIndex = Math.min(index, itemCount - 1);

  useEffect(() => {
    if (itemCount === 0) {
      setSession(null);
      return;
    }
    const outside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setSession(null);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [itemCount, rootRef]);

  function applyEdit(field: Field, textarea: HTMLTextAreaElement, { nextText, nextCursor }: ReturnType<typeof insertReferenceToken>) {
    onSelect(field, nextText);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(nextCursor, nextCursor);
      syncScroll(field);
    });
  }

  function select(index: number) {
    if (!session || index >= itemCount) return;
    setSession(null);
    const { field, textarea, start } = session;
    const text = textarea.value;
    if (!textarea.isConnected || resolveReferenceTriggerOffset(text, start + 1, null) === null) return;
    applyEdit(field, textarea, insertReferenceToken(text.slice(0, start) + text.slice(start + 1), start, markerAt(index)));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>, field: Field, deletionLimit: number | null) {
    if (compositionStartValue.current !== null || shouldSuppressKeyboardCommand(event.nativeEvent)) return;
    const { currentTarget: textarea, key } = event;
    if (deletionLimit !== null && (key === 'Backspace' || key === 'Delete')) {
      const range = resolveReferenceAwareDeleteRange(textarea.value, textarea.selectionStart, textarea.selectionEnd,
        key === 'Backspace' ? 'backward' : 'forward', deletionLimit);
      if (!range) return;
      event.preventDefault();
      setSession(null);
      applyEdit(field, textarea, removeTextRange(textarea.value, range));
      return;
    }
    if (session?.textarea !== textarea || itemCount === 0) return;
    if (key === 'Escape') {
      event.stopPropagation();
      setSession(null);
    } else if (key === 'Enter') {
      select(activeIndex);
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      setActiveIndex((activeIndex + (key === 'ArrowDown' ? 1 : -1) + itemCount) % itemCount);
    } else {
      return;
    }
    event.preventDefault();
  }

  function inputProps(field: Field, deletionLimit: number | null, anchorAt: (textarea: HTMLTextAreaElement, start: number) => PickerAnchor) {
    const open = (textarea: HTMLTextAreaElement, data: string | null, isTyping: boolean) => {
      const start = isTyping && itemCount > 0 ? resolveReferenceTriggerOffset(textarea.value, textarea.selectionStart, data) : null;
      if (start === null) {
        setSession(null);
      } else if (session?.textarea !== textarea || session.start !== start) {
        setSession({ field, textarea, start, anchor: anchorAt(textarea, start) });
        setActiveIndex(0);
      }
    };
    return {
      onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => handleKeyDown(event, field, deletionLimit),
      onInput(event: FormEvent<HTMLTextAreaElement>) {
        const input = event.nativeEvent as InputEvent;
        if (compositionStartValue.current === null && !input.isComposing) {
          open(event.currentTarget, input.data, isReferenceTypingInput(input.inputType));
        }
      },
      onCompositionStart(event: CompositionEvent<HTMLTextAreaElement>) {
        compositionStartValue.current = event.currentTarget.value;
        setSession(null);
      },
      onCompositionEnd(event: CompositionEvent<HTMLTextAreaElement>) {
        const changed = event.currentTarget.value !== compositionStartValue.current;
        compositionStartValue.current = null;
        open(event.currentTarget, event.data, Boolean(event.data) || changed);
      },
    };
  }

  return { anchor: itemCount > 0 ? session?.anchor : undefined, activeIndex, setActiveIndex, select, inputProps };
}
