import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { extractManagedError } from '@/commands/managed';
import { ImageGeneration } from '@/components/beui/agents/image-generation';
import { cn } from '@/components/beui/lib/utils';
import { AlertTriangle, CenterFocus, Check, ChevronDown, Copy, LayoutGrid, Maximize2, Pencil, RotateCcw, Undo2 } from '@/components/ui/icons';
import { readAgentImageState } from '@/features/agent/application/agentImageState';
import type { AgentImageResult, GenerateImageInput, GenerateImageOutput } from '@/features/agent/domain/agentTools';
import type { AgentImageState } from '@/features/agent/domain/types';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { isExportImageNode } from '@/features/canvas/domain/canvasNodes';
import { showErrorDialog } from '@/features/canvas/application/errorDialog';
import { ImageGenerationRunError } from '@/features/canvas/application/imageGenerationRun';
import { retryImageGenerationResult } from '@/features/canvas/application/imageGenerationRetry';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { useCanvasStore } from '@/stores/canvasStore';
import { nodeThumbnail, useAgentImageNodes } from './agentDraftRefs';

const RETRY_ERROR_KEYS: Record<string, string> = {
  MODEL_REQUIRED: 'node.imageEdit.modelRequired',
  EDIT_UNSUPPORTED: 'node.imageEdit.editUnsupported',
  TOO_MANY_REFERENCE_IMAGES: 'node.imageEdit.maxReferenceImagesExceeded',
  PROMPT_REQUIRED: 'node.imageEdit.promptRequired',
  REFERENCE_IMAGES_UNAVAILABLE: 'node.textGeneration.imageUnavailable',
  SOURCE_NODE_NOT_FOUND: 'node.imageNode.retrySourceMissing',
  ALREADY_RUNNING: 'node.imageNode.sourceBusy',
};

interface GenerateImagePart {
  state: string;
  input?: Partial<GenerateImageInput>;
  output?: GenerateImageOutput;
  stoppedWaiting?: boolean;
}

/** Cards read the result nodes' live state, so restarts, retries and manual edits show up here. */
export function AgentImageGrid({ part, onLocate, onLocateGroup, onContinue, onReusePrompt }: {
  part: GenerateImagePart;
  onLocate: (nodeId: string) => void;
  onLocateGroup: (nodeIds: string[]) => void;
  onContinue: (nodeId: string, index: number) => void;
  onReusePrompt: (prompt: string, referenceNodeIds: readonly string[]) => void;
}) {
  const { t } = useTranslation();
  const openImageViewer = useCanvasStore((state) => state.openImageViewer);
  const output = part.output;
  const nodes = useAgentImageNodes(output?.status === 'completed' ? output.results : []);
  const prompt = part.input?.prompt;
  const promptActions = prompt ? (
    <ImagePrompt prompt={prompt} onReuse={() => onReusePrompt(prompt, part.input?.referenceNodeIds ?? [])} />
  ) : null;

  if (output && output.status !== 'completed') {
    const managedOutputError = output.status === 'failed' ? extractManagedError(output.error) : null;
    const message = output.status === 'failed'
      ? (managedOutputError ? getManagedErrorMessage(t, managedOutputError) : output.error)
      : t(output.code === 'no_image_model' ? 'agent.image.noImageModel' : 'agent.image.refused');
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{message}</p>
        {promptActions}
      </div>
    );
  }

  const placeholders = Math.max(1, part.input?.count ?? 1);
  const cards = output
    ? output.results.map((result) => readAgentImageState(nodes, result.nodeId))
    : Array.from({ length: placeholders }, (_, index) => ({ nodeId: `pending-${index}`, status: 'generating' as const, error: undefined }));
  const groupIds = output ? cards.filter((card) => card.status !== 'missing').map((card) => card.nodeId) : [];
  const images = cards.flatMap(({ status, nodeId }) => {
    if (status !== 'ready') return [];
    const node = nodes.find((candidate) => candidate.id === nodeId);
    if (!isExportImageNode(node) || !node.data.imageUrl) return [];
    return [{ node, item: { nodeId, url: resolveImageDisplayUrl(node.data.imageUrl) } }];
  });

  const retry = async (nodeId: string) => {
    try {
      await retryImageGenerationResult(nodeId, { fallbackResultTitle: t('node.imageEdit.resultTitle'), fallbackErrorMessage: t('ai.error') });
    } catch (failure) {
      const managedError = extractManagedError(failure);
      if (managedError) {
        void showErrorDialog(getManagedErrorMessage(t, managedError), t('common.error'));
        return;
      }
      if (failure instanceof ImageGenerationRunError) {
        const message = failure.code === 'TOO_MANY_REFERENCE_IMAGES'
          ? t('node.imageEdit.maxReferenceImagesExceeded', { max: failure.meta?.maxReferenceImages ?? 0 })
          : t(RETRY_ERROR_KEYS[failure.code] ?? 'node.imageNode.retryUnavailable');
        void showErrorDialog(message, t('common.error'));
        return;
      }
      throw failure;
    }
  };

  return (
    <div className="w-full min-w-0 space-y-2">
      {cards.length > 1 && groupIds.length > 0 ? (
        <div className="flex items-center justify-between text-xs">
          <span className="tabular-nums text-muted-foreground">
            {t('agent.image.groupProgress', { ready: images.length, total: cards.length })}
          </span>
          <button type="button" onClick={() => onLocateGroup(groupIds)}
            className="flex items-center gap-1 rounded-md px-2 py-1 font-medium text-foreground hover:bg-muted">
            <LayoutGrid className="size-3.5" />
            {t('agent.image.locateGroup')}
          </button>
        </div>
      ) : null}
      <div className={cn('grid gap-2', cards.length === 1 ? 'grid-cols-1' : 'grid-cols-2')}>
        {cards.map((card, index) => {
          const image = images.find(({ node }) => node.id === card.nodeId);
          const number = { index: index + 1 };
          const aspectRatio = (image?.node.data.aspectRatio || part.input?.aspectRatio || '1:1').replace(':', ' / ');
          return (
            <div key={card.nodeId} className="relative min-w-0">
              {image ? (
                <>
                  <button
                    type="button"
                    aria-label={t('agent.image.preview', number)}
                    onClick={() => openImageViewer(image.item.url, images.map(({ item }) => item), card.nodeId)}
                    style={{ aspectRatio }}
                    className="group relative block max-h-[440px] w-full cursor-zoom-in overflow-hidden rounded-xl bg-muted"
                  >
                    <img src={nodeThumbnail(image.node)!} alt="" className="size-full object-contain" />
                    <span className="absolute bottom-2 right-2 rounded-md bg-black/55 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                      <Maximize2 className="size-3.5" />
                    </span>
                  </button>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-0.5 text-xs">
                    <button type="button" aria-label={t('agent.image.locateResult', number)} onClick={() => onLocate(card.nodeId)}
                      className="flex items-center gap-1 rounded-md px-1 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
                      <CenterFocus className="size-3.5" />
                      {t('agent.image.locate')}
                    </button>
                    <button type="button" aria-label={t('agent.image.editResult', number)} onClick={() => onContinue(card.nodeId, index)}
                      className="flex items-center gap-1 rounded-md px-1 py-1.5 font-medium text-foreground hover:bg-muted">
                      <Pencil className="size-3.5" />
                      {t('agent.image.continue')}
                    </button>
                  </div>
                </>
              ) : (
                <ImagePlaceholder
                  card={card}
                  resultStatus={part.stoppedWaiting ? 'stopped_waiting' : output?.results[index].status}
                  aspectRatio={aspectRatio}
                  onRetry={() => void retry(card.nodeId)}
                />
              )}
              <span aria-hidden="true" className="pointer-events-none absolute left-2 top-2 rounded-md bg-black/60 px-1.5 py-0.5 text-xs font-medium tabular-nums text-white">
                {index + 1}
              </span>
            </div>
          );
        })}
      </div>
      {promptActions}
    </div>
  );
}

