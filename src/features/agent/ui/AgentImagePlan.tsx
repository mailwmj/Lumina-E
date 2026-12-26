import { imageSale } from '@/features/managed/generationCredits';
import { CREDIT_BUTTON_CLASS, GenerationPrice, generationLabel } from '@/features/managed/GenerationPrice';
import { useTranslation } from 'react-i18next';

import { Check, ChevronDown, Pencil, Sparkles, X } from '@/components/ui/icons';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { canAddNodeToAgentChat } from '@/features/canvas/application/agentCanvasIndex';
import type { ImageModelDefinition } from '@/features/canvas/models/types';
import { useCanvasStore } from '@/stores/canvasStore';
import { MessageRefChips } from './AgentRefChips';

type GeneratePart = Extract<CanvasAgentUIMessage['parts'][number], { type: 'tool-generate_image' }>;
export type ApprovalResponse = { id: string; approved: boolean; reason?: string };

export interface PlanReview {
  imageModel: ImageModelDefinition | undefined;
  resolution: string;
  canRespond: boolean;
  editingId: string | null;
  onEdit: (approvalId: string) => void;
}

export const proposedImageCount = (count: number | undefined, requested: number | null) => requested === null ? 1 : count ?? 1;

export function AgentImagePlan({ part, interactive, stale, count, budgetNotice, review, onApproval, onLocate, revised }: {
  part: GeneratePart;
  interactive: boolean;
  stale: boolean;
  count: number;
  budgetNotice: string | null;
  review: PlanReview;
  onApproval: (response: ApprovalResponse) => void;
  onLocate: (nodeId: string) => void;
  revised: boolean;
}) {
  const { t } = useTranslation();
  const open = interactive && part.state === 'approval-requested';
  const missingReference = useCanvasStore((state) => open && part.input?.referenceNodeIds?.some(
    (id) => !state.nodes.some((node) => node.id === id && canAddNodeToAgentChat(node)),
  ));
  if (!part.approval || !part.input) return null;
  const { id, approved, reason } = part.approval;
  const { plan, prompt, aspectRatio, referenceNodeIds } = part.input;
  const refs = referenceNodeIds?.map(nodeId => ({ nodeId })) ?? [];
  const { imageModel, resolution, canRespond, editingId, onEdit } = review;
  if (!open) {
    const interrupted = stale && part.state === 'approval-responded';
    const state = reason || revised ? 'changes-requested' : approved && !interrupted ? 'approved'
      : !stale && part.state === 'approval-requested' ? 'submitting' : 'rejected';
    const status = state === 'changes-requested' ? t('agent.confirm.changesRequested')
      : state === 'submitting' ? t('agent.ask.submitting') : t(`agent.confirm.${state}`);
    const Icon = state === 'approved' ? Check : state === 'changes-requested' ? Pencil : X;
    return (
      <section data-proposal={id} data-state={state} className="space-y-1 text-xs leading-5 text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">{plan?.title ?? t('agent.confirm.title')}</span>
          <span className="shrink-0">· {status}</span>
        </div>
        {reason && <p className="whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm text-foreground">{reason}</p>}
      </section>
    );
  }

  const sale = imageSale(imageModel?.imagePrices, resolution, refs.length, count);
  const label = generationLabel(t, t('agent.confirm.generate'), sale);
  const blocked = missingReference ? t('agent.confirm.missingRef') : !imageModel ? t('agent.image.noImageModel')
    : refs.length && imageModel.supportsEdit === false ? t('node.imageEdit.editUnsupported')
    : imageModel.maxReferenceImages !== undefined && refs.length > imageModel.maxReferenceImages
      ? t('node.imageEdit.maxReferenceImagesExceeded', { max: imageModel.maxReferenceImages }) : null;
  const ratio = aspectRatio && imageModel?.aspectRatios.some((option) => option.value === aspectRatio)
    ? aspectRatio : !aspectRatio && refs.length ? t('agent.confirm.followRef') : imageModel?.defaultAspectRatio;
  const editing = editingId === id;
  const fullPrompt = <p className="whitespace-pre-wrap break-words text-[13px] leading-[1.65] text-foreground">{prompt}</p>;

  return (
    <section data-state="pending" data-proposal={id} className="min-w-0 space-y-3 rounded-2xl border border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] p-3.5 text-sm">
      <header className="flex items-start gap-2">
        <Sparkles className="mt-0.5 size-4 shrink-0 text-accent-ink" />
        <h3 className="min-w-0 flex-1 break-words font-semibold">{plan?.title ?? t('agent.confirm.title')}</h3>
        <span className="shrink-0 rounded-md bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent-ink">{t('agent.confirm.pending')}</span>
      </header>
      {refs.length > 0 && <MessageRefChips refs={refs} onLocate={onLocate} />}
      {plan ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px] leading-5">
          {(['preserve', 'changes', 'style'] as const).map((key) => plan[key] && (
            <div className="contents" key={key}>
              <dt className="text-muted-foreground">{t(`agent.confirm.${key}`)}</dt>
              <dd className="break-words">{plan[key]}</dd>
            </div>
          ))}
        </dl>
      ) : fullPrompt}
      <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
        {[t('agent.confirm.count', { count }), ratio, resolution].map((value) => value && (
          <span key={value} className="rounded-md bg-muted px-2 py-1">{value}</span>
        ))}
      </div>
      {plan && <details className="group">
        <summary className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          {t('agent.confirm.prompt')}<ChevronDown className="size-3.5 group-open:rotate-180" />
        </summary>
        <div className="mt-2">{fullPrompt}</div>
      </details>}
      {budgetNotice && <p className="text-xs leading-5 text-muted-foreground">{budgetNotice}</p>}
      {blocked && <p role="alert" className="text-xs leading-5 text-danger">{blocked}</p>}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-3 text-[13px] font-medium">
        <button type="button" disabled={!canRespond || !!blocked || editing}
          onClick={() => onApproval({ id, approved: true })}
          title={label} aria-label={label}
          className={`inline-flex items-center rounded-lg bg-accent px-4 py-2 text-accent-foreground hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50 ${sale === null ? '' : CREDIT_BUTTON_CLASS}`}>
          <GenerationPrice sale={sale}>{t('agent.confirm.generate')}</GenerationPrice>
        </button>
        <button type="button" onClick={() => onEdit(id)} className="rounded-lg border border-border px-2.5 py-2 hover:bg-muted">
          {t('agent.confirm.requestChanges')}
        </button>
        <button type="button" onClick={() => onApproval({ id, approved: false })}
          className="ml-auto rounded-lg px-1.5 py-2 text-muted-foreground hover:bg-muted hover:text-foreground">
          {t('agent.confirm.cancel')}
        </button>
      </div>
    </section>
  );
}
