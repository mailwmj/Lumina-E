import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Zap } from '@/components/ui/icons';
import { credits } from './generationCredits';

export const CREDIT_BUTTON_CLASS = '!rounded-full enabled:!bg-primary enabled:!text-primary-foreground';

export function generationLabel(t: TFunction, action: string, sale: number | null) {
  return sale === null ? action : action + ' · ' + t('credits.estimate', { amount: credits(sale) });
}

export function GenerationPrice({ sale, children }: { sale: number | null; children: ReactNode }) {
  if (sale === null) return children;
  return <span className="inline-flex items-center gap-1 tabular-nums">
    <Zap aria-hidden="true" className="size-3.5 fill-current" />{credits(sale)}
  </span>;
}
