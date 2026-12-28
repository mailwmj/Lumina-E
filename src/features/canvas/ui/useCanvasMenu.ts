import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { isDesktop } from '@/platform/runtime';

export function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  event.stopPropagation();
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = current === -1
    ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
    : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}

function fitMenu(anchor: number, size: number, available: number) {
  const limit = available - size - 8;
  return Math.max(8, Math.min(anchor > limit ? anchor - size : anchor, limit));
}

export function useCanvasMenu(position: { x: number; y: number }, centered: boolean) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [boundedPosition, setBoundedPosition] = useState(position);

  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const trigger = document.activeElement;
    return () => {
      if (!isDesktop() && trigger instanceof HTMLElement && menu.contains(document.activeElement)) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, []);

  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const parent = menu.parentElement!;
    const update = () => {
      const { offsetWidth: width, offsetHeight: height } = menu;
      if (!isDesktop() && !centered) {
        setBoundedPosition({
          x: fitMenu(position.x, width, parent.clientWidth),
          y: fitMenu(position.y, height, parent.clientHeight),
        });
        return;
      }
      const left = centered ? position.x - width / 2 : position.x;
      setBoundedPosition({
        x: Math.max(8, Math.min(left, parent.clientWidth - width - 8)),
        y: Math.max(8, Math.min(isDesktop() ? position.y : position.y - height / 2, parent.clientHeight - height - 8)),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(menu);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [position.x, position.y, centered]);

  return { menuRef, boundedPosition };
}
