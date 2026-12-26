import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';

import { AgentActivity } from '@/components/beui/agents/agent-activity';
import type { AgentActivityStep } from '@/components/beui/agents/agent-activity/types';
import { ApprovalCard, type ApprovalCardAnswers } from '@/components/beui/agents/approval-card';
import { ThinkingShimmer } from '@/components/beui/agents/loading-states';
import { StreamingResponse } from '@/components/beui/agents/streaming-response';
import { readAgentImageState } from '@/features/agent/application/agentImageState';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import {
  ASK_USER_ANSWERED_IN_CHAT,
  ASK_USER_CANCELLED,
  ASK_USER_UNANSWERED,
  askUserClosedStatus,
  isAskUserAnswers,
  type AskUserAnswers,
  type AskUserInput,
  type AskUserOutput,
  type GenerateImageOutput,
} from '@/features/agent/domain/agentTools';
import { type AgentQuestionDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { waitingForImageResult, workflowErrorKey } from './agentReview';
import { AgentImageGrid } from './AgentImageGrid';
import { AgentImagePlan, proposedImageCount, type ApprovalResponse, type PlanReview } from './AgentImagePlan';
import { AgentWorkflow } from './AgentWorkflow';

type Part = CanvasAgentUIMessage['parts'][number];
type ToolPart = Part & { type: `tool-${string}`; toolCallId: string; state: string; input?: unknown; output?: unknown };

const isToolPart = (part: Part): part is ToolPart => part.type.startsWith('tool-');
const isRunning = (part: ToolPart) => part.state === 'input-streaming' || part.state === 'input-available';
const isUnansweredQuestion = (part: ToolPart) => part.type === 'tool-ask_user' && part.state === 'input-available';
const needsConfirmation = (part: ToolPart) => part.state === 'approval-requested';

/** Counts results that are on the canvas now, so failures and later retries are reflected. */
function useReadyImageCount(parts: ToolPart[]): number {
  const nodeIds = parts.flatMap((part) => {
    const output = part.type === 'tool-generate_image' ? part.output as GenerateImageOutput | undefined : undefined;
    return output?.status === 'completed' ? output.results.map((result) => result.nodeId) : [];
  });
  return useCanvasStore((state) => nodeIds.filter((nodeId) => readAgentImageState(state.nodes, nodeId).status === 'ready').length);
}

const NO_ANSWERS: AskUserAnswers = {};
const hasAnswer = (answer: AskUserAnswers[string] | undefined) => Boolean(answer?.selected.length || answer?.custom?.trim());

function AskUserCard({ part, draftKey, interactive, stale, onAnswer }: {
  part: ToolPart;
  draftKey: string;
  interactive: boolean;
  /** The conversation moved on without an answer. */
  stale: boolean;
  onAnswer: (toolCallId: string, output: AskUserOutput) => void;
}) {
  const { t } = useTranslation();
  const draft = useAgentUiStore((state) => state.questionDrafts[draftKey]);
  const input = part.input as AskUserInput | undefined;
  if (!input?.questions?.length) return null;
  const done = part.state === 'output-available';
  const answers = done && isAskUserAnswers(part.output) ? part.output : undefined;
  const closed = done ? askUserClosedStatus(part.output) : null;
  const open = interactive && !answers && !closed;
  const summary = answers
    ? input.questions.flatMap((question) => {
      const answer = answers[question.id];
      if (answer?.delegated) return [t('agent.ask.delegate')];
      const labels = (answer?.selected ?? []).map((value) => question.options?.find((option) => option.value === value)?.label ?? value);
      return [...labels, ...(answer?.custom ? [answer.custom] : [])];
    }).join(' · ')
    : closed === ASK_USER_ANSWERED_IN_CHAT.status ? t('agent.ask.answeredInChat') : undefined;

  const saveDraft = (next: Partial<AgentQuestionDraft>) => {
    const { questionDrafts, setQuestionDraft } = useAgentUiStore.getState();
    setQuestionDraft(draftKey, { ...(questionDrafts[draftKey] ?? { answers: NO_ANSWERS, step: 0 }), ...next });
  };
  const resolve = (output: AskUserOutput) => {
    useAgentUiStore.getState().clearQuestionDraft(draftKey);
    onAnswer(part.toolCallId, output);
  };
  const delegate = (current: ApprovalCardAnswers) => resolve(Object.fromEntries(input.questions.map((question) => {
    const answer = current[question.id];
    return [question.id, answer && hasAnswer(answer) ? answer : { selected: [], delegated: true }];
  })));

  return (
    <ApprovalCard
      title={t('agent.ask.title')}
      // Free text is always offered, whatever the model asked for.
      questions={input.questions.map((question) => ({ ...question, allowCustom: true }))}
      status={answers || closed === ASK_USER_ANSWERED_IN_CHAT.status
        ? 'answered'
        : closed === ASK_USER_CANCELLED.status ? 'cancelled'
          : stale || closed === ASK_USER_UNANSWERED.status ? 'skipped' : open ? 'pending' : 'submitting'}
      answers={draft?.answers ?? NO_ANSWERS}
      onAnswersChange={(next) => saveDraft({ answers: next })}
      step={draft?.step ?? 0}
      onStepChange={(step) => saveDraft({ step })}
      onSubmit={open ? resolve : undefined}
      onDelegate={open ? delegate : undefined}
      onDismiss={open ? () => resolve(ASK_USER_CANCELLED) : undefined}
      submitLabel={t('agent.ask.submit')}
      result={summary}
      labels={{
        status: {
          pending: t('agent.ask.pending'),
          submitting: t('agent.ask.submitting'),
          answered: t('agent.ask.answered'),
          approved: t('agent.ask.answered'),
          rejected: t('agent.ask.answered'),
          'changes-requested': t('agent.ask.answered'),
          skipped: t('agent.ask.skipped'),
          cancelled: t('agent.ask.cancelled'),
        },
        dismiss: t('agent.ask.cancel'),
        previousQuestion: t('agent.ask.previous'),
        nextQuestion: t('agent.ask.next'),
        customOption: t('agent.ask.customOption'),
        delegate: t('agent.ask.delegate'),
        customPlaceholder: t('agent.ask.customPlaceholder'),
      }}
    />
  );
}

export function AgentMessageParts({
  message, streaming, interactive, requestedImageCount, remainingImages, review, revisedCallId, latestWorkflowCalls,
  onApproval, onAnswer, onLocate, onLocateGroup, onContinue, onReusePrompt,
}: {
  message: CanvasAgentUIMessage;
  /** This message is the one currently being generated. */
  streaming: boolean;
  /** The last message's pending cards can be resolved when the agent is idle. */
  interactive: boolean;
  requestedImageCount: number | null;
  remainingImages: number;
  latestWorkflowCalls?: ReadonlyMap<string, string>;
  review: PlanReview;
  revisedCallId: string | undefined;
  onLocateGroup: (ids: string[]) => void;
  onReusePrompt: (prompt: string, referenceNodeIds: readonly string[]) => void;
  onApproval: (response: ApprovalResponse) => void;
  onAnswer: (toolCallId: string, output: AskUserOutput) => void;
  onLocate: (nodeId: string) => void;
  onContinue: (nodeId: string, index: number) => void;
}) {
  const { t } = useTranslation();
  const toolParts = message.parts.filter(isToolPart);
  const awaitingAnswer = interactive && toolParts.some(isUnansweredQuestion);
  const awaitingApproval = interactive && toolParts.some(needsConfirmation);
  const generating = streaming && message.parts.some(waitingForImageResult);
  const images = useReadyImageCount(toolParts);
  const activityItems: AgentActivityStep[] = toolParts.map((part) => ({
    id: part.toolCallId,
    type: 'step',
    label: t(`agent.activity.${part.type.slice('tool-'.length)}`),
    status: interactive && (isUnansweredQuestion(part) || needsConfirmation(part)) ? 'pending'
      : streaming && (isRunning(part) || waitingForImageResult(part)) ? 'active' : 'complete',
  }));
  const stepStart = message.parts.map((part) => part.type).lastIndexOf('step-start');
  const step = message.parts.slice(stepStart + 1);
  let reserved = 0;
  const proposalCounts: number[] = [];
  for (const part of interactive ? step : []) {
    if (part.type !== 'tool-generate_image' && part.type !== 'tool-run_workflow') continue;
    if (part.state !== 'approval-requested' && !(part.state === 'approval-responded' && part.approval.approved)) continue;
    const count = part.type === 'tool-generate_image' ? proposedImageCount(part.input.count, requestedImageCount)
      : (part.input as { review?: { imageCount: unknown } })?.review?.imageCount;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) continue;
    if (part.state === 'approval-responded') reserved += count;
    proposalCounts.push(count);
  }
  const budgetNotice = proposalCounts.reduce((sum, count) => sum + count, 0) > remainingImages
    ? `${t('agent.confirm.remaining', { count: remainingImages })}${proposalCounts.length > 1 ? ` ${t('agent.confirm.allocationOrder')}` : ''}`
    : null;
  for (const part of streaming ? step : []) {
    if (part.type !== 'data-preparing-tool' || !part.data) continue;
    activityItems.push({ id: `input-${part.id}`, type: 'step', label: t(`agent.activity.${part.data}`), status: 'active' });
  }
  const working = activityItems.some((item) => item.status === 'active');
  const lastPart = message.parts[message.parts.length - 1];
  const thinking = streaming && !working && (!lastPart || lastPart.type === 'reasoning' || lastPart.type === 'step-start');

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {activityItems.length && !(activityItems.length === 1 && toolParts[0]
        && ['tool-generate_image', 'tool-run_workflow', 'tool-build_workflow', 'tool-workflow_status'].includes(toolParts[0].type)
        && !isRunning(toolParts[0])) ? (
        <AgentActivity
          items={activityItems}
          status={working ? 'working' : 'complete'}
          collapseOnComplete
          activeLabel={t(generating ? 'agent.image.generating' : 'agent.activity.working')}
          summary={awaitingAnswer
            ? t('agent.activity.awaitingAnswer')
            : awaitingApproval ? t('agent.confirm.pending')
            : images
            ? t('agent.activity.summaryWithImages', { steps: activityItems.length, images })
            : t('agent.activity.summary', { count: activityItems.length })}
        />
      ) : null}
      {message.parts.map((part, index) => {
        const key = `${message.id}-${index}`;
        const active = interactive && index > stepStart;
        if (part.type === 'text' && part.text.trim()) {
          return (
            <StreamingResponse key={key} status={streaming && part.state === 'streaming' ? 'streaming' : 'complete'} contentClassName="text-sm leading-6">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{part.text}</ReactMarkdown>
            </StreamingResponse>
          );
        }
        if (part.type === 'tool-build_workflow' || part.type === 'tool-run_workflow' || part.type === 'tool-update_workflow'
          || part.type === 'tool-workflow_status' || part.type === 'tool-select_workflow_image') {
          if ((part.type === 'tool-run_workflow' || part.type === 'tool-workflow_status') && part.state === 'output-available'
            && latestWorkflowCalls && latestWorkflowCalls.get(part.output.requestId) !== part.toolCallId) {
            return <p key={key} className="text-xs text-muted-foreground">
              {t('agent.workflow.snapshot')} · {t('agent.workflow.progress', { completed: part.output.completed, total: part.output.total })}
            </p>;
          }
          return (
            <AgentWorkflow key={key} part={part} interactive={active} streaming={streaming}
              revised={revisedCallId === part.toolCallId} review={review} remainingImages={Math.max(0, remainingImages - reserved)}
              onApproval={onApproval} onLocate={onLocate} onLocateGroup={onLocateGroup} />
          );
        }
        if ((part.type === 'tool-list_models' || part.type === 'tool-get_workflow_context') && part.state === 'output-error') {
          return <p key={key} role="alert" className="text-xs text-danger">{t(workflowErrorKey(part.errorText))}</p>;
        }
        if (part.type === 'tool-generate_image') {
          return (
            <div key={key} className="space-y-2">
              <AgentImagePlan
                part={part} interactive={active} stale={!active && !streaming}
                count={proposedImageCount(part.input?.count, requestedImageCount)}
                revised={revisedCallId === part.toolCallId} budgetNotice={budgetNotice} review={review}
                onApproval={onApproval} onLocate={onLocate}
              />
              {part.state === 'output-available' || (streaming && part.state === 'approval-responded' && part.approval.approved)
                ? <AgentImageGrid
                  part={part.state === 'output-available' ? { ...part, stoppedWaiting: !streaming && part.preliminary } : {
                    state: part.state, input: { ...part.input, count: proposedImageCount(part.input.count, requestedImageCount) },
                  }}
                  onLocate={onLocate} onLocateGroup={onLocateGroup} onContinue={onContinue} onReusePrompt={onReusePrompt}
                /> : null}
              {part.state === 'output-error' ? <p className="text-xs text-muted-foreground">{t('agent.image.failed')}</p> : null}
            </div>
          );
        }
        if (part.type === 'tool-ask_user' && (part.state === 'input-available' || part.state === 'output-available')) {
          return <AskUserCard key={key} part={part as ToolPart} draftKey={`${message.id}/${(part as ToolPart).toolCallId}`} interactive={interactive} stale={!interactive && !streaming} onAnswer={onAnswer} />;
        }
        return null;
      })}
      {thinking && <ThinkingShimmer>{t('agent.activity.thinking')}</ThinkingShimmer>}
    </div>
  );
}
