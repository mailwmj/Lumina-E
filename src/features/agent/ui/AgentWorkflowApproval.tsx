import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CenterFocus, ChevronDown, Image, Play, Video } from '@/components/ui/icons';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { assertWorkflowReview, workflowReviewSchema, type WorkflowReviewItem } from '@/features/agent/application/workflowApproval';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useProjectStore } from '@/stores/projectStore';
import { useCanvasStore } from '@/stores/canvasStore';
import type { ApprovalResponse, PlanReview } from './AgentImagePlan';
import { workflowErrorKey } from './agentReview';
import { MessageRefChips } from './AgentRefChips';

type RunPart = Extract<CanvasAgentUIMessage['parts'][number], { type: 'tool-run_workflow' }>;
type RunInput = { nodeIds: string[]; review?: unknown; reviewError?: unknown };

function useReviewValidity(input: RunInput) {
  const review = useMemo(() => workflowReviewSchema.safeParse(input?.review).data, [input]);
  const [validity, setValidity] = useState<'checking' | 'valid' | 'stale'>('checking');
  useEffect(() => {
    if (!review) return;
    const { nodeIds } = input;
    let generation = 0;
    let timer: number;
    const validate = () => {
      const current = ++generation;
      setValidity('checking');
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void assertWorkflowReview(review, nodeIds).then(
          () => { if (generation === current) setValidity('valid'); },
          () => { if (generation === current) setValidity('stale'); },
        );
      }, 120);
    };
    validate();
    const offCanvas = useCanvasStore.subscribe((next, prev) => {
      if (next.nodes !== prev.nodes || next.edges !== prev.edges) validate();
    });
    const offCatalog = useManagedCatalogStore.subscribe((next, prev) => {
      if (next.models !== prev.models) validate();
    });
    const offScope = useManagedSessionStore.subscribe((next, prev) => {
      if (next.session !== prev.session || next.status !== prev.status) validate();
    });
    const offProject = useProjectStore.subscribe((next, prev) => {
      if (next.currentProjectId !== prev.currentProjectId) validate();
    });
    return () => {
      generation++;
      window.clearTimeout(timer);
      offCanvas();
      offCatalog();
      offScope();
      offProject();
    };
  }, [input, review]);
  return { plan: review, validity: review ? validity : 'stale' };
}

function ReviewItem({ item, onLocate }: { item: WorkflowReviewItem; onLocate: (id: string) => void }) {
  const { t } = useTranslation();
  const image = item.kind === 'image';
  const Icon = image ? Image : Video;
  const duration = item.duration ? t('agent.workflow.seconds', { seconds: item.duration }) : t('node.videoGen.fixed');
  return (
    <li className="min-w-0 space-y-1 py-2.5 text-xs">
      <button type="button" className="flex w-full items-center gap-1.5 text-left hover:text-accent-ink"
        onClick={() => onLocate(item.nodeId)} aria-label={t('agent.workflow.locate', { name: item.label })}>
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0">{image ? t('agent.workflow.image') : t('agent.workflow.video')}</span>
        <span className="min-w-0 flex-1 break-words text-[13px] font-medium">{item.label}</span>
        <CenterFocus className="size-3.5 shrink-0" />
      </button>
      <p className="break-words leading-5 text-muted-foreground" title={item.model}>
        {[item.modelName, item.aspectRatio === 'auto' ? t('agent.confirm.followRef') : item.aspectRatio, item.resolution, image ? t('agent.workflow.images', { count: item.count }) : duration,
          item.transparentBackground ? t('modelParams.transparentBackground') : null,
          item.inputMode === 'first-last' ? t('node.videoGen.firstLastMode') : null].filter(Boolean).join(' · ')}
      </p>
      {item.references.length > (item.dependency ? 1 : 0) && (
        <MessageRefChips refs={item.references.map(nodeId => ({ nodeId }))} pendingNodeId={item.dependency} onLocate={onLocate} />
      )}
      {item.dependency && <p className="leading-5 text-muted-foreground">{t('agent.workflow.dependency')}</p>}
      <details className="group">
        <summary className="flex cursor-pointer items-start gap-1 text-[13px] leading-5">
          <span className="line-clamp-2 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] group-open:line-clamp-none">{item.prompt}</span>
          <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground group-open:rotate-180" />
        </summary>
      </details>
      {item.referenceCostWarning && <p className="text-amber-500">{t('node.videoGen.referenceWarning')}</p>}
      {!image && <p className="font-medium">{item.estimate === null ? t('agent.workflow.unknownVideo')
        : t('node.videoGen.estimate', { amount: item.estimate })}</p>}
    </li>
  );
}

