import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';

import { AgentActivity } from '@/components/beui/agents/agent-activity';
import type { AgentActivityStep } from '@/components/beui/agents/agent-activity/types';
import { ApprovalCard, type ApprovalCardAnswers } from '@/components/beui/agents/approval-card';
import { ReasoningText } from '@/components/beui/agents/loading-states';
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
import { AgentImageGrid } from './AgentImageGrid';
import { MessageRefChips } from './AgentRefChips';

type Part = CanvasAgentUIMessage['parts'][number];
type GeneratePart = Extract<Part, { type: 'tool-generate_image' }>;
type ApprovalResponse = { id: string; approved: boolean; reason?: string };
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

const proposedImageCount = (count: number | undefined, requestedImageCount: number | null) => requestedImageCount === null ? 1 : count ?? 1;

function ImageConfirmation({ part, interactive, stale, requestedImageCount, budgetNotice, onApproval }: {
  part: GeneratePart;
  interactive: boolean;
  stale: boolean;
  requestedImageCount: number | null;
  budgetNotice: string | null;
  onApproval: (response: ApprovalResponse) => void;
}) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState('');
  if (!part.approval || !part.input) return null;
  const { id, approved, reason } = part.approval;
  const open = interactive && part.state === 'approval-requested';
  const status = part.state === 'approval-requested' ? open ? 'pending' : stale ? 'rejected' : 'submitting'
    : approved ? (stale && part.state === 'approval-responded' ? 'rejected' : 'approved')
      : reason ? 'changes-requested' : 'rejected';
  return (
    <ApprovalCard
      title={t('agent.confirm.title')}
      description={<>
        {t('agent.confirm.count', { count: proposedImageCount(part.input.count, requestedImageCount) })}
        {open && budgetNotice ? <span className="block">{budgetNotice}</span> : null}
      </>}
      status={status}
      approveLabel={t('agent.confirm.generate')}
      onApprove={open ? () => onApproval({ id, approved: true }) : undefined}
      onReject={open ? () => onApproval({ id, approved: false }) : undefined}
      onRequestChanges={open && feedback.trim() ? () => onApproval({ id, approved: false, reason: feedback.trim() }) : undefined}
      labels={{
        reject: t('agent.confirm.cancel'),
        requestChanges: t('agent.confirm.requestChanges'),
        status: {
          pending: t('agent.confirm.pending'), submitting: t('agent.ask.submitting'),
          approved: t('agent.confirm.approved'), rejected: t('agent.confirm.rejected'),
          'changes-requested': t('agent.confirm.changesRequested'), answered: t('agent.ask.answered'),
          skipped: t('agent.ask.skipped'), cancelled: t('agent.ask.cancelled'),
        },
      }}
      result={reason}
    >
      <p className="mb-2 whitespace-pre-wrap break-words">{part.input.prompt}</p>
      {part.input.referenceNodeIds?.length ? <MessageRefChips refs={part.input.referenceNodeIds.map((nodeId) => ({ nodeId }))} /> : null}
      <textarea
        className="mt-2 w-full rounded-md border border-border bg-background px-2 py-1"
        aria-label={t('agent.confirm.feedback')}
        placeholder={t('agent.confirm.feedback')}
        value={feedback}
        disabled={!open}
        onChange={(event) => setFeedback(event.target.value)}
      />
    </ApprovalCard>
  );
}

