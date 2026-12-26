import { invoke, isTauri } from '@tauri-apps/api/core';

export interface ReceiptScope {
  userId: string;
  projectId: string;
  requestId: string;
}

// The standalone browser canvas has no desktop job gateway. Never switch stores on an IPC error.
async function browserKey(scope: ReceiptScope) {
  const bytes = new TextEncoder().encode(JSON.stringify([scope.userId, scope.projectId, scope.requestId]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'lumina.workflow.v2.' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function readReceipt(scope: ReceiptScope): Promise<string | null> {
  try {
    if (isTauri()) return await invoke<string | null>('workflow_read_receipt', { ...scope });
    return localStorage.getItem(await browserKey(scope));
  } catch (cause) {
    throw Object.assign(new Error('workflow_receipt_storage_failed'), { cause });
  }
}

export async function writeReceipt(scope: ReceiptScope, json: string, create: boolean): Promise<boolean> {
  try {
    if (isTauri()) {
      const written = await invoke<boolean>('workflow_write_receipt', { ...scope, json, create });
      if (written === true || (create && written === false)) return written;
      throw new Error('Receipt update failed');
    }
    const key = await browserKey(scope);
    const write = () => {
      const exists = localStorage.getItem(key) !== null;
      if (create && exists) return false;
      if (!create && !exists) throw new Error('Missing reservation');
      localStorage.setItem(key, json);
      return true;
    };
    return navigator.locks ? await navigator.locks.request(key, write) : write();
  } catch (cause) {
    throw Object.assign(new Error('workflow_receipt_storage_failed'), { cause });
  }
}
