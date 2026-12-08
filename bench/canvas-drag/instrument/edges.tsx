// Bench-only replacement for Canvas.tsx's './edges' import.
import type { EdgeTypes } from '@xyflow/react';
import { edgeTypes as realEdgeTypes } from '@/features/canvas/edges';
import { instrumentComponent } from './records';

export const edgeTypes = Object.fromEntries(
  Object.entries(realEdgeTypes).map(([key, component]) => [
    key,
    instrumentComponent(`edge:${key}`, component as never),
  ])
) as unknown as EdgeTypes;
