// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { readReceipt, writeReceipt } from './workflowReceipts';

const scope = { userId: 'alpha', projectId: 'garden', requestId: 'private-client-value' };
const initial = JSON.stringify([{ nodeId: 'first', kind: 'image', status: 'waiting', resultNodeIds: [] }]);

afterEach(() => localStorage.clear());

it('reserves one owner per scope and reads the same receipt after session loss', async () => {
  expect(await readReceipt(scope)).toBeNull();
  const reservations = await Promise.all(Array.from({ length: 5 }, () => writeReceipt(scope, initial, true)));
  expect(reservations.filter(Boolean)).toHaveLength(1);
  const saved = initial.replace('waiting', 'submitted');
  await writeReceipt(scope, saved, false);
  sessionStorage.clear();
  expect(await readReceipt(scope)).toBe(saved);
  expect(await readReceipt({ ...scope, userId: 'beta' })).toBeNull();
  expect(await readReceipt({ ...scope, projectId: 'other' })).toBeNull();
  expect(localStorage.key(0)).not.toContain(scope.requestId);
  expect(localStorage.getItem(localStorage.key(0)!)).toBe(saved);
});

it('refuses orphan updates and never overwrites corrupt receipts on retry', async () => {
  await expect(writeReceipt(scope, initial, false)).rejects.toThrow('workflow_receipt_storage_failed');
  await writeReceipt(scope, initial, true);
  localStorage.setItem(localStorage.key(0)!, '{');
  expect(await writeReceipt(scope, initial, true)).toBe(false);
  expect(await readReceipt(scope)).toBe('{');
});
