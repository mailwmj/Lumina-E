import type { NodeChange } from '@xyflow/react';
import type { CanvasNode } from '@/features/canvas/domain/canvasNodes';

export interface ClassifiedNodeChanges {
  removedNodeIds: Set<string> | null;
  resizedNodeIds: Set<string> | null;
  contextAwareGenerationResizeIds: Set<string> | null;
  hasMeaningfulChange: boolean;
  hasDragMove: boolean;
  hasDragEnd: boolean;
  hasResizeMove: boolean;
  hasResizeEnd: boolean;
  hasReplaceChange: boolean;
}

/**
 * Single pass over React Flow node changes. Measurements carry no `resizing`
 * flag and repeat whenever a restored snapshot lacks `measured`, so they are
 * not meaningful; recording them would trap undo.
 */
export function classifyNodeChanges(changes: NodeChange<CanvasNode>[]): ClassifiedNodeChanges {
  const result: ClassifiedNodeChanges = {
    removedNodeIds: null,
    resizedNodeIds: null,
    contextAwareGenerationResizeIds: null,
    hasMeaningfulChange: false,
    hasDragMove: false,
    hasDragEnd: false,
    hasResizeMove: false,
    hasResizeEnd: false,
    hasReplaceChange: false,
  };
  for (const change of changes) {
    if (change.type === 'select') {
      continue;
    }
    if (change.type === 'remove') {
      result.hasMeaningfulChange = true;
      if (typeof change.id === 'string') {
        (result.removedNodeIds ??= new Set()).add(change.id);
      }
      continue;
    }
    if (change.type === 'dimensions') {
      if ('resizing' in change && change.resizing !== undefined) {
        result.hasMeaningfulChange = true;
        if (change.resizing === true) {
          result.hasResizeMove = true;
          if (typeof change.id === 'string') {
            (result.contextAwareGenerationResizeIds ??= new Set()).add(change.id);
          }
        } else if (change.resizing === false) {
          result.hasResizeEnd = true;
          if (typeof change.id === 'string') {
            (result.resizedNodeIds ??= new Set()).add(change.id);
            if (change.setAttributes !== true) {
              (result.contextAwareGenerationResizeIds ??= new Set()).add(change.id);
            }
          }
        }
      }
      continue;
    }

    result.hasMeaningfulChange = true;
    if (change.type === 'position') {
      if ('dragging' in change) {
        if (change.dragging) {
          result.hasDragMove = true;
        } else if (change.dragging === false) {
          result.hasDragEnd = true;
        }
      }
    } else if (change.type === 'replace') {
      result.hasReplaceChange = true;
    }
  }
  return result;
}
