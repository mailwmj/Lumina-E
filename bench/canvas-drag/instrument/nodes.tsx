// Bench-only replacement for Canvas.tsx's './nodes' import: the real node
// components, each wrapped with a bench-only render counter.
import type { NodeTypes } from '@xyflow/react';
import { nodeTypes as realNodeTypes } from '@/features/canvas/nodes';
import { instrumentComponent } from './records';

export const nodeTypes = Object.fromEntries(
  Object.entries(realNodeTypes).map(([key, component]) => [
    key,
    // Several canvas node types intentionally share one component; count per type key.
    instrumentComponent(`node:${key}`, component as never),
  ])
) as unknown as NodeTypes;
