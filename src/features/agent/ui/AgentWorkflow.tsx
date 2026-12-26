import { useTranslation } from 'react-i18next';

import { CenterFocus, Check, LayoutGrid } from '@/components/ui/icons';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import type { buildWorkflow } from '@/features/canvas-agent/application/workflowBuild';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { useCanvasStore } from '@/stores/canvasStore';
import type { ApprovalResponse, PlanReview } from './AgentImagePlan';
import { workflowErrorKey } from './agentReview';
import { AgentWorkflowApproval } from './AgentWorkflowApproval';
import { AgentWorkflowRun } from './AgentWorkflowRun';

type WorkflowPart = Extract<CanvasAgentUIMessage['parts'][number], {
  type: 'tool-build_workflow' | 'tool-run_workflow' | 'tool-workflow_status' | 'tool-select_workflow_image' | 'tool-update_workflow';
}>;
type Shot = Awaited<ReturnType<typeof buildWorkflow>>['shots'][number];

interface Navigation {
  onLocate: (id: string) => void;
  onLocateGroup: (ids: string[]) => void;
}

function ShotRow({ shot, onLocate, onLocateGroup }: Navigation & { shot: Shot }) {
  const { t } = useTranslation();
  const group = useCanvasStore(state => state.nodes.find(n => n.id === shot.groupId));
  const hasImage = useCanvasStore(state => state.nodes.some(n => n.id === shot.image?.nodeId));
  const hasVideo = useCanvasStore(state => state.nodes.some(n => n.id === shot.video?.nodeId));
  const name = group ? resolveNodeDisplayName(group.type, group.data) : shot.shotId;
  const targets = group ? [group.id] : [shot.image?.nodeId, shot.video?.nodeId].filter((id): id is string => !!id);
  return (
    <li className="flex items-center gap-1 py-1">
      <button type="button" disabled={!hasImage && !hasVideo} onClick={() => onLocateGroup(targets)}
        aria-label={t('agent.workflow.locate', { name })}
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left font-medium enabled:hover:underline">
        <CenterFocus className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate" title={name}>{name}</span>
      </button>
      {!hasImage && !hasVideo ? <span className="text-muted-foreground">{t('agent.image.missing')}</span>
        : (['image', 'video'] as const).map(kind => {
          const item = shot[kind];
          const label = kind === 'image' ? t('agent.workflow.image') : t('agent.workflow.video');
          return item && (
            <button key={kind} type="button" onClick={() => onLocate(item.nodeId)} disabled={kind === 'image' ? !hasImage : !hasVideo}
              aria-label={t('agent.workflow.locate', { name: name + ' · ' + label })}
              className="shrink-0 rounded-md bg-muted px-2 py-1 enabled:hover:text-accent-ink disabled:line-through disabled:opacity-50">
              {label}
            </button>
          );
        })}
    </li>
  );
}

export function AgentWorkflow({ part, onLocate, onLocateGroup, ...approval }: Navigation & {
  part: WorkflowPart;
  interactive: boolean;
  streaming: boolean;
  revised: boolean;
  review: PlanReview;
  remainingImages: number;
  onApproval: (response: ApprovalResponse) => void;
}) {
  const { t } = useTranslation();
  if (part.state === 'output-error') {
    return <p role="alert" className="text-xs leading-5 text-danger">{t(workflowErrorKey(part.errorText))}</p>;
  }
  if (part.type === 'tool-run_workflow' && part.state !== 'output-available') {
    return <AgentWorkflowApproval part={part} onLocate={onLocate} {...approval} />;
  }
  if (part.state !== 'output-available') return null;
  if (part.type === 'tool-update_workflow') {
    const { updatedNodeIds } = part.output;
    return (
      <button type="button" className="flex items-center gap-1.5 text-left text-xs hover:underline"
        onClick={() => updatedNodeIds.length === 1 ? onLocate(updatedNodeIds[0]) : onLocateGroup(updatedNodeIds)}>
        <CenterFocus className="size-3.5 shrink-0" />{t('agent.workflow.updated', { count: updatedNodeIds.length })}
      </button>
    );
  }
  if (part.type === 'tool-build_workflow') {
    const { shots } = part.output;
    return (
      <section className="min-w-0 rounded-2xl border border-border px-3 py-2.5 text-xs">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold">
          <LayoutGrid className="size-4 text-accent-ink" />
          {t('agent.workflow.built', { count: shots.length })}
        </h3>
        <p className="my-1 leading-5 text-muted-foreground">{t('agent.workflow.setup')}</p>
        <ul className="ui-scrollbar-y max-h-60 divide-y divide-border overflow-y-auto">
          {shots.map(shot => <ShotRow key={shot.groupId} shot={shot} onLocate={onLocate} onLocateGroup={onLocateGroup} />)}
        </ul>
      </section>
    );
  }
  if (part.type === 'tool-select_workflow_image') {
    return (
      <button type="button" onClick={() => onLocate(part.output.videoNodeId)} className="flex items-center gap-1.5 text-xs hover:underline">
        <Check className="size-3.5" />{t('agent.workflow.selected')}
      </button>
    );
  }
  return <AgentWorkflowRun receipt={part.output} onLocate={onLocate} onLocateGroup={onLocateGroup} />;
}
