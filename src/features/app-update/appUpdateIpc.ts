import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export interface UpdateInfo { version: string; notes: string | null }
export interface UpdateProgress { downloaded: number; total: number | null }

export const updateErrorKeys = {
  update_network: 'appUpdate.error.update_network',
  update_signature: 'appUpdate.error.update_signature',
  update_not_available: 'appUpdate.error.update_not_available',
  update_not_ready: 'appUpdate.error.update_not_ready',
  update_install_failed: 'appUpdate.error.update_install_failed',
} as const;
export type UpdateError = keyof typeof updateErrorKeys;

type Result<T> = { ok: true; value: T } | { ok: false; code: UpdateError };

function atIpcBoundary<T>(promise: Promise<T>, transportError: UpdateError): Promise<Result<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({
      ok: false,
      code: typeof error === 'string' && Object.prototype.hasOwnProperty.call(updateErrorKeys, error)
        ? error as UpdateError
        : transportError,
    }),
  );
}

export const checkAppUpdate = () => atIpcBoundary(invoke<UpdateInfo | null>('check_app_update'), 'update_network');
export const downloadAppUpdate = () => atIpcBoundary(invoke<void>('download_app_update'), 'update_network');
export const installAppUpdate = () => atIpcBoundary(invoke<void>('install_app_update_and_restart'), 'update_install_failed');
export const getAppVersion = () => atIpcBoundary(
  import('@tauri-apps/api/app').then(({ getVersion }) => getVersion()), 'update_network',
);
export const listenToUpdateProgress = (onProgress: (progress: UpdateProgress) => void) => atIpcBoundary(
  listen<UpdateProgress>('app-update-progress', ({ payload }) => onProgress(payload), { target: 'main' }),
  'update_network',
);
