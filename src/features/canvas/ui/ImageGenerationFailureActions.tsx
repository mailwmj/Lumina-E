import { useReactFlow } from '@xyflow/react';
import { isDesktop } from '@/platform/runtime';
import { locateReferencedNode } from '../application/referencedNodeLocation';
import { isStoryboardGenNode } from '../domain/canvasNodes';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiTooltip } from '@/components/ui';
import { RefreshCw } from '@/components/ui/icons';
import { useCanvasStore } from '@/stores/canvasStore';
import { findImageGenerationSource, retryImageGenerationResult } from '../application/imageGenerationRetry';
import { isImageGenerationOutput } from '../application/imageOutputBatch';
import { ImageGenerationRunError } from '../application/imageGenerationRun';
import { showErrorDialog } from '../application/errorDialog';
import { buildGenerationErrorReport } from '../application/generationErrorReport';
import type { ExportImageNodeData } from '../domain/canvasNodes';

export interface GenerationFailureDataLike {
  generationError?: string | null;
  generationErrorCode?: string | null;
  generationErrorRetryable?: boolean | null;
  generationErrorDetails?: string | null;
  generationDebugContext?: unknown;
}

export interface ImageGenerationFailureActionsProps {
  id: string;
  data: ExportImageNodeData | GenerationFailureDataLike;
  onRetry?: () => Promise<void>;
  canRetry?: boolean;
  retryDisabled?: boolean;
  retryTooltip?: string;
}

// Storyboards generate from the current frame drafts. Return to the original
// editor so the user can review the frames and price before submitting again.
function ReturnToGenerator({ id, imageSource }: { id: string; imageSource?: string | null }) {
  const { t } = useTranslation();
  const flow = useReactFlow();
  const storyboard = useCanvasStore(({ edges, nodes }) => edges.find(edge =>
    edge.target === id && nodes.some(node => node.id === edge.source && isStoryboardGenNode(node))
  )?.source);
  const source = imageSource ?? storyboard;
  if (!source) return null;
  return (
    <UiButton type="button" size="sm" onClick={async event => {
      event.stopPropagation();
      await locateReferencedNode(source, { ...flow, setSelectedNode: useCanvasStore.getState().setSelectedNode });
      document.getElementById(`${imageSource ? 'image' : 'storyboard'}-generate-${source}`)?.focus({ preventScroll: true });
    }}>
      {imageSource ? t('studio.returnToGenerator') : t('studio.retryStoryboard')}
    </UiButton>
  );
}

export function ImageGenerationFailureActions({
  id,
  data,
  onRetry,
  canRetry: canRetryProp,
  retryDisabled: retryDisabledProp,
  retryTooltip: retryTooltipProp,
}: ImageGenerationFailureActionsProps) {
  const { t } = useTranslation();
  const sourceNodeId = useCanvasStore((state) => findImageGenerationSource(id, state.nodes, state.edges));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const retry = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setError(null);
    try {
      if (onRetry) {
        await onRetry();
        return;
      }
      await retryImageGenerationResult(id, {
        fallbackResultTitle: t('node.imageEdit.resultTitle'),
        fallbackErrorMessage: t('ai.error'),
      });
    } catch (failure) {
      if (onRetry) {
        setError(failure instanceof Error && failure.message.trim() ? failure.message : t('node.imageNode.retryUnavailable'));
        return;
      }
      const code = failure instanceof ImageGenerationRunError ? failure.code : null;
      const key = code === 'MODEL_REQUIRED' ? 'node.imageEdit.modelRequired'
        : code === 'EDIT_UNSUPPORTED' ? 'node.imageEdit.editUnsupported'
        : code === 'TOO_MANY_REFERENCE_IMAGES' ? 'node.imageEdit.maxReferenceImagesExceeded'
        : code === 'PROMPT_REQUIRED' ? 'node.imageEdit.promptRequired'
        : code === 'REFERENCE_IMAGES_UNAVAILABLE' ? 'node.textGeneration.imageUnavailable'
        : code === 'SOURCE_NODE_NOT_FOUND' ? 'node.imageNode.retrySourceMissing'
        : code === 'ALREADY_RUNNING' ? 'node.imageNode.sourceBusy'
        : 'node.imageNode.retryUnavailable';
      const message = code === 'TOO_MANY_REFERENCE_IMAGES'
        ? t('node.imageEdit.maxReferenceImagesExceeded', {
          max: (failure instanceof ImageGenerationRunError ? failure.meta?.maxReferenceImages : undefined) ?? 0,
        })
        : t(key);
      if (code === 'MODEL_REQUIRED' || !code) {
        void showErrorDialog(message, t('common.error'));
      } else {
        setError(message);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if ('liveBilling' in data && data.liveBilling) {
    return data.liveBilling === 'uncharged' && data.generationErrorRetryable
      ? <div className="nodrag"><ReturnToGenerator id={id} imageSource={sourceNodeId} /></div> : null;
  }
  const canRetry = canRetryProp ?? (isImageGenerationOutput(data as ExportImageNodeData) && data.generationErrorRetryable !== false);
  const retryDisabled = retryDisabledProp ?? !sourceNodeId;
  const retryTooltip = retryTooltipProp ?? (!sourceNodeId ? t('node.imageNode.retrySourceMissing') : t('node.imageNode.retry'));

  return (
    <>
      <div className="nodrag nowheel flex gap-2">
        {!isDesktop() && 'resultKind' in data && data.resultKind === 'storyboardGenOutput'
          && data.generationErrorRetryable !== false && <ReturnToGenerator id={id} />}
        {canRetry && <UiTooltip content={retryTooltip}>
          <span>
            <UiButton
              type="button" size="sm" variant="muted"
              className="gap-1.5"
              disabled={retryDisabled || isSubmitting}
              onClick={(event) => { event.stopPropagation(); void retry(); }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {t('node.imageNode.retry')}
            </UiButton>
          </span>
        </UiTooltip>}
        <UiButton
          type="button" size="sm" variant="muted"
          onClick={(event) => {
            event.stopPropagation();
            const errorMessage = typeof data.generationError === 'string' ? data.generationError : t('ai.error');
            const errorCode = typeof data.generationErrorCode === 'string' && data.generationErrorCode.trim()
              ? data.generationErrorCode.trim()
              : undefined;
            const details = errorCode ?? (typeof data.generationErrorDetails === 'string' ? data.generationErrorDetails : undefined);
            void showErrorDialog(errorMessage, t('common.error'), details, buildGenerationErrorReport({
              errorMessage, errorCode, errorDetails: details, context: data.generationDebugContext,
            }));
          }}
        >
          {t('node.imageNode.errorDetails')}
        </UiButton>
      </div>
      {error && <span role="alert" className="text-center text-[11px] text-red-300">{error}</span>}
    </>
  );
}
