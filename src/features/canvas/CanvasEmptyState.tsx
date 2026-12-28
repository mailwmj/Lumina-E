import { useTranslation } from 'react-i18next';
import { isDesktop } from '@/platform/runtime';
import { Plus } from '@/components/ui/icons';
import { NodeFlowIllustration } from '@/components/ui/NodeFlowIllustration';
import { UiButton } from '@/components/ui';

interface CanvasEmptyStateProps {
  onAddNode: () => void;
}

export function CanvasEmptyState({ onAddNode }: CanvasEmptyStateProps) {
  const { t } = useTranslation();
  return (
    <div className="canvas-empty pointer-events-none absolute inset-0 flex items-center justify-center px-4 pb-16">
      <div className="flex max-w-md flex-col items-center text-balance text-center">
        <NodeFlowIllustration />
        {isDesktop() && <h2 className="mt-6 text-xl font-semibold leading-tight text-text-dark">{t('canvas.emptyHintTitle')}</h2>}
        {isDesktop() && <p className="mt-2 text-sm leading-normal text-text-muted">{t('canvas.emptyHintSubtitle')}</p>}
        <UiButton aria-haspopup={isDesktop() ? undefined : 'menu'} variant="primary" className="pointer-events-auto mt-6 gap-2" onClick={onAddNode}>
          <Plus className="h-4 w-4" />{t('canvas.addNode')}
        </UiButton>
        {isDesktop() && <p className="mt-4 text-xs leading-normal text-text-muted">{t('canvas.emptyGestureHint')}</p>}
      </div>
    </div>
  );
}
