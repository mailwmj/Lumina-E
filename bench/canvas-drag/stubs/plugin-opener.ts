// Bench-only stub for @tauri-apps/plugin-opener.
export async function openUrl(_url: string): Promise<void> {
  return undefined;
}

export async function openPath(_path: string): Promise<void> {
  return undefined;
}

export async function revealItemInDir(_path: string): Promise<void> {
  return undefined;
}

export default { openUrl, openPath, revealItemInDir };
