import { forwardRef, useState, type HTMLAttributes, type MouseEvent } from 'react';
import { shouldSuppressKeyboardCommand } from '../application/compositionInputState';

const editorSelector = 'textarea, [contenteditable=true][role=textbox]';

function editorFor(event: MouseEvent<HTMLDivElement>) {
  const target = event.target as Element;
  if (!event.currentTarget.contains(target) || target.closest('button, a, [role=listbox]')) return null;
  return event.currentTarget.querySelector<HTMLElement>(editorSelector);
}

function focusAt(editor: HTMLElement, x: number, y: number) {
  editor.focus({ preventScroll: true });
  const point = document.caretPositionFromPoint?.(x, y);
  if (editor instanceof HTMLTextAreaElement) {
    const offset = point?.offsetNode === editor ? point.offset : editor.value.length;
    editor.setSelectionRange(offset, offset);
  } else if (point && editor.contains(point.offsetNode)) {
    window.getSelection()?.collapse(point.offsetNode, point.offset);
  } else {
    window.getSelection()?.collapse(editor, editor.childNodes.length);
  }
}

// Keep pointerdown for reference pickers. Cancel only the browser's eager focus/selection,
// leaving React Flow in charge of starting the drag and suppressing the subsequent click.
export const NodeTextField = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className = '', ...props }, ref) => {
    const [editing, setEditing] = useState(false);
    return (
      <div
        {...props}
        ref={ref}
        className={`node-text-field ${editing ? 'nodrag nowheel' : ''} ${className}`}
        onFocusCapture={event => {
          if (event.target.matches(editorSelector)) setEditing(true);
        }}
        onBlurCapture={event => {
          if (event.target.matches(editorSelector)) setEditing(false);
        }}
        onMouseDownCapture={event => {
          if (event.button !== 0 || editing || !editorFor(event)) return;
          event.preventDefault();
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        }}
        onClick={event => {
          if (event.shiftKey || event.ctrlKey || event.metaKey || editing) return;
          const editor = editorFor(event);
          if (editor) focusAt(editor, event.clientX, event.clientY);
        }}
        onWheelCapture={event => {
          if (editing || event.currentTarget.closest('.react-flow__node.selected')) event.stopPropagation();
        }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.defaultPrevented || !(event.target instanceof HTMLElement) || !event.target.matches(editorSelector)) return;
          event.stopPropagation();
          if (!shouldSuppressKeyboardCommand(event.nativeEvent)) event.target.blur();
        }}
      />
    );
  }
);
NodeTextField.displayName = 'NodeTextField';
