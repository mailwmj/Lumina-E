import type { TFunction } from 'i18next';
import { extractManagedError } from '@/commands/managed';

export function getManagedErrorMessage(t: TFunction, error: unknown): string {
  const managed = extractManagedError(error);
  if (!managed) {
    return t('managed.error.unknown');
  }
  return t(`managed.error.${managed.code}`);
}
