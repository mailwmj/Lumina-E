// Bench-only stub for @tauri-apps/api/path.
const join = async (...parts: string[]): Promise<string> =>
  parts.filter((part) => part.length > 0).join('/');

export const downloadDir = async (): Promise<string> => '/bench-downloads';
export const dirname = async (value: string): Promise<string> => value.replace(/\/[^/]*$/, '');
export const basename = async (value: string, ext?: string): Promise<string> => {
  const base = value.replace(/^.*\//, '');
  return ext && base.endsWith(ext) ? base.slice(0, base.length - ext.length) : base;
};
export const appDataDir = async (): Promise<string> => '/bench-app-data';
export const appConfigDir = async (): Promise<string> => '/bench-app-config';
export const appLogDir = async (): Promise<string> => '/bench-app-log';
export const tempDir = async (): Promise<string> => '/bench-tmp';
export { join };

export default { join, downloadDir, dirname, basename, appDataDir, appConfigDir, appLogDir, tempDir };
