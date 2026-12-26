import type { Chat } from '@ai-sdk/react';
import { useChat } from '@ai-sdk/react';
import { ChevronDown, Pencil } from '@/components/ui/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import { Message, MessageContent, MessageGroup } from '@/components/beui/agents/message';
import { MessageBubble, MessageBubbleContent } from '@/components/beui/agents/message-bubble';
import { MessageScroller } from '@/components/beui/agents/message-scroller';
import { cn } from '@/components/beui/lib/utils';
import { prepareAgentMessage, updateAgentThreadModels } from '@/features/agent/application/agentThreadActions';
import { pendingQuestionCallIds } from '@/features/agent/application/agentChatTransport';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { resolveTurnBudget, resolveTurnImageCount } from '@/features/agent/application/turnBudget';
import { ASK_USER_ANSWERED_IN_CHAT } from '@/features/agent/domain/agentTools';
import { AGENT_MAX_DRAFT_REFS, type AgentDraftRef } from '@/features/agent/domain/types';
import { extractAgentManagedError } from '@/features/agent/infrastructure/agentModelFactory';
import { useAgentSettingsStore } from '@/features/agent/stores/agentSettingsStore';
import { getAgentDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { canAddNodeToAgentChat } from '@/features/canvas/application/agentCanvasIndex';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import { listConfiguredImageModels, resolveImageModelResolution } from '@/features/canvas/models/availableModels';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { useCanvasStore } from '@/stores/canvasStore';
import { draftRefFromNode } from './agentDraftRefs';
import { AgentComposer } from './AgentComposer';
import { AgentMessageParts } from './AgentMessageParts';
import { resolveReview, waitingForImageResult, type ReviewChoice } from './agentReview';
import { AgentStarters } from './AgentStarters';
import { MessageRefChips, MessageRefText } from './AgentRefChips';
import { threadModelChoice } from './ModelPickers';
import { useAgentCanvasCamera } from './useAgentCanvasCamera';

function useMessageFocus(threadId: string): string | null {
  const focusRequest = useAgentUiStore((state) => state.focusRequest);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  useEffect(() => {
    if (!focusRequest || focusRequest.threadId !== threadId) return;
    const scrollTimer = window.setTimeout(() => {
      document.getElementById(focusRequest.messageId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightId(focusRequest.messageId);
    }, 320);
    const clearTimer = window.setTimeout(() => setHighlightId(null), 2000);
    return () => { window.clearTimeout(scrollTimer); window.clearTimeout(clearTimer); };
  }, [focusRequest, threadId]);
  return highlightId;
}

export function AgentConversation({ chat, thread }: { chat: Chat<CanvasAgentUIMessage>; thread: AgentThreadRecord }) {
  const { t } = useTranslation();
  const { messages, status, error, stop, addToolOutput, addToolApprovalResponse } = useChat({ chat });
  const textArea = useRef<HTMLTextAreaElement>(null);
  const viewport = useRef<HTMLElement>(null);
  const sending = useRef(false);
  const [preparing, setPreparing] = useState(false);
  const [following, setFollowing] = useState(true);
  const [target, setTarget] = useState<ReviewChoice | null>(null);
  const [reuse, setReuse] = useState<{ prompt: string; ids: readonly string[] } | null>(null);
  const draftRefs = useAgentUiStore((state) => getAgentDraft(state, thread.id).refs);
  const missingRef = useCanvasStore((state) => draftRefs.some((ref) => ref.nodeId !== null
    && !state.nodes.some((node) => node.id === ref.nodeId && canAddNodeToAgentChat(node))));
  const draftStarted = useAgentUiStore((state) => {
    const draft = getAgentDraft(state, thread.id);
    return !!(draft.text.trim() || draft.refs.length || draft.fileStatus === 'reading');
  });
  const highlightId = useMessageFocus(thread.id);
  const [sendError, setSendError] = useState<string | null>(null);
  const managedModels = useManagedCatalogStore((state) => state.models);
  const maxImagesPerTurn = useAgentSettingsStore((state) => state.maxImagesPerTurn);
  const choice = threadModelChoice(thread);
  const selectedTextModel = useMemo(
    () => (choice.llmModelId ? resolveTextModelSelection(managedModels, choice.llmModelId) : null),
    [choice.llmModelId, managedModels],
  );
  const imageModel = useMemo(() => listConfiguredImageModels({ managedModels }).find(
    (model) => model.id === choice.imageModelId,
  ), [choice.imageModelId, managedModels]);
  const resolution = imageModel ? resolveImageModelResolution(imageModel, choice.imageResolution).value : '';
  const vision = selectedTextModel?.supportsVision;
  const chatAvailable = !!selectedTextModel?.supportsTools;
  const lastMessage = messages[messages.length - 1];
  const latestWorkflowCalls = useMemo(() => {
    const latest = new Map<string, string>();
    for (const { parts } of messages) {
      for (const part of parts) {
        if ((part.type === 'tool-run_workflow' || part.type === 'tool-workflow_status') && part.state === 'output-available') {
          latest.set(part.output.requestId, part.toolCallId);
        }
      }
    }
    return latest;
  }, [messages]);
  const busy = status === 'submitted' || status === 'streaming';
  const { locate, revealGroup } = useAgentCanvasCamera(thread.id, busy, messages);
  const { proposal, pending, awaitingAnswer, needsTarget, newMessage, canReviseWithImages, workflowConflict }
    = resolveReview(busy ? undefined : lastMessage, target);
  const waitingForImages = busy && lastMessage?.parts.some(waitingForImageResult);
  const focus = () => textArea.current?.focus({ preventScroll: true });
  const chooseReview = (approvalId: string | null) => {
    setTarget({ messageId: lastMessage.id, approvalId });
    focus();
  };
  const insert = (text: string) => {
    const store = useAgentUiStore.getState();
    const current = getAgentDraft(store, thread.id).text;
    if (text) store.setDraftText(thread.id, current ? `${current}\n${text}` : text);
    setSendError(null);
    focus();
  };
  const restore = (prompt: string, ids: readonly string[]) => {
    const nodes = useCanvasStore.getState().nodes;
    const refs = ids.flatMap((id) => {
      const node = nodes.find(item => item.id === id);
      return node ? draftRefFromNode(node) ?? [] : [];
    });
    setReuse(null);
    if (refs.length !== ids.length) {
      setSendError(t('agent.confirm.missingRef'));
      return;
    }
    const store = useAgentUiStore.getState();
    store.clearDraft(thread.id);
    store.addDraftRefs(thread.id, refs);
    if (pending.length) chooseReview(null);
    insert(prompt);
  };
  const toLatest = () => {
    const element = viewport.current;
    if (element) element.scrollTop = element.scrollHeight;
    setFollowing(true);
  };

  const send = async (text: string, refs: AgentDraftRef[]): Promise<boolean> => {
    if (sending.current || !chatAvailable || busy || needsTarget || missingRef) return false;
    sending.current = true;
    setPreparing(true);
    setSendError(null);
    setReuse(null);
    try {
      if (proposal && !refs.length) {
        await addToolApprovalResponse({ id: proposal.approval.id, approved: false, reason: text });
        setTarget(null);
        toLatest();
        return true;
      }
      if (proposal && !canReviseWithImages) {
        setSendError(t('agent.confirm.multiRef'));
        return false;
      }
      const prepared = await prepareAgentMessage(thread.id, text, refs);
      if (proposal) prepared.metadata.revisionOf = proposal.toolCallId;
      // A reply while questions are open answers them; closing the call this way does not resume on its own.
      for (const toolCallId of pendingQuestionCallIds(chat.messages)) {
        await addToolOutput({ tool: 'ask_user', toolCallId, output: ASK_USER_ANSWERED_IN_CHAT });
      }
      // Not awaited: sendMessage resolves when the reply ends, the draft should clear now.
      void chat.sendMessage(prepared);
      setTarget(null);
      toLatest();
      return true;
    } catch (failure) {
      const managed = extractAgentManagedError(failure);
      setSendError(getManagedErrorMessage(t, managed));
      return false;
    } finally {
      sending.current = false;
      setPreparing(false);
    }
  };

  const continueFrom = (nodeId: string, index: number) => {
    const node = useCanvasStore.getState().nodes.find((item) => item.id === nodeId);
    const ref = node ? draftRefFromNode(node, t('agent.image.resultName', { index: index + 1 })) : null;
    if (!ref) {
      setSendError(t('agent.confirm.missingRef'));
      return;
    }
    const store = useAgentUiStore.getState();
    store.addDraftRefs(thread.id, [ref]);
    const { refs, text } = getAgentDraft(useAgentUiStore.getState(), thread.id);
    const indexInDraft = refs.findIndex((item) => item.nodeId === nodeId);
    if (indexInDraft < 0) {
      setSendError(t('agent.composer.refLimit', { count: AGENT_MAX_DRAFT_REFS }));
      return;
    }
    const mention = t('agent.composer.mention', { index: indexInDraft + 1 });
    insert(refs.length > 1 && !text.includes(mention) ? mention : '');
  };

  const requestedImageCount = resolveTurnImageCount(messages);
  const { limit, used } = resolveTurnBudget(messages, maxImagesPerTurn);
  const chatErrorNotice = error ? getManagedErrorMessage(t, extractAgentManagedError(error)) : null;
  const failure = missingRef ? t('agent.confirm.missingRef') : sendError ?? chatErrorNotice;
  const notice = failure
    ?? (!chatAvailable ? t('agent.panel.modelRequired') : vision === false ? t('agent.models.visionUnsupported') : null);
  const review = {
    imageModel, resolution, canRespond: chatAvailable && !preparing && !workflowConflict,
    editingId: draftStarted && proposal ? proposal.approval.id : null, onEdit: chooseReview,
  };

  return (
    <div className="flex h-full flex-col">
      <div className="relative min-h-0 flex-1">
        {messages.length === 0 ? (
          <AgentStarters threadId={thread.id} onInsert={insert} />
        ) : (
          <MessageScroller viewportRef={viewport} onFollowChange={setFollowing} label={t('agent.panel.transcript')} className="h-full" viewportClassName="ui-scrollbar-y px-4 py-4" busy={busy}>
            <MessageGroup spacing="default">
              {messages.map((message, index) => (message.role === 'user' ? (
                <Message key={message.id} id={message.id} from="user" animateIn>
                  <MessageContent className="items-end gap-1.5">
                    {message.metadata?.refs?.length ? <MessageRefChips refs={message.metadata.refs} onLocate={locate} /> : null}
                    <MessageBubble variant="soft">
                      <MessageBubbleContent>
                        <MessageRefText
                          text={message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')}
                          refs={message.metadata?.refs ?? []}
                        />
                      </MessageBubbleContent>
                    </MessageBubble>
                  </MessageContent>
                </Message>
              ) : (
                <Message
                  key={message.id}
                  id={message.id}
                  from="assistant"
                  className={cn('-mx-2 rounded-xl px-2 py-1 transition-colors duration-200', highlightId === message.id && 'bg-muted')}
                >
                  <MessageContent className="w-full gap-3">
                    <AgentMessageParts
                      message={message}
                      streaming={busy && message === lastMessage}
                      interactive={!busy && message === lastMessage}
                      requestedImageCount={message === lastMessage ? requestedImageCount : null}
                      remainingImages={Math.max(0, limit - used)}
                      latestWorkflowCalls={latestWorkflowCalls}
                      onApproval={(response) => {
                        if (!response.approved || !workflowConflict) void addToolApprovalResponse(response);
                      }}
                      onAnswer={(toolCallId, output) => void addToolOutput({ tool: 'ask_user', toolCallId, output })}
                      review={review}
                      revisedCallId={messages[index + 1]?.metadata?.revisionOf}
                      onReusePrompt={(prompt, ids) => draftStarted ? setReuse({ prompt, ids }) : restore(prompt, ids)}
                      onLocateGroup={revealGroup}
                      onLocate={locate}
                      onContinue={continueFrom}
                    />
                  </MessageContent>
                </Message>
              )))}
            </MessageGroup>
          </MessageScroller>
        )}
        {!following && (
          <button type="button" onClick={toLatest} aria-label={t('agent.panel.latest')}
            className="absolute bottom-2 left-1/2 grid size-8 -translate-x-1/2 place-items-center rounded-full border border-border bg-background shadow-md hover:bg-muted">
            <ChevronDown className="size-4" />
          </button>
        )}
      </div>
      {notice && (
        <p
          role={failure ? 'alert' : 'status'}
          className={cn('shrink-0 break-words px-4 pb-2 text-xs leading-normal', failure ? 'text-danger' : 'text-text-muted')}
        >
          {notice}
        </p>
      )}
      {reuse && (
        <div className="mx-3 flex items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs">
          <span className="flex-1">{t('agent.panel.replaceDraft')}</span>
          <button type="button" className="font-medium text-accent-ink" onClick={() => restore(reuse.prompt, reuse.ids)}>
            {t('agent.panel.replace')}
          </button>
          <button type="button" onClick={() => setReuse(null)}>{t('agent.confirm.cancel')}</button>
        </div>
      )}
      {waitingForImages && <p role="status" className="px-4 pb-1 text-xs text-text-muted">{t('agent.activity.wait')}</p>}
      {workflowConflict && <p role="status" className="px-4 pb-1 text-xs leading-5 text-text-muted">{t('agent.workflow.multiple')}</p>}
      {!!pending.length && !awaitingAnswer && (
        <div className="flex items-center gap-1.5 px-4 py-1.5 text-xs text-text-muted">
          <Pencil className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {proposal ? t('agent.confirm.editing', { title: proposal.type === 'tool-run_workflow'
              ? t('agent.workflow.title') : proposal.input.plan?.title ?? proposal.input.prompt })
              : t(needsTarget ? 'agent.confirm.chooseTarget' : 'agent.confirm.newNotice')}
          </span>
          <button type="button" className="shrink-0 font-medium text-foreground hover:underline"
            onClick={() => newMessage ? setTarget(null) : chooseReview(null)}>
            {t(newMessage ? 'agent.confirm.back' : 'agent.confirm.newMessage')}
          </button>
        </div>
      )}
      <AgentComposer
        textAreaRef={textArea}
        reviewing={!!proposal}
        waitingForImages={!!waitingForImages}
        sendDisabled={!chatAvailable || preparing || needsTarget || missingRef}
        thread={thread}
        busy={busy}
        awaitingAnswer={awaitingAnswer}
        onSend={send}
        onStop={() => void stop()}
        onModelChange={(next) => void updateAgentThreadModels(thread.id, next)}
      />
    </div>
  );
}
