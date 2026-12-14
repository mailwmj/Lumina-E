import type { Chat } from '@ai-sdk/react';
import { useChat } from '@ai-sdk/react';
import { ArrowRight, Sparkles } from '@/components/ui/icons';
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
import { collectAgentNodeIds } from '@/features/agent/application/referenceContext';
import type { AgentDraftRef } from '@/features/agent/domain/types';
import { extractAgentManagedError } from '@/features/agent/infrastructure/agentModelFactory';
import { useAgentSettingsStore } from '@/features/agent/stores/agentSettingsStore';
import { useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { useCanvasStore } from '@/stores/canvasStore';
import { draftRefFromNode } from './agentDraftRefs';
import { AgentComposer } from './AgentComposer';
import { AgentMessageParts } from './AgentMessageParts';
import { MessageRefChips } from './AgentRefChips';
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

/** Frames result nodes on the canvas as they appear during this session (not on reload). */
function useRevealNewResults(messages: CanvasAgentUIMessage[], reveal: (nodeIds: string[]) => void) {
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    const ids = collectAgentNodeIds(messages);
    if (!seen.current) {
      seen.current = new Set(ids);
      return;
    }
    const fresh = ids.filter((id) => !seen.current!.has(id));
    fresh.forEach((id) => seen.current!.add(id));
    if (fresh.length) reveal(fresh);
  }, [messages, reveal]);
}

function EmptyState({ onPick }: { onPick: (text: string) => void }) {
  const { t } = useTranslation();
  const prompts = [t('agent.empty.prompt1'), t('agent.empty.prompt2'), t('agent.empty.prompt3')];
  return (
    <div className="ui-scrollbar flex h-full flex-col overflow-y-auto p-4">
      <div className="mx-auto my-auto w-full max-w-sm">
        <h2 className="mb-3 flex items-center gap-2 px-1 text-sm font-medium text-text-muted">
          <Sparkles className="h-4 w-4 text-accent-ink" />
          {t('agent.empty.suggestions')}
        </h2>
        <div className="flex flex-col gap-2">
          {prompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => onPick(prompt)}
              className="group flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-3 text-left text-sm leading-normal text-foreground transition-colors hover:bg-muted"
            >
              {prompt}
              <ArrowRight className="h-4 w-4 shrink-0 text-text-muted transition-transform group-hover:translate-x-1" />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function AgentConversation({ chat, thread }: { chat: Chat<CanvasAgentUIMessage>; thread: AgentThreadRecord }) {
  const { t } = useTranslation();
  const { messages, status, error, stop, addToolOutput, addToolApprovalResponse } = useChat({ chat });
  const { reveal, locate } = useAgentCanvasCamera();
  const highlightId = useMessageFocus(thread.id);
  const [sendError, setSendError] = useState<string | null>(null);
  const managedModels = useManagedCatalogStore((state) => state.models);
  const maxImagesPerTurn = useAgentSettingsStore((state) => state.maxImagesPerTurn);
  const choice = threadModelChoice(thread);
  const selectedTextModel = useMemo(
    () => (choice.llmModelId ? resolveTextModelSelection(managedModels, choice.llmModelId) : null),
    [choice.llmModelId, managedModels],
  );
  const vision = selectedTextModel?.supportsVision;
  const busy = status === 'submitted' || status === 'streaming';
  useRevealNewResults(messages, reveal);

  const send = async (text: string, refs: AgentDraftRef[]): Promise<boolean> => {
    setSendError(null);
    try {
      const prepared = await prepareAgentMessage(thread.id, text, refs);
      // A reply while questions are open answers them; closing the call this way does not resume on its own.
      for (const toolCallId of pendingQuestionCallIds(chat.messages)) {
        await addToolOutput({ tool: 'ask_user', toolCallId, output: ASK_USER_ANSWERED_IN_CHAT });
      }
      // Not awaited: sendMessage resolves when the reply ends, the draft should clear now.
      void chat.sendMessage({ text: prepared.text, metadata: prepared.metadata });
      return true;
    } catch (failure) {
      const managed = extractAgentManagedError(failure);
      setSendError(getManagedErrorMessage(t, managed));
      return false;
    }
  };

  const continueFrom = (nodeId: string, index: number) => {
    const node = useCanvasStore.getState().nodes.find((item) => item.id === nodeId);
    const ref = node ? draftRefFromNode(node, t('agent.image.resultName', { index: index + 1 })) : null;
    if (ref) useAgentUiStore.getState().addDraftRefs(thread.id, [ref]);
  };

  const lastMessage = messages[messages.length - 1];
  const requestedImageCount = resolveTurnImageCount(messages);
  const { limit, used } = resolveTurnBudget(messages, maxImagesPerTurn);
  const chatErrorNotice = error ? getManagedErrorMessage(t, extractAgentManagedError(error)) : null;
  const notice = sendError ?? chatErrorNotice
    ?? (vision === false ? t('agent.models.visionUnsupported') : null);

  return (
    <div className="flex h-full flex-col">
      <div className="relative min-h-0 flex-1">
        {messages.length === 0 ? (
          <EmptyState onPick={(text) => void send(text, [])} />
        ) : (
          <MessageScroller label={t('agent.panel.transcript')} className="h-full" viewportClassName="ui-scrollbar-y px-4 py-4" busy={busy}>
            <MessageGroup spacing="default">
              {messages.map((message) => (message.role === 'user' ? (
                <Message key={message.id} id={message.id} from="user" animateIn>
                  <MessageContent className="items-end gap-1.5">
                    {message.metadata?.refs?.length ? <MessageRefChips refs={message.metadata.refs} /> : null}
                    <MessageBubble variant="solid">
                      <MessageBubbleContent>
                        {message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')}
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
                      onApproval={(response) => void addToolApprovalResponse(response)}
                      onAnswer={(toolCallId, output) => void addToolOutput({ tool: 'ask_user', toolCallId, output })}
                      onLocate={locate}
                      onContinue={continueFrom}
                    />
                  </MessageContent>
                </Message>
              )))}
            </MessageGroup>
          </MessageScroller>
        )}
      </div>
      {notice && (
        <p
          role={sendError || chatErrorNotice ? 'alert' : 'status'}
          className={cn('shrink-0 break-words px-4 pb-2 text-xs leading-normal', sendError || chatErrorNotice ? 'text-danger' : 'text-text-muted')}
        >
          {notice}
        </p>
      )}
      <AgentComposer
        thread={thread}
        busy={busy}
        awaitingAnswer={!busy && pendingQuestionCallIds(messages).length > 0}
        onSend={send}
        onStop={() => void stop()}
        onModelChange={(next) => void updateAgentThreadModels(thread.id, next)}
      />
    </div>
  );
}
