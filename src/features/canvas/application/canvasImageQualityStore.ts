import { create } from 'zustand';

interface CanvasImageQualityState {
  isInteractionActive: boolean;
  displayUrlByNodeId: Record<string, string>;
  setInteractionActive: (active: boolean) => void;
  setDisplayUrls: (next: Record<string, string>) => void;
}

function areDisplayUrlMapsEqual(
  left: Record<string, string>,
  right: Record<string, string>
): boolean {
  if (left === right) {
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]
  );
}

export const useCanvasImageQualityStore = create<CanvasImageQualityState>((set) => ({
  isInteractionActive: false,
  displayUrlByNodeId: {},
  setInteractionActive: (active) => set((state) => (
    state.isInteractionActive === active ? state : { isInteractionActive: active }
  )),
  setDisplayUrls: (next) => set((state) => (
    areDisplayUrlMapsEqual(state.displayUrlByNodeId, next)
      ? state
      : { displayUrlByNodeId: next }
  )),
}));
