import { useTranslation } from 'react-i18next';
import { UiButton } from '@/components/ui';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { isDesktop } from '@/platform/runtime';

export function ImageModelPlaceholder({ className }: { className: string }) {
  const { t } = useTranslation();
  // The first render precedes the catalog fetch. Even an empty response sets mode.
  const pending = useManagedCatalogStore(state => state.mode === null && !state.error);
  return (
    <UiButton variant="muted" size="sm" className={className} disabled>
      {t(!isDesktop() && pending ? 'modelParams.loadingModels' : 'modelParams.noImageModel')}
    </UiButton>
  );
}
