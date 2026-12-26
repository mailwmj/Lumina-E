import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { CenterFocus, Image, LayoutGrid, RefreshCw, Video } from '@/components/ui/icons';
import { useWorkflowStatus } from '@/features/agent/application/useWorkflowStatus';
import type { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { findWorkflowVideo, selectWorkflowImage } from '@/features/canvas-agent/application/workflowSelection';
import { WorkflowContext } from '@/features/canvas-agent/hooks/workflowContext';
import { isExportImageNode, isExportVideoNode } from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { useCanvasStore } from '@/stores/canvasStore';
import { nodeThumbnail } from './agentDraftRefs';

type Receipt = Awaited<ReturnType<WorkflowRuns['status']>>;
type Step = Receipt['steps'][number];

function Result({ id, index, onLocate }: { id: string; index: number; onLocate: (id: string) => void }) {
  const { t } = useTranslation();
  const runs = useContext(WorkflowContext);
  const [failure, setFailure] = useState<string | null>(null);
  const node = useCanvasStore(state => state.nodes.find(item => item.id === id));
  const target = useCanvasStore(({ nodes, edges }) => isExportImageNode(node) ? findWorkflowVideo(id, nodes, edges) : undefined);
  const selected = useCanvasStore(({ edges }) => target?.data.workflowSelectedImageId === id
    && edges.some(edge => edge.source === id && edge.target === target.id));
  if (!isExportImageNode(node) && !isExportVideoNode(node)) return <span>{t('agent.image.missing')}</span>;
  const ready = !node.data.isGenerating && !node.data.generationError;
  const thumbnail = ready && isExportImageNode(node) && node.data.imageUrl ? nodeThumbnail(node) : null;
  const pick = () => {
    if (!target || !runs) return;
    try {
      runs.assertIdle([target.id]);
      selectWorkflowImage({ videoNodeId: target.id, imageNodeId: id });
      setFailure(null);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error.message === 'workflow_already_running') setFailure('agent.workflow.inProgress');
      else if (error.message.startsWith('workflow_candidate_')) setFailure('nodeToolbar.pickFailed');
      else throw error;
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button type="button" onClick={() => onLocate(id)} aria-label={t('agent.image.locateResult', { index })}
        className="relative flex min-h-8 items-center justify-center gap-1 overflow-hidden rounded-lg bg-muted p-1 hover:text-accent-ink">
        {thumbnail ? <>
          <img src={thumbnail} alt="" className="h-20 w-full rounded-md object-contain" />
          <span className="absolute left-1 top-1 rounded bg-black/60 px-1.5 text-white">{index}</span>
        </> : <><CenterFocus className="size-3.5" />{t('agent.image.locateResult', { index })}</>}
      </button>
      {thumbnail && target && (
        <button type="button" aria-pressed={selected} disabled={selected || !runs || !!target.data.isGenerating} onClick={pick}
          className="rounded-md py-1 font-medium hover:bg-muted aria-pressed:bg-accent/10 aria-pressed:text-accent-ink">
          {t(selected ? 'nodeToolbar.picked' : 'nodeToolbar.pick')}
        </button>
      )}
      {failure && !selected && <span role="alert" className="text-danger">{t(failure)}</span>}
    </div>
  );
}

function RunStep({ step, onLocate }: { step: Step; onLocate: (id: string) => void }) {
  const { t } = useTranslation();
  const name = useCanvasStore(({ nodes }) => {
    const node = nodes.find(n => n.id === step.nodeId);
    if (!node) return null;
    const group = nodes.find(n => n.id === node.parentId && n.data.workflowGroup);
    return resolveNodeDisplayName((group ?? node).type, (group ?? node).data);
  });
  const Icon = step.kind === 'image' ? Image : Video;
  const problem = ['blocked', 'interrupted', 'unknown', 'attention_required', 'failed'].includes(step.status);
  return (
    <li className="space-y-1.5 py-2">
      <div className="flex items-center gap-1.5">
        <button type="button" disabled={!name} onClick={() => onLocate(step.nodeId)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-accent-ink">
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">{name ?? t('agent.image.missing')} · {step.kind === 'image' ? t('agent.workflow.image') : t('agent.workflow.video')}</span>
        </button>
        <span className={problem ? 'text-danger' : 'text-muted-foreground'}>{t(`agent.workflow.status.${step.status}`)}</span>
      </div>
      {problem && <p className="leading-5 text-muted-foreground">{t(`agent.workflow.issue.${step.status}`)}</p>}
      {!!step.resultNodeIds.length && (
        <div className="grid grid-cols-2 gap-1.5">
          {step.resultNodeIds.map((id, i) => <Result key={id} id={id} index={i + 1} onLocate={onLocate} />)}
        </div>
      )}
    </li>
  );
}

export function AgentWorkflowRun({ receipt, onLocate, onLocateGroup }: {
  receipt: Receipt;
  onLocate: (id: string) => void;
  onLocateGroup: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const { receipt: live, failed, refreshing, refresh } = useWorkflowStatus(receipt.requestId);
  const { completed, total, steps } = live ?? receipt;
  const locate = () => onLocateGroup(steps.flatMap(step => [step.nodeId, ...step.resultNodeIds]));
  return (
    <section className="min-w-0 rounded-2xl border border-border px-3 py-2 text-xs">
      <header className="flex items-center justify-between gap-1.5">
        <p role="status" className="font-medium tabular-nums">
          {(!live || failed) && <span className="text-muted-foreground">{t('agent.workflow.snapshot')} · </span>}
          {total ? t('agent.workflow.progress', { completed, total }) : t('agent.workflow.status.unknown')}
        </p>
        {!!steps.length && <button type="button" className="flex shrink-0 items-center gap-1 rounded-md p-1 hover:bg-muted" onClick={locate}>
          <LayoutGrid className="size-3.5" />{t('agent.image.locateGroup')}
        </button>}
      </header>
      {failed && <p role="alert" className="my-1 leading-5 text-danger">{t('agent.workflow.refreshFailed')}</p>}
      {!steps.length && <p className="leading-5 text-muted-foreground">{t('agent.workflow.issue.unknown')}</p>}
      <ul className="ui-scrollbar-y max-h-[min(55vh,36rem)] divide-y divide-border overflow-y-auto">
        {steps.map(step => <RunStep key={step.nodeId} step={step} onLocate={onLocate} />)}
      </ul>
      {refresh && <button type="button" disabled={refreshing} onClick={refresh}
        className="flex items-center gap-1 rounded-md px-1 py-1.5 text-muted-foreground hover:bg-muted disabled:opacity-50">
        <RefreshCw className="size-3" />{t('agent.workflow.refresh')}
      </button>}
    </section>
  );
}
