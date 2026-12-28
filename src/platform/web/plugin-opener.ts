export async function openPath(): Promise<never> { throw new Error('openPath: desktopOnly'); }
export async function revealItemInDir(): Promise<never> { throw new Error('revealItemInDir: desktopOnly'); }
export async function openUrl(url: string) {
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Unsupported URL');
  window.open(target.href, '_blank', 'noopener,noreferrer');
}