export function AgentMessageParts({ message, streaming, interactive, requestedImageCount, remainingImages, onApproval, onAnswer, onLocate, onContinue }: {
  message: CanvasAgentUIMessage;
  /** This message is the one currently being generated. */
  streaming: boolean;
  /** The last message's pending cards can be resolved when the agent is idle. */
  interactive: boolean;
  requestedImageCount: number | null;
  remainingImages: number;
  onApproval: (response: ApprovalResponse) => void;
  onAnswer: (toolCallId: string, output: AskUserOutput) => void;
  onLocate: (nodeId: string) => void;
  onContinue: (nodeId: string, index: number) => void;
}) {
  const { t } = useTranslation();
  const toolParts = message.parts.filter(isToolPart);
  const awaitingAnswer = interactive && toolParts.some(isUnansweredQuestion);
  const images = useReadyImageCount(toolParts);
  const activityItems: AgentActivityStep[] = toolParts.map((part) => ({
    id: part.toolCallId,
    type: 'step',
    label: t(`agent.activity.${part.type.slice('tool-'.length)}`),
    status: interactive && (isUnansweredQuestion(part) || needsConfirmation(part)) ? 'pending'
      : streaming && isRunning(part) ? 'active' : 'complete',
  }));
  const stepStart = message.parts.map((part) => part.type).lastIndexOf('step-start');
  const step = message.parts.slice(stepStart + 1);
  const proposalCounts = (interactive ? step : []).flatMap((part) => (
    part.type === 'tool-generate_image' && (part.state === 'approval-requested' || (part.state === 'approval-responded' && part.approval.approved))
      ? [proposedImageCount(part.input.count, requestedImageCount)] : []
  ));
  const budgetNotice = proposalCounts.reduce((sum, count) => sum + count, 0) > remainingImages
    ? `${t('agent.confirm.remaining', { count: remainingImages })}${proposalCounts.length > 1 ? ` ${t('agent.confirm.allocationOrder')}` : ''}`
    : null;
  for (const part of streaming ? step : []) {
    if (part.type !== 'data-preparing-tool' || !part.data) continue;
    activityItems.push({ id: `input-${part.id}`, type: 'step', label: t(`agent.activity.${part.data}`), status: 'active' });
  }
  const working = activityItems.some((item) => item.status === 'active');
  const lastPart = message.parts[message.parts.length - 1];
  const thinking = streaming && (!lastPart || lastPart.type === 'reasoning' || lastPart.type === 'step-start');

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {activityItems.length ? (
        <AgentActivity
          items={activityItems}
          status={working ? 'working' : 'complete'}
          collapseOnComplete
          activeLabel={t('agent.activity.working')}
          summary={awaitingAnswer
            ? t('agent.activity.awaitingAnswer')
            : images
            ? t('agent.activity.summaryWithImages', { steps: activityItems.length, images })
            : t('agent.activity.summary', { count: activityItems.length })}
        />
      ) : null}
      {message.parts.map((part, index) => {
        const key = `${message.id}-${index}`;
        if (part.type === 'text' && part.text.trim()) {
          return (
            <StreamingResponse key={key} status={streaming && part.state === 'streaming' ? 'streaming' : 'complete'} contentClassName="text-sm leading-6">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{part.text}</ReactMarkdown>
            </StreamingResponse>
          );
        }
        if (part.type === 'tool-generate_image') {
          return (
            <div key={key} className="space-y-2">
              <ImageConfirmation part={part} interactive={interactive} stale={!interactive && !streaming} requestedImageCount={requestedImageCount} budgetNotice={budgetNotice} onApproval={onApproval} />
              {part.state === 'output-available' || (streaming && part.state === 'approval-responded' && part.approval.approved)
                ? <AgentImageGrid part={part as never} onLocate={onLocate} onContinue={onContinue} /> : null}
              {part.state === 'output-error' ? <p className="text-xs text-muted-foreground">{t('agent.image.failed')}</p> : null}
            </div>
          );
        }
        if (part.type === 'tool-ask_user' && (part.state === 'input-available' || part.state === 'output-available')) {
          return <AskUserCard key={key} part={part as ToolPart} draftKey={`${message.id}/${(part as ToolPart).toolCallId}`} interactive={interactive} stale={!interactive && !streaming} onAnswer={onAnswer} />;
        }
        return null;
      })}
      {thinking ? (
        <ReasoningText
          phrases={[t('agent.activity.thinking1'), t('agent.activity.thinking2'), t('agent.activity.thinking3')]}
          variant="cascade"
          className="text-sm"
        />
      ) : null}
    </div>
  );
}
