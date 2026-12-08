// Bench-only stub for @tauri-apps/api/window.
type UnlistenFn = () => void;
const noop = async (): Promise<void> => undefined;

const currentWindow = {
  label: 'bench',
  setTitle: noop,
  minimize: noop,
  toggleMaximize: noop,
  close: noop,
  show: noop,
  hide: noop,
  setFocus: noop,
  isMaximized: async (): Promise<boolean> => false,
  isFullscreen: async (): Promise<boolean> => false,
  scaleFactor: async (): Promise<number> => 1,
  innerSize: async (): Promise<{ width: number; height: number }> => ({
    width: window.innerWidth * window.devicePixelRatio,
    height: window.innerHeight * window.devicePixelRatio,
  }),
  onCloseRequested: async (): Promise<UnlistenFn> => () => undefined,
  onResized: async (): Promise<UnlistenFn> => () => undefined,
  onFocusChanged: async (): Promise<UnlistenFn> => () => undefined,
  listen: async (): Promise<UnlistenFn> => () => undefined,
};

export function getCurrentWindow(): typeof currentWindow {
  return currentWindow;
}

export async function getAllWindows(): Promise<Array<typeof currentWindow>> {
  return [currentWindow];
}

export default { getCurrentWindow, getAllWindows };
