export async function join(...parts: string[]) {
  return parts.join('/');
}
export async function dirname(path: string) {
  return path.slice(0, path.lastIndexOf('/') + 1);
}
export async function downloadDir(): Promise<never> {
  throw new Error('downloadDir: desktopOnly');
}
