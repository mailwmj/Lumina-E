// @ts-expect-error node builtins are outside the app type program (see vite.config.ts).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { NODE_TOOL_TYPES } from '@/features/canvas/domain/canvasNodes';
import {
  NODE_TOOLBAR_CLASS,
  NODE_TOOLBAR_MAX_INLINE_ACTIONS,
  NODE_TOOLBAR_OFFSET,
  NODE_TOOLBAR_PANEL_CLASS,
  NODE_TOOLBAR_POPOVER_OFFSET,
  partitionNodeToolbarActions,
  type NodeToolbarActionId,
} from './nodeToolbarConfig';

// The stylesheet is the only place the fade-in can live; read it raw so a removed
// animation or a lost reduced-motion opt-out fails here.
const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');

const ids = (actions: readonly { id: NodeToolbarActionId }[]) => actions.map((action) => action.id);

function partition(...actionIds: NodeToolbarActionId[]) {
  const { inline, overflowSections } = partitionNodeToolbarActions(actionIds.map((id) => ({ id })));
  return { inline: ids(inline), overflow: overflowSections.map(ids) };
}

const IMAGE_RESULT_ACTIONS: NodeToolbarActionId[] = [
  'generationRecord',
  'copyImage',
  'addToChat',
  'continueFromImage',
  NODE_TOOL_TYPES.crop,
  NODE_TOOL_TYPES.annotate,
  NODE_TOOL_TYPES.splitStoryboard,
  'removeBackground',
  'download',
];

describe('node toolbar partition', () => {
  it('keeps four or fewer actions on the toolbar without a "More" button', () => {
    expect(NODE_TOOLBAR_MAX_INLINE_ACTIONS).toBe(3);
    for (let count = 0; count <= NODE_TOOLBAR_MAX_INLINE_ACTIONS + 1; count += 1) {
      const available = IMAGE_RESULT_ACTIONS.slice(0, count);
      const { inline, overflow } = partition(...available);
      expect(overflow).toEqual([]);
      expect([...inline].sort()).toEqual([...available].sort());
    }
  });

  it('sorts inline slots by priority even when no action overflows', () => {
    const { inline, overflow } = partition('ungroup', 'copyText', 'continueFromImage', NODE_TOOL_TYPES.crop);
    expect(overflow).toEqual([]);
    expect(inline).toEqual(['continueFromImage', 'copyText', 'ungroup', NODE_TOOL_TYPES.crop]);
  });

  it('moves everything past the third slot into "More"', () => {
    const { inline, overflow } = partition(
      NODE_TOOL_TYPES.crop,
      NODE_TOOL_TYPES.annotate,
      NODE_TOOL_TYPES.splitStoryboard,
      'removeBackground',
      'copyImage'
    );
    expect(inline).toEqual([NODE_TOOL_TYPES.crop, NODE_TOOL_TYPES.annotate, NODE_TOOL_TYPES.splitStoryboard]);
    // Actions outside the priority list keep their declaration order.
    expect(overflow).toEqual([['removeBackground'], ['copyImage']]);
  });

  it('ranks inline slots by the documented priority', () => {
    const { inline, overflow } = partition(
      'ungroup',
      'copyText',
      'download',
      'addToChat',
      'model3dView',
      'continueFromImage',
      'copyErrorReport'
    );
    expect(inline).toEqual(['copyErrorReport', 'continueFromImage', 'model3dView']);
    expect(overflow).toEqual([['addToChat', 'download'], ['copyText'], ['ungroup']]);
  });

  it('orders actions outside the priority list by declaration order', () => {
    const declared: NodeToolbarActionId[] = [
      'generationRecord',
      'copyImage',
      'reupload',
      'removeBackground',
      'model3dSplit',
      NODE_TOOL_TYPES.splitStoryboard,
      NODE_TOOL_TYPES.annotate,
      NODE_TOOL_TYPES.crop,
      'openConversation',
    ];
    expect(partition(...declared)).toEqual({
      inline: ['openConversation', NODE_TOOL_TYPES.crop, NODE_TOOL_TYPES.annotate],
      overflow: [
        [NODE_TOOL_TYPES.splitStoryboard, 'model3dSplit', 'removeBackground', 'reupload'],
        ['copyImage'],
        ['generationRecord'],
      ],
    });
  });

  it('keeps the fixed section order and drops empty sections', () => {
    const { inline, overflow } = partition(
      'copyErrorReport',
      'continueFromImage',
      'model3dView',
      'addToChat',
      'copyImage',
      'ungroup'
    );
    expect(inline).toEqual(['copyErrorReport', 'continueFromImage', 'model3dView']);
    expect(overflow).toEqual([['addToChat'], ['copyImage'], ['ungroup']]);
  });

  it('gives an image result the documented slots and menu sections', () => {
    expect(partition(...IMAGE_RESULT_ACTIONS)).toEqual({
      inline: ['continueFromImage', 'addToChat', 'download'],
      overflow: [
        [NODE_TOOL_TYPES.crop, NODE_TOOL_TYPES.annotate, NODE_TOOL_TYPES.splitStoryboard, 'removeBackground'],
        ['copyImage'],
        ['generationRecord'],
      ],
    });
  });

  it('never drops or duplicates an available action', () => {
    for (let count = 1; count <= IMAGE_RESULT_ACTIONS.length; count += 1) {
      const available = IMAGE_RESULT_ACTIONS.slice(0, count);
      const { inline, overflow } = partition(...available);
      const flattened = [...inline, ...overflow.flat()];
      expect(flattened.slice().sort()).toEqual(available.slice().sort());
      expect(new Set(flattened).size).toBe(flattened.length);
      if (overflow.length > 0) expect(inline).toHaveLength(NODE_TOOLBAR_MAX_INLINE_ACTIONS);
    }
  });
});

describe('node toolbar geometry and motion', () => {
  it('uses a 40px panel, keeps the 120ms fade-in class, and offsets the generation-info popover above it', () => {
    expect(NODE_TOOLBAR_PANEL_CLASS).toContain('h-10');
    expect(NODE_TOOLBAR_PANEL_CLASS).not.toContain('h-12');
    expect(NODE_TOOLBAR_CLASS).toContain('node-toolbar-enter');
    expect(NODE_TOOLBAR_OFFSET).toBe(16);
    // 16px above the node + 40px toolbar + 8px gap.
    expect(NODE_TOOLBAR_POPOVER_OFFSET).toBe(NODE_TOOLBAR_OFFSET + 48);
  });

  it('fades toolbars in over 120ms and turns the animation off for reduced motion', () => {
    expect(css).toContain('@keyframes node-toolbar-enter');
    expect(css).toMatch(/\.node-toolbar-enter\s*\{[^}]*animation:\s*node-toolbar-enter\s+120ms/);
    const reducedMotion = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(reducedMotion).toContain('.node-toolbar-enter');
    expect(reducedMotion).toMatch(/animation:\s*none/);
  });
});
