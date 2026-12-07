import { CanvasToolbar as Real } from '@/features/canvas/CanvasToolbar';
import { instrumentComponent } from '../records';
export const CanvasToolbar = instrumentComponent('overlay:CanvasToolbar', Real as never);
export type { CanvasInteractionMode } from '@/features/canvas/CanvasToolbar';
