import { canCreateVideo, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useMemo, useCallback, useEffect, useState } from 'react';
import { isDesktop } from '@/platform/runtime';
import { moveMenuFocus, useCanvasMenu } from './ui/useCanvasMenu';
import { useTranslation } from 'react-i18next';
import { Blocks, Cube, Image, Upload, Sparkles, LayoutGrid, Type, Video } from '@/components/ui/icons';
import { UI_POPOVER_TRANSITION_MS } from '@/components/ui/motion';

import type { CanvasNodeType } from '@/features/canvas/domain/canvasNodes';
import { nodeCatalog } from '@/features/canvas/application/nodeCatalog';
import type { MenuIconKey } from '@/features/canvas/domain/nodeRegistry';

interface NodeSelectionMenuProps {
  position: { x: number; y: number };
  allowedTypes?: CanvasNodeType[];
  centered?: boolean;
  onSelect: (type: CanvasNodeType) => void;
  onClose: () => void;
}

const iconMap: Record<MenuIconKey, typeof Upload> = {
  upload: Upload,
  sparkles: Sparkles,
  layout: LayoutGrid,
  text: Type,
  video: Video,
  cube: Cube,
  blocks: Blocks,
};

export function NodeSelectionMenu({
  position,
  centered = false,
  allowedTypes,
  onSelect,
  onClose,
}: NodeSelectionMenuProps) {
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(false);

  const isDoubleColumn = isDesktop() && !allowedTypes;
  const { menuRef, boundedPosition } = useCanvasMenu(position, isDesktop() ? isDoubleColumn : centered);

  const video = useManagedCatalogStore(canCreateVideo);
  const menuItems = useMemo(() => {
    const candidates = !allowedTypes
      ? nodeCatalog.getMenuDefinitions()
      : Array.from(new Set(allowedTypes)).map((type) => nodeCatalog.getDefinition(type));

    const dedupedByLabel = new Map<string, (typeof candidates)[number]>();
    for (const definition of candidates) {
      const existing = dedupedByLabel.get(definition.menuLabelKey);
      if (!existing) {
        dedupedByLabel.set(definition.menuLabelKey, definition);
        continue;
      }

      // Prefer user-visible definitions when multiple internal node types share the same label.
      if (!existing.visibleInMenu && definition.visibleInMenu) {
        dedupedByLabel.set(definition.menuLabelKey, definition);
      }
    }

    return Array.from(dedupedByLabel.values());
  }, [allowedTypes, video]);

  const halfLength = Math.ceil(menuItems.length / 2);
  const columns = isDoubleColumn
    ? [menuItems.slice(0, halfLength), menuItems.slice(halfLength)]
    : [menuItems];

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setIsVisible(true);
      menuRef.current?.querySelector('button')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [menuRef]);

  const handleClose = useCallback(() => {
    setIsVisible(false);
    setTimeout(onClose, UI_POPOVER_TRANSITION_MS);
  }, [onClose]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) {
        return;
      }

      handleClose();
    };

    document.addEventListener('mousedown', onPointerDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [handleClose, menuRef]);

  return (
    <div
      ref={menuRef}
      role={isDesktop() ? 'group' : 'menu'}
      aria-label={t('canvas.addNode')}
      onKeyDown={(event) => {
        moveMenuFocus(event);
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          handleClose();
        }
      }}
      className={`
        canvas-menu node-picker ui-scrollbar absolute z-50 overflow-y-auto rounded-[var(--ui-radius-panel)] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] p-2 shadow-[var(--ui-shadow-panel)]
        transition-[opacity,transform] duration-150 ease-ui-out
        ${isVisible ? 'translate-y-0 opacity-100' : '-translate-y-1 opacity-0'}
      `}
      style={{
        left: boundedPosition.x,
        top: boundedPosition.y,
        width: isDoubleColumn ? 440 : 220,
        maxWidth: 'calc(100% - 16px)',
        maxHeight: 'calc(100% - 16px)',
      }}
    >
      <div className="flex gap-2">
        {columns.map((items, column) => (
          <div key={column} className="min-w-0 flex-1 space-y-1">
            {items.map((item) => {
              const Icon = iconMap[item.menuIcon] ?? Image;
              return (
                <button
                  key={item.type}
                  role={isDesktop() ? undefined : 'menuitem'}
                  type="button"
                  className="flex min-h-10 w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-sm leading-normal transition-colors hover:bg-[var(--ui-hover)] focus-visible:bg-[var(--ui-hover)]"
                  onClick={() => {
                    handleClose();
                    setTimeout(() => onSelect(item.type), UI_POPOVER_TRANSITION_MS + 10);
                  }}
                >
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-accent/10 text-accent-ink">
                    <Icon className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 break-words">{t(item.menuLabelKey)}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
