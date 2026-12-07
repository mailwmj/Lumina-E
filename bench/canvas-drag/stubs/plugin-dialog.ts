// Bench-only stub for @tauri-apps/plugin-dialog.
export async function open(): Promise<null> {
  return null;
}

export async function save(): Promise<null> {
  return null;
}

export async function message(): Promise<void> {
  return undefined;
}

export async function ask(): Promise<boolean> {
  return false;
}

export async function confirm(): Promise<boolean> {
  return false;
}

export default { open, save, message, ask, confirm };