function ImagePlaceholder({ card, resultStatus, aspectRatio, onRetry }: {
  card: AgentImageState;
  resultStatus: AgentImageResult['status'] | undefined;
  aspectRatio: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const waitStatus = card.status === 'generating' ? resultStatus : null;
  const statusText = waitStatus === 'stopped_waiting' ? t('agent.image.stoppedWaiting')
    : waitStatus === 'timeout' ? t('agent.image.timeout') : t(`agent.image.${card.status}`);
  return (
    <div className="relative">
      <ImageGeneration
        status={card.status === 'generating' ? 'generating' : 'error'}
        aspectRatio={aspectRatio}
        size="fluid"
        resolution=""
        showStatus={false}
        label={statusText}
        className="[&_[role=img]]:max-h-[440px] [&_[role=img]]:min-h-32"
      />
      <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-2 pb-2 pt-7 text-center text-xs text-muted-foreground">
        {card.status === 'failed' ? (
          <>
            <AlertTriangle className="size-4 shrink-0 text-destructive" />
            <span className="overflow-y-auto [overflow-wrap:anywhere]">{card.error || t('agent.image.failed')}</span>
            <button type="button" onClick={onRetry}
              className="flex items-center gap-1 rounded-md bg-background px-2 py-1 font-medium text-foreground hover:shadow-sm">
              <RotateCcw className="size-3" />
              {t('agent.image.retry')}
            </button>
          </>
        ) : statusText}
      </div>
    </div>
  );
}

function ImagePrompt({ prompt, onReuse }: { prompt: string; onReuse: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    if (!navigator.clipboard) {
      await showErrorDialog(t('generationRecord.copyFailed'), t('common.error'));
      return;
    }
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      await showErrorDialog(t('generationRecord.copyFailed'), t('common.error'), error.message);
    }
  };

  return (
    <div className="text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="mr-auto flex items-center gap-1 rounded-md px-1 py-1.5 hover:bg-muted hover:text-foreground">
          <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
          {t('agent.image.prompt')}
        </button>
        <button type="button" onClick={() => void copy()}
          className="flex items-center gap-1 rounded-md px-1 py-1.5 hover:bg-muted hover:text-foreground">
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? t('agent.image.copied') : t('agent.image.copyPrompt')}
        </button>
        <button type="button" onClick={onReuse}
          className="flex items-center gap-1 rounded-md px-1 py-1.5 hover:bg-muted hover:text-foreground">
          <Undo2 className="size-3" />
          {t('agent.image.reusePrompt')}
        </button>
      </div>
      {open ? <p className="mt-1 select-text whitespace-pre-wrap rounded-lg bg-muted p-2 leading-5 [overflow-wrap:anywhere]">{prompt}</p> : null}
    </div>
  );
}
