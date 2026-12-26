import { Position } from '@xyflow/react';
import { NODE_TOOL_TYPES } from '@/features/canvas/domain/canvasNodes';

export const NODE_TOOLBAR_POSITION = Position.Top;
export const NODE_TOOLBAR_ALIGN = 'center' as const;
export const NODE_TOOLBAR_OFFSET = 16;
// Keep the detail panel above the 40px toolbar with an 8px gap.
export const NODE_TOOLBAR_POPOVER_OFFSET = NODE_TOOLBAR_OFFSET + 48;
export const NODE_TOOLBAR_CLASS = 'pointer-events-auto node-toolbar-enter';
export const NODE_TOOLBAR_PANEL_CLASS =
  'no-scrollbar flex h-10 max-w-[calc(100vw-24px)] items-center gap-0.5 overflow-x-auto rounded-full px-1 py-1 shadow-[var(--ui-shadow-toolbar)]';

export type NodeToolbarActionId =
  | 'continueFromImage'
  | 'model3dView'
  | 'addToChat'
  | 'openConversation'
  | 'download'
  | typeof NODE_TOOL_TYPES.crop
  | typeof NODE_TOOL_TYPES.annotate
  | typeof NODE_TOOL_TYPES.splitStoryboard
  | 'model3dSplit'
  | 'removeBackground'
  | 'reupload'
  | 'copyImage'
  | 'copyText'
  | 'copyErrorReport'
  | 'generationRecord'
  | 'arrangeShot'
  | 'arrangeBatch'
  | 'ungroup';

/** Overflow menu order; a divider separates sections. */
const NODE_TOOLBAR_ACTION_SECTIONS: readonly (readonly NodeToolbarActionId[])[] = [
  ['continueFromImage', 'model3dView', 'addToChat', 'openConversation', 'download'],
  [NODE_TOOL_TYPES.crop, NODE_TOOL_TYPES.annotate, NODE_TOOL_TYPES.splitStoryboard, 'model3dSplit', 'removeBackground', 'reupload'],
  ['copyImage', 'copyText', 'copyErrorReport'],
  ['generationRecord'],
  ['arrangeShot', 'arrangeBatch', 'ungroup'],
];

/** Actions that earn a toolbar slot, highest priority first; the rest go to "More". */
const NODE_TOOLBAR_PRIMARY_PRIORITY: readonly NodeToolbarActionId[] = [
  'copyErrorReport',
  'continueFromImage',
  'model3dView',
  'addToChat',
  'download',
  'copyText',
  'arrangeShot',
  'arrangeBatch',
  'ungroup',
];

export const NODE_TOOLBAR_MAX_INLINE_ACTIONS = 3;

// An action missing from the sections still shows, in the last section, rather than vanishing.
const sectionIndexOf = (id: NodeToolbarActionId) => {
  const index = NODE_TOOLBAR_ACTION_SECTIONS.findIndex((section) => section.includes(id));
  return index === -1 ? NODE_TOOLBAR_ACTION_SECTIONS.length - 1 : index;
};
const declarationIndexOf = (id: NodeToolbarActionId) => NODE_TOOLBAR_ACTION_SECTIONS.flat().indexOf(id);
const priorityIndexOf = (id: NodeToolbarActionId) => {
  const index = NODE_TOOLBAR_PRIMARY_PRIORITY.indexOf(id);
  return index === -1 ? NODE_TOOLBAR_PRIMARY_PRIORITY.length + declarationIndexOf(id) : index;
};

/**
 * Splits available actions into toolbar slots and "More" sections. Positions are
 * fixed by declaration, never by usage, so muscle memory holds. A "More" button
 * that would hide a single action is not worth its slot, so that action stays inline.
 */
export function partitionNodeToolbarActions<T extends { id: NodeToolbarActionId }>(
  actions: readonly T[]
): { inline: T[]; overflowSections: T[][] } {
  const byPriority = [...actions].sort((a, b) => priorityIndexOf(a.id) - priorityIndexOf(b.id));
  if (byPriority.length <= NODE_TOOLBAR_MAX_INLINE_ACTIONS + 1) {
    return { inline: byPriority, overflowSections: [] };
  }
  const inline = byPriority.slice(0, NODE_TOOLBAR_MAX_INLINE_ACTIONS);
  const overflow = byPriority.slice(NODE_TOOLBAR_MAX_INLINE_ACTIONS);
  const overflowSections = NODE_TOOLBAR_ACTION_SECTIONS
    .map((_, sectionIndex) => overflow
      .filter((action) => sectionIndexOf(action.id) === sectionIndex)
      .sort((a, b) => declarationIndexOf(a.id) - declarationIndexOf(b.id)))
    .filter((section) => section.length > 0);
  return { inline, overflowSections };
}
