import { CanvasExternalAgentBridge as Real } from '@/features/canvas-agent/hooks/CanvasExternalAgentBridge';
import { instrumentComponent } from '../records';
export const CanvasExternalAgentBridge = instrumentComponent(
  'overlay:CanvasExternalAgentBridge',
  Real as never
);