interface ApprovalProps {
  review: PlanReview;
  onLocate: (id: string) => void;
  remainingImages: number;
  onApproval: (response: ApprovalResponse) => void;
}

function PendingApproval({ id, input, onLocate, remainingImages, review, onApproval }: ApprovalProps & {
  id: string;
  input: RunInput;
}) {
  const { t } = useTranslation();
  const { plan, validity } = useReviewValidity(input);
  const overLimit = plan && plan.imageCount > remainingImages;
  const blocked = typeof input?.reviewError === 'string' ? t(workflowErrorKey(input.reviewError)) : validity === 'stale' ? t('agent.workflow.stale')
    : overLimit ? t('agent.confirm.remaining', { count: remainingImages }) + ' ' + t('agent.workflow.limit') : null;
  const videos = plan?.items.filter(item => item.kind === 'video') ?? [];
  const estimate = videos.reduce((sum, item) => sum + (item.estimate ?? 0), 0);

  return (
    <section data-state="pending" data-proposal={id} className="min-w-0 rounded-2xl border border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] p-3 text-xs">
      <header className="flex items-center justify-between gap-1.5">
        <h3 className="text-sm font-semibold">{t('agent.workflow.title')}</h3>
        <span className="rounded-md bg-accent/15 px-1.5 py-0.5 font-medium text-accent-ink">{t('agent.confirm.pending')}</span>
      </header>
      {plan && <>
        <ul className="ui-scrollbar-y my-2 max-h-[min(45vh,30rem)] divide-y divide-border overflow-y-auto border-y border-border">
          {plan.items.map(item => <ReviewItem key={item.nodeId} item={item} onLocate={onLocate} />)}
        </ul>
        <div className="space-y-1 leading-5">
          {videos.length > 1 && <p className="font-medium">{videos.some(item => item.estimate === null)
            ? t('agent.workflow.unknownVideo') : t('agent.workflow.videoCost', { amount: Number(estimate.toFixed(4)) })}</p>}
          {plan.imageCount > 0 && <p>{t('agent.workflow.imageCost', { count: plan.imageCount })}</p>}
        </div>
      </>}
      {blocked && <p role="alert" className="mt-2 leading-5 text-danger">{blocked}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[13px] font-medium">
        <button type="button" disabled={!review.canRespond || !!blocked || validity !== 'valid' || review.editingId === id}
          onClick={() => onApproval({ id, approved: true })}
          className="flex items-center gap-1 rounded-lg bg-accent px-3 py-2 text-accent-foreground hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50">
          <Play className="size-3.5" />{t('agent.workflow.run')}
        </button>
        <button type="button" onClick={() => review.onEdit(id)} className="rounded-lg border border-border px-2 py-2 hover:bg-muted">
          {t('agent.confirm.requestChanges')}
        </button>
        <button type="button" onClick={() => onApproval({ id, approved: false })} className="ml-auto rounded-lg px-1.5 py-2 text-muted-foreground hover:bg-muted">
          {t('agent.confirm.cancel')}
        </button>
      </div>
    </section>
  );
}

export function AgentWorkflowApproval({ part, interactive, streaming, revised, ...props }: ApprovalProps & {
  part: RunPart;
  interactive: boolean;
  streaming: boolean;
  revised: boolean;
}) {
  const { t } = useTranslation();
  if (!part.approval) return null;
  const { id, approved, reason } = part.approval;
  if (interactive && part.state === 'approval-requested') {
    return <PendingApproval id={id} input={part.input as RunInput} {...props} />;
  }
  const status = revised || reason ? t('agent.confirm.changesRequested') : approved ? t('agent.confirm.approved')
    : streaming && part.state === 'approval-requested' ? t('agent.ask.submitting') : t('agent.confirm.rejected');
  return (
    <section data-proposal={id} className="space-y-1 text-xs leading-5 text-muted-foreground">
      <p>{t('agent.workflow.title')} · {status}</p>
      {reason && <p className="whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm text-foreground">{reason}</p>}
    </section>
  );
}
