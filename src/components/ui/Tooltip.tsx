import {
  cloneElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

interface UiTooltipProps {
  content: ReactNode;
  children: ReactElement<{ 'aria-describedby'?: string }>;
  delay?: number;
}

interface TooltipPosition {
  left: number;
  top: number;
  placement: 'top' | 'bottom';
}

const TOOLTIP_MARGIN_PX = 8;
const TOOLTIP_GAP_PX = 8;

export function UiTooltip({ content, children, delay = 420 }: UiTooltipProps) {
  const id = useId();
  const tooltipRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const hoverHandled = useRef(false);
  const openTimerRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const updatePosition = useCallback(() => {
    const rect = triggerRef.current?.firstElementChild?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    const halfWidth = tooltipRef.current!.offsetWidth / 2;
    const left = Math.min(
      window.innerWidth - TOOLTIP_MARGIN_PX - halfWidth,
      Math.max(TOOLTIP_MARGIN_PX + halfWidth, rect.left + rect.width / 2)
    );
    const useBottom = rect.top < 48;
    setPosition({
      left,
      top: useBottom ? rect.bottom + TOOLTIP_GAP_PX : rect.top - TOOLTIP_GAP_PX,
      placement: useBottom ? 'bottom' : 'top',
    });
  }, []);

  const scheduleOpen = useCallback(() => {
    clearOpenTimer();
    openTimerRef.current = window.setTimeout(() => {
      setIsOpen(true);
    }, delay);
  }, [clearOpenTimer, delay]);

  const close = useCallback(() => {
    clearOpenTimer();
    setIsOpen(false);
  }, [clearOpenTimer]);

  useLayoutEffect(() => {
    if (!isOpen) {
      return;
    }
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => clearOpenTimer, [clearOpenTimer]);

  const describedBy = [children.props['aria-describedby'], isOpen ? id : null]
    .filter(Boolean)
    .join(' ') || undefined;

  return (
    <>
      <span
        ref={triggerRef}
        className="inline-flex"
        onPointerMove={event => {
          // A panel appearing under a stationary pointer also fires pointerenter.
          if (hoverHandled.current || event.buttons || event.pointerType === 'touch') return;
          hoverHandled.current = true;
          scheduleOpen();
        }}
        onPointerLeave={() => {
          hoverHandled.current = false;
          close();
        }}
        onPointerDownCapture={() => {
          hoverHandled.current = true;
          close();
        }}
        onClickCapture={close}
        onFocusCapture={event => {
          if (event.target.matches(':focus-visible')) scheduleOpen();
        }}
        onBlurCapture={close}
      >
        {cloneElement(children, { 'aria-describedby': describedBy })}
      </span>
      {isOpen && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={tooltipRef}
              id={id}
              role="tooltip"
              className="pointer-events-none fixed z-[220] ui-tooltip whitespace-normal border text-center"
              style={{
                visibility: position ? undefined : 'hidden',
                left: position?.left,
                top: position?.top,
                transform: position?.placement === 'top'
                  ? 'translate(-50%, -100%)'
                  : 'translate(-50%, 0)',
              }}
            >
              {content}
            </div>,
            document.body
          )
        : null}
    </>
  );
}
