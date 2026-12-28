import { useModalFocus } from '@/components/ui/useModalFocus';
import { isDesktop } from '@/platform/runtime';
import { ImageViewerActions } from './ImageViewerActions';
import { isCanvasTypingTarget } from '../application/imageClipboard';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, RotateCcw, X } from '@/components/ui/icons';
import { UI_CONTENT_OVERLAY_INSET_CLASS } from '@/components/ui/motion';
import { useImageViewerTransform } from '../hooks/useImageViewerTransform';
import { UiTooltip } from '@/components/ui';
import { useCanvasStore } from '@/stores/canvasStore';
import { isExportImageNode } from '../domain/canvasNodes';
import { resolveImageDisplayUrl } from '../application/imageData';

export interface ImageViewerModalProps {
  open: boolean;
  imageUrl: string;
  imageList: string[];
  nodeId?: string | null;
  currentIndex: number;
  onClose: () => void;
  onNavigate: (direction: 'prev' | 'next') => void;
}

export function ImageViewerModal({
  open,
  imageUrl,
  imageList,
  currentIndex,
  nodeId,
  onClose,
  onNavigate,
}: ImageViewerModalProps): JSX.Element | null {
  const { t } = useTranslation();
  const viewerControlClass =
    'inline-flex h-9 items-center justify-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-3 text-xs text-text-dark shadow-[var(--ui-shadow-toolbar)]';
  const [isVisible, setIsVisible] = useState(false);
  const modalRef = useModalFocus(!isDesktop(), isVisible, onClose);
  const [overlayOpacity, setOverlayOpacity] = useState(0);
  const hasAlpha = useCanvasStore((state) => {
    if (!open || !nodeId) return false;
    const node = state.nodes.find((item) => item.id === nodeId);
    return node !== undefined && isExportImageNode(node)
      && node.data.generatedImageHasAlpha === true && node.data.imageUrl !== null
      && resolveImageDisplayUrl(node.data.imageUrl) === imageUrl;
  });
  const [displayImage, setDisplayImage] = useState({ url: imageUrl, hasAlpha });
  const [loadedImage, setLoadedImage] = useState<{ url: string; ratio: number }>();
  const alphaRatio = displayImage.hasAlpha && loadedImage?.url === displayImage.url
    ? loadedImage.ratio
    : undefined;
  const closeTimerRef = useRef<number | null>(null);

  const {
    containerRef,
    mediaRef,
    imageRef,
    scaleDisplayRef,
    viewerOpacity,
    resetView,
    handleImageMouseDown,
    handleContainerMouseMove,
    handleContainerMouseUp,
    handleImageMouseMove,
    handleImageLoad,
    isPointOnImageContent,
  } = useImageViewerTransform(open && isVisible);

  useEffect(() => {
    if (!isVisible) return;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [isVisible]);

  useEffect(() => {
    if (open) {
      setIsVisible(true);
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setOverlayOpacity(0);
      requestAnimationFrame(() => {
        setOverlayOpacity(1);
      });
      return;
    }
    if (!isVisible) return;
    setOverlayOpacity(0);
    closeTimerRef.current = window.setTimeout(() => {
      setIsVisible(false);
      setDisplayImage({ url: '', hasAlpha: false });
    }, 400);
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [open, isVisible]);

  useEffect(() => {
    if (!open || !imageUrl) {
      return;
    }
    setDisplayImage({ url: imageUrl, hasAlpha });
  }, [open, imageUrl, hasAlpha]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    resetView();
  }, [open, imageUrl, resetView]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isCanvasTypingTarget(e.target)) return;
      if (e.key === 'ArrowLeft') {
        onNavigate('prev');
      } else if (e.key === 'ArrowRight') {
        onNavigate('next');
      } else if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onNavigate, onClose]);

  if (!isVisible) return null;

  const viewerHeight = isDesktop() ? '95vh' : 'var(--viewer-height)';
  const alphaWidth = alphaRatio
    ? (isDesktop() ? `${95 * alphaRatio}vh` : `calc(${viewerHeight} * ${alphaRatio})`)
    : undefined;

  return (
    <div
      ref={modalRef}
      role={isDesktop() ? undefined : 'dialog'}
      aria-modal={isDesktop() ? undefined : true}
      aria-label={isDesktop() ? undefined : t('viewer.imageAlt')}
      className={`image-viewer fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-[100] overflow-hidden bg-black/95`}
      style={{
        opacity: overlayOpacity,
        transition: 'opacity 400ms ease',
        pointerEvents: open ? 'auto' : 'none',
      }}
    >
      <div
        ref={containerRef}
        className="viewer-stage absolute inset-0 flex items-center justify-center overflow-hidden p-4"
        style={{ overscrollBehavior: 'contain' }}
        onMouseMove={handleContainerMouseMove}
        onMouseUp={handleContainerMouseUp}
        onMouseLeave={handleContainerMouseUp}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          ref={mediaRef}
          className={`relative transition-opacity duration-300 ${alphaRatio ? 'checkerboard-surface' : ''}`}
          style={{
            opacity: viewerOpacity * overlayOpacity,
            width: alphaWidth,
            maxWidth: '95vw',
          }}
        >
          <img
            ref={imageRef}
            src={displayImage.url}
            alt={t('viewer.imageAlt')}
            className="select-none"
            style={{
              width: alphaRatio ? '100%' : '95vw',
              height: alphaRatio ? 'auto' : viewerHeight,
              objectFit: 'contain',
            }}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              setLoadedImage({ url: displayImage.url, ratio: naturalWidth / naturalHeight });
              handleImageLoad(event);
            }}
            onMouseDown={handleImageMouseDown}
            onMouseMove={handleImageMouseMove}
            onClick={(e) => {
              if (isPointOnImageContent(e.clientX, e.clientY)) {
                e.stopPropagation();
              } else {
                onClose();
              }
            }}
            draggable={false}
          />
        </div>

        <div className="viewer-controls absolute bottom-8 left-1/2 flex -translate-x-1/2 flex-col items-center gap-3">
          {imageList.length > 1 && (
            <div className="flex items-center gap-3">
              <UiTooltip content={t('viewer.prev')}>
                <button
                  type="button"
                  aria-label={t('viewer.prev')}
                  onClick={() => onNavigate('prev')}
                  disabled={currentIndex <= 0}
                  className="flex h-9 w-9 items-center justify-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] text-text-dark transition-colors hover:bg-[var(--ui-surface-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
              </UiTooltip>
              <UiTooltip content={t('viewer.next')}>
                <button
                  type="button"
                  aria-label={t('viewer.next')}
                  onClick={() => onNavigate('next')}
                  disabled={currentIndex >= imageList.length - 1}
                  className="flex h-9 w-9 items-center justify-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] text-text-dark transition-colors hover:bg-[var(--ui-surface-elevated)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </UiTooltip>
            </div>
          )}

          <div className="flex items-center gap-4">
            <div className={viewerControlClass}>
              {t('viewer.position', { index: currentIndex + 1, total: imageList.length || 1 })}
            </div>
            <ImageViewerActions imageUrl={imageUrl} nodeId={nodeId} onClose={onClose}
              className={`${viewerControlClass} gap-1.5 transition-colors hover:bg-[var(--ui-surface-elevated)]`} />
            <div
              ref={scaleDisplayRef}
              className={`${viewerControlClass} min-w-[74px]`}
            >
              100%
            </div>
            <UiTooltip content={t('viewer.reset')}>
              <button
                type="button"
                aria-label={t('viewer.reset')}
                onClick={resetView}
                className={`${viewerControlClass} w-9 px-0 transition-colors hover:bg-[var(--ui-surface-elevated)]`}
              >
                <RotateCcw className="h-4 w-4" />
              </button>
            </UiTooltip>
            <UiTooltip content={t('common.close')}>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={onClose}
                className={`${viewerControlClass} w-9 px-0 transition-colors hover:bg-[var(--ui-surface-elevated)]`}
              >
                <X className="h-4 w-4" />
              </button>
            </UiTooltip>
          </div>
        </div>
      </div>
    </div>
  );
}
