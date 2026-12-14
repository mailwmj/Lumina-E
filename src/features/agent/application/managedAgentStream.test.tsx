// @vitest-environment happy-dom
import { Chat } from '@ai-sdk/react';
import { ReactFlowProvider } from '@xyflow/react';
import { readUIMessageStream } from 'ai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import type { AgentStreamEvent, PublicModel } from '@/commands/managed';
import {
  AgentChatTransport,
  shouldResumeAfterToolOutput,
} from '@/features/agent/application/agentChatTransport';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import {
  persistAgentMessages,
  resetAgentThreadPersistence,
} from '@/features/agent/application/agentThreadService';
import { serializeAgentMessage } from '@/features/agent/infrastructure/agentThreadRepository';
import { resolveTurnBudget } from '@/features/agent/application/turnBudget';
import { useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { AgentConversation } from '@/features/agent/ui/AgentConversation';
import { AgentImageGrid } from '@/features/agent/ui/AgentImageGrid';
import { ModelPickers } from '@/features/agent/ui/ModelPickers';
import { disposeAgentChat, ensureAgentChat } from '@/features/agent/ui/agentChatRegistry';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { globalTransport } from '@/lib/logger/transport';
import { useCanvasStore } from '@/stores/canvasStore';

const mocks = vi.hoisted(() => {
  class MockChannel<T = unknown> {
    onmessage: ((message: T) => void) | null = null;

    constructor(onmessage?: (message: T) => void) {
      if (onmessage) {
        this.onmessage = onmessage;
      }
    }

    emit(event: T): void {
      this.onmessage?.(event);
    }
  }

  return {
    MockChannel,
    invoke: vi.fn(),
    runImageGenerationNodes: vi.fn(),
    retryImageGenerationResult: vi.fn(),
    showErrorDialog: vi.fn(),
  };
});

type MockChannelInstance<T = unknown> = InstanceType<typeof mocks.MockChannel<T>>;

vi.mock('@tauri-apps/api/core', () => ({
  Channel: mocks.MockChannel,
  invoke: mocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
}));

vi.mock('@/features/canvas/application/imageGenerationRun', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/canvas/application/imageGenerationRun')>();
  return {
    ...actual,
    runImageGenerationNodes: mocks.runImageGenerationNodes,
  };
});

vi.mock('@/features/canvas/application/imageGenerationRetry', () => ({
  retryImageGenerationResult: mocks.retryImageGenerationResult,
}));

vi.mock('@/features/canvas/application/errorDialog', () => ({
  showErrorDialog: mocks.showErrorDialog,
}));

vi.mock('@/stores/projectStore', () => ({
  useProjectStore: { getState: () => ({ getCurrentProject: () => ({ id: 'project-1' }) }) },
}));

const VISION_TEXT_MODEL: PublicModel = {
  public_model_id: 'studio-chat-vision',
  display_name: 'Studio Chat Vision',
  capability: 'text',
  sort_order: 1,
  supports_vision: true,
  supports_tools: true,
  reasoning_efforts: ['low', 'high'],
};

const TEXT_ONLY_MODEL: PublicModel = {
  public_model_id: 'studio-chat-text-only',
  display_name: 'Studio Chat Text',
  capability: 'text',
  sort_order: 2,
  supports_vision: false,
  supports_tools: true,
  reasoning_efforts: ['medium'],
};

const NO_TOOLS_TEXT_MODEL: PublicModel = {
  public_model_id: 'studio-chat-plain',
  display_name: 'Studio Chat Plain',
  capability: 'text',
  sort_order: 3,
  supports_vision: false,
  supports_tools: false,
};

const IMAGE_MODEL_LIMITED_RES: PublicModel = {
  public_model_id: 'studio-image-1',
  display_name: 'Studio Image 1',
  capability: 'image',
  sort_order: 1,
  supports_edit: true,
  max_reference_images: 2,
  options: {
    aspect_ratios: ['1:1', '16:9'],
    resolutions: ['1K', '2K'],
    default_aspect_ratio: '1:1',
    default_resolution: '2K',
  },
};

function sseFrame(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-0123456789abcdef',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'studio-chat-vision',
    ...payload,
  })}\n\n`;
}

function toolDelta(name: string, id: string, input: unknown, index = 0) {
  return { index, id, type: 'function', function: { name, arguments: JSON.stringify(input) } };
}

function replayManagedSteps(...steps: Array<Record<string, unknown>>) {
  const requests: Array<{ messages: Array<{ role: string; content: string | null; tool_call_id?: string; tool_calls?: Array<{ id: string }> }> }> = [];
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command !== 'agent_chat_stream') return;
    const delta = steps[requests.length] ?? { content: 'Script exhausted' };
    requests.push(JSON.parse(String(args.bodyJson)));
    const channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
    queueMicrotask(() => {
      channel.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
      channel.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta, finish_reason: null }] }) });
      channel.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) });
      channel.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
      channel.emit({ type: 'end' });
    });
  });
  return requests;
}

function userMessage(text: string): CanvasAgentUIMessage {
  return {
    id: `u-${text}`,
    role: 'user',
    metadata: { refs: [], requestedImageCount: null },
    parts: [{ type: 'text', text }],
  };
}

async function runTurn(transport: AgentChatTransport, messages: CanvasAgentUIMessage[], abortSignal?: AbortSignal) {
  const last = messages[messages.length - 1];
  const stream = await transport.sendMessages({
    chatId: 'thread-1',
    messageId: undefined,
    trigger: 'submit-message',
    abortSignal,
    messages,
  });
  let assistant: CanvasAgentUIMessage | undefined;
  for await (const message of readUIMessageStream<CanvasAgentUIMessage>({
    stream,
    message: last.role === 'assistant' ? last : undefined,
  })) {
    assistant = message;
  }
  return assistant!;
}

beforeEach(async () => {
  await i18n.changeLanguage('zh');
  mocks.invoke.mockReset();
  mocks.runImageGenerationNodes.mockReset();
  mocks.retryImageGenerationResult.mockReset();
  mocks.showErrorDialog.mockReset();
  useCanvasStore.getState().setCanvasData([], []);
  useManagedCatalogStore.getState().setModels([
    VISION_TEXT_MODEL,
    TEXT_ONLY_MODEL,
    NO_TOOLS_TEXT_MODEL,
    IMAGE_MODEL_LIMITED_RES,
  ]);
  mocks.runImageGenerationNodes.mockImplementation(async (sourceNodeIds: string[]) => ({
    runs: sourceNodeIds.map((sourceNodeId) => ({
      status: 'started',
      sourceNodeId,
      resultNodeIds: [
        useCanvasStore.getState().addNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, { imageUrl: '/tmp/out.png' }),
      ],
      submissions: [],
    })),
  }));
});

afterEach(() => {
  useCanvasStore.getState().setCanvasData([], []);
  useManagedCatalogStore.getState().clear();
});

describe('managed agent stream end-to-end with real createOpenAICompatible', () => {
  it('handles split Chinese UTF-8 chunks, 6-frame fragmented tool_calls, and ask_user resume in the same turn', async () => {
    const streamCalls: Array<{ requestId: string; publicModelId: string; body: Record<string, unknown> }> = [];

    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') {
        return undefined;
      }
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      const callIndex = streamCalls.length;
      streamCalls.push({
        requestId: String(args.requestId),
        publicModelId: String(args.publicModelId),
        body: JSON.parse(String(args.bodyJson)),
      });

      queueMicrotask(() => {
        onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
        if (callIndex === 0) {
          // Split a Chinese SSE frame across chunks (including emoji surrogate pair split).
          const chineseFrame = sseFrame({
            choices: [{ index: 0, delta: { role: 'assistant', content: '先确认一下风格🎨再动笔。' }, finish_reason: null }],
          });
          const emojiHighIndex = chineseFrame.indexOf('\uD83C');
          const midChineseIndex = chineseFrame.indexOf('风格') + 1;
          onEvent.emit({ type: 'chunk', text: chineseFrame.slice(0, midChineseIndex) });
          onEvent.emit({ type: 'chunk', text: chineseFrame.slice(midChineseIndex, emojiHighIndex + 1) });
          onEvent.emit({ type: 'chunk', text: chineseFrame.slice(emojiHighIndex + 1) });

          // 6-frame fragmented tool_calls for ask_user
          const argsParts = [
            '{"questions":[',
            '{"id":"style",',
            '"title":"想要什么',
            '风格？",',
            '"options":[{"value":"ink",',
            '"label":"水墨画"}]}]}',
          ];
          argsParts.forEach((argChunk, idx) => {
            onEvent.emit({
              type: 'chunk',
              text: sseFrame({
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: 0,
                      ...(idx === 0 ? { id: 'call_ask_1', type: 'function', function: { name: 'ask_user', arguments: argChunk } } : { function: { arguments: argChunk } }),
                    }],
                  },
                  finish_reason: null,
                }],
              }),
            });
          });
          onEvent.emit({
            type: 'chunk',
            text: sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
          });
          onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
          onEvent.emit({ type: 'end' });
        } else if (callIndex === 1) {
          // 6-frame fragmented tool_calls for generate_image
          const argsParts = [
            '{"prompt":',
            '"一只水墨',
            '风格的橘猫，',
            '坐在窗台上',
            '看夕阳",',
            '"aspectRatio":"16:9"}',
          ];
          argsParts.forEach((argChunk, idx) => {
            onEvent.emit({
              type: 'chunk',
              text: sseFrame({
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: 0,
                      ...(idx === 0 ? { id: 'call_gen_1', type: 'function', function: { name: 'generate_image', arguments: argChunk } } : { function: { arguments: argChunk } }),
                    }],
                  },
                  finish_reason: null,
                }],
              }),
            });
          });
          onEvent.emit({
            type: 'chunk',
            text: sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
          });
          onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
          onEvent.emit({ type: 'end' });
        } else {
          const replyFrame = sseFrame({
            choices: [{ index: 0, delta: { content: '水墨橘猫已生成完成。' }, finish_reason: null }],
          });
          const cut = replyFrame.indexOf('已生成');
          onEvent.emit({ type: 'chunk', text: replyFrame.slice(0, cut) });
          onEvent.emit({ type: 'chunk', text: replyFrame.slice(cut) });
          onEvent.emit({
            type: 'chunk',
            text: sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
          });
          onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
          onEvent.emit({ type: 'end' });
        }
      });
      return undefined;
    });

    const transport = new AgentChatTransport(() => ({
      llmModelId: 'studio-chat-vision',
      imageModelId: 'studio-image-1',
      imageResolution: '2K',
    }));

    // Exercise the real Chat + sendAutomaticallyWhen + addToolOutput round-trip.
    const chat = new Chat<CanvasAgentUIMessage>({
      id: 'thread-1',
      messages: [],
      transport,
      sendAutomaticallyWhen: shouldResumeAfterToolOutput,
    });

    await chat.sendMessage({ text: '画一只橘猫', metadata: { refs: [], requestedImageCount: null } });
    const paused = chat.messages[chat.messages.length - 1];
    expect(paused.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', text: '先确认一下风格🎨再动笔。' }),
      expect.objectContaining({
        type: 'tool-ask_user',
        toolCallId: 'call_ask_1',
        state: 'input-available',
        input: {
          questions: [{ id: 'style', title: '想要什么风格？', options: [{ value: 'ink', label: '水墨画' }] }],
        },
      }),
    ]));

    // Backfill ask_user via addToolOutput and let the same turn continue automatically.
    await chat.addToolOutput({
      tool: 'ask_user',
      toolCallId: 'call_ask_1',
      output: { style: { selected: ['ink'] } },
    });
    // Wait until auto-resumed turn finishes streaming (event-driven callback, no sleep).
    await new Promise<void>((resolve) => {
      if (chat.status !== 'submitted' && chat.status !== 'streaming') {
        resolve();
        return;
      }
      const off = chat['~registerStatusCallback'](() => {
        if (chat.status !== 'submitted' && chat.status !== 'streaming') {
          off();
          resolve();
        }
      });
    });

    const proposal = chat.messages[chat.messages.length - 1].parts.find((p) => p.type === 'tool-generate_image');
    expect(proposal?.state).toBe('approval-requested');
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    if (proposal?.state !== 'approval-requested') throw new Error('Expected image approval');
    await chat.addToolApprovalResponse({ id: proposal.approval.id, approved: true });
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    const finished = chat.messages[chat.messages.length - 1];
    expect(streamCalls).toHaveLength(3);
    expect(streamCalls.every((c) => c.publicModelId === 'studio-chat-vision')).toBe(true);
    const imageNodes = useCanvasStore.getState().nodes.filter((n) => n.type === CANVAS_NODE_TYPES.imageEdit);
    expect(imageNodes).toHaveLength(1);
    expect(imageNodes[0].data).toMatchObject({
      prompt: '一只水墨风格的橘猫，坐在窗台上看夕阳',
      model: 'studio-image-1',
      size: '2K',
      requestAspectRatio: '16:9',
    });
    expect(finished.parts.some((p) => p.type === 'text' && p.text === '水墨橘猫已生成完成。')).toBe(true);

    // Persisted message record must contain no upstream model name or credentials
    const persisted = serializeAgentMessage(finished, 'thread-1', 1, Date.now());
    expect(persisted.metadataJson ?? '').not.toContain('upstream-model-a');
    expect(persisted.partsJson).not.toContain('upstream-model-a');
  });

  it('calls agent_chat_cancel once on abort (Stop) and terminates without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onWindowUnhandled = (event: PromiseRejectionEvent) => unhandled.push(event.reason);
    const nodeProcess = (globalThis as {
      process?: {
        on: (event: string, listener: (reason: unknown) => void) => void;
        off: (event: string, listener: (reason: unknown) => void) => void;
      };
    }).process;
    const onNodeUnhandled = (reason: unknown) => unhandled.push(reason);
    window.addEventListener('unhandledrejection', onWindowUnhandled);
    nodeProcess?.on('unhandledRejection', onNodeUnhandled);

    try {
      let activeRequestId = '';
      let streamStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        streamStarted = resolve;
      });

      mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === 'agent_chat_stream') {
          activeRequestId = String(args.requestId);
          const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
          queueMicrotask(() => {
            onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
            onEvent.emit({
              type: 'chunk',
              text: sseFrame({ choices: [{ index: 0, delta: { content: '正在思考' }, finish_reason: null }] }),
            });
            streamStarted();
          });
        }
        return undefined;
      });

      const transport = new AgentChatTransport(() => ({
        llmModelId: 'studio-chat-vision',
        imageModelId: 'studio-image-1',
        imageResolution: '2K',
      }));

      const abortController = new AbortController();
      const stream = await transport.sendMessages({
        chatId: 'thread-1',
        messageId: undefined,
        trigger: 'submit-message',
        abortSignal: abortController.signal,
        messages: [userMessage('画一张海报')],
      });

      const reader = stream.getReader();
      await startedPromise;
      // Read initial chunks until text arrives
      await reader.read();

      abortController.abort();
      // Drain until stream closes or throws AbortError
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
        }
      } catch {
        // Abort termination is expected
      }
      await Promise.resolve();
      await Promise.resolve();

      const cancelCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'agent_chat_cancel');
      expect(cancelCalls).toHaveLength(1);
      expect(cancelCalls[0][1]).toEqual({ requestId: activeRequestId });
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onWindowUnhandled);
      nodeProcess?.off('unhandledRejection', onNodeUnhandled);
    }
  });

  it('hides view_images when catalog supports_vision=false and includes it when supports_vision=true', async () => {
    const capturedToolNames: string[][] = [];
    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') return undefined;
      const body = JSON.parse(String(args.bodyJson)) as { tools?: Array<{ function?: { name?: string } }> };
      capturedToolNames.push((body.tools ?? []).map((t) => t.function?.name ?? ''));
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      queueMicrotask(() => {
        onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
        onEvent.emit({
          type: 'chunk',
          text: sseFrame({ choices: [{ index: 0, delta: { content: '好的' }, finish_reason: 'stop' }] }),
        });
        onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
        onEvent.emit({ type: 'end' });
      });
      return undefined;
    });

    const noVisionTransport = new AgentChatTransport(() => ({
      llmModelId: 'studio-chat-text-only',
      imageModelId: 'studio-image-1',
      imageResolution: '2K',
    }));
    await runTurn(noVisionTransport, [userMessage('你好')]);

    const visionTransport = new AgentChatTransport(() => ({
      llmModelId: 'studio-chat-vision',
      imageModelId: 'studio-image-1',
      imageResolution: '2K',
    }));
    await runTurn(visionTransport, [userMessage('你好')]);

    expect(capturedToolNames[0]).not.toContain('view_images');
    expect(capturedToolNames[0]).toEqual(expect.arrayContaining(['generate_image', 'ask_user']));
    expect(capturedToolNames[1]).toContain('view_images');
  });
});

describe('managed agent UI error handling, ModelPickers resolutions, and AgentImageGrid retry codes', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    disposeAgentChat(makeThread().id);
    useAgentUiStore.getState().removeThread(makeThread().id);
    resetAgentThreadPersistence();
    vi.unstubAllGlobals();
  });

  const makeThread = (): AgentThreadRecord => ({
    id: 'thread-ui-1',
    projectId: 'project-1',
    title: 'Test',
    createdAt: 1,
    updatedAt: 1,
    llmApiId: null,
    llmModelId: 'studio-chat-vision',
    imageModelId: 'studio-image-1',
    imageResolution: '2K',
  });

  const mountConversation = async (messages: CanvasAgentUIMessage[] = [], reload = false) => {
    const thread = makeThread();
    useAgentUiStore.getState().upsertThread(thread);
    if (reload) {
      const invoke = mocks.invoke.getMockImplementation()!;
      mocks.invoke.mockImplementation((command, args) => command === 'get_agent_thread_messages'
        ? Promise.resolve(messages.map((message, index) => serializeAgentMessage(message, thread.id, index, 0)))
        : invoke(command, args));
    }
    const chat = reload ? await ensureAgentChat(thread.projectId, thread.id) : new Chat<CanvasAgentUIMessage>({
      id: thread.id, messages,
      transport: new AgentChatTransport(() => ({
        llmModelId: thread.llmModelId, imageModelId: thread.imageModelId, imageResolution: thread.imageResolution,
      })),
      sendAutomaticallyWhen: shouldResumeAfterToolOutput,
    });
    await act(async () => root.render(<ReactFlowProvider><AgentConversation chat={chat} thread={thread} /></ReactFlowProvider>));
    return chat;
  };

  const askInput = { questions: [{ id: 'name', title: '店名是什么？' }] };
  const button = (label: string) => [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!;
  const click = (element: HTMLElement) => act(async () => element.click());
  const type = (field: HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it('shows one answerable card when a model step calls ask_user twice for the same question', async () => {
    const requests = replayManagedSteps({ tool_calls: [
      toolDelta('ask_user', 'q1', askInput),
      toolDelta('ask_user', 'q2', { questions: [{ ...askInput.questions[0], id: 'other-id' }] }, 1),
    ] }, { content: '明白了' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '设计海报' }));

    expect(container.querySelectorAll('[data-state="pending"]')).toHaveLength(1);
    const field = container.querySelector<HTMLTextAreaElement>('[data-state="pending"] textarea')!;
    expect(field.disabled).toBe(false);
    await type(field, '慢岛');
    await click(button(i18n.t('agent.ask.submit')));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.filter((m) => m.role === 'tool')).toEqual([
      expect.objectContaining({ tool_call_id: 'q1', content: expect.stringContaining('慢岛') }),
    ]);
    // The coalesced call never reaches the transcript, so no tool result is missing for it.
    expect(requests[1].messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id))).toEqual(['q1']);
    expectPairedToolCalls(requests[1].messages);
  });

  it.each([{ reasoning_content: '确定排版' }, {}])('does not replay an answered ask_user when the resumed step has no text or tool calls: %j', async (delta) => {
    const requests = replayManagedSteps(
      delta,
      { tool_calls: [toolDelta('ask_user', 'q2', askInput)] },
    );
    const chat = await mountConversation([userMessage('设计海报'), {
      id: 'asked', role: 'assistant', parts: [
        { type: 'step-start' },
        { type: 'tool-ask_user', state: 'output-available', toolCallId: 'q1', input: askInput, output: { name: { selected: [], custom: '慢岛' } } },
      ],
    }]);
    await act(async () => chat.sendMessage());

    expect(requests).toHaveLength(1);
    expect(container.querySelectorAll('[data-state="pending"]')).toHaveLength(0);
  });

  it('shows a superseded question as closed even if the later turn asks the same question', async () => {
    replayManagedSteps({ tool_calls: [toolDelta('ask_user', 'q2', askInput)] });
    const chat = await mountConversation([userMessage('设计海报'), {
      id: 'asked', role: 'assistant', parts: [
        { type: 'tool-ask_user', state: 'input-available', toolCallId: 'q1', input: askInput },
      ],
    }]);
    await act(async () => chat.sendMessage({ text: '换个任务' }));
    expect(container.querySelectorAll('[data-state="pending"]')).toHaveLength(1);
    expect(container.querySelector('[data-state="skipped"]')?.textContent).toContain(i18n.t('agent.ask.skipped'));
  });

  it('shows the entire proposal and references, then submits only after Generate is clicked', async () => {
    const sentinels = ['test-key-SENTINEL-7f1e34', 'upstream.invalid', 'upstream-model-sentinel-7f1e34', 'upstream-vendor-sentinel-7f1e34'];
    const nodeId = useCanvasStore.getState().addNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { imageUrl: 'data:image/png;base64,AA' });
    const prompt = '暖光下的画室。\n请保留图片1中窗户的轮廓。';
    const requests = replayManagedSteps({ tool_calls: [toolDelta('generate_image', 'g1', { prompt, count: 2, referenceNodeIds: [nodeId], ignored: sentinels })] }, { content: '图片已就绪' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '做两张图', metadata: { refs: [{ nodeId }], requestedImageCount: 2 } }));

    const card = container.querySelector('[data-state="pending"]');
    expect(card?.textContent).toContain(prompt);
    expect(card?.textContent).toContain(i18n.t('agent.confirm.count', { count: 2 }));
    expect(card?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA');
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(1);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);
    for (const sentinel of sentinels) {
      expect(card?.textContent).not.toContain(sentinel);
      expect(JSON.stringify(chat.messages)).not.toContain(sentinel);
    }

    await click(button(i18n.t('agent.confirm.generate')));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(2);
    expect(requests[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'g1', content: expect.stringContaining('completed') }));
    const stored = serializeAgentMessage(chat.messages[chat.messages.length - 1], chat.id, 1, 0).partsJson;
    for (const sentinel of sentinels) {
      expect(container.textContent).not.toContain(sentinel);
      expect(stored).not.toContain(sentinel);
      expect(JSON.stringify(requests[1])).not.toContain(sentinel);
    }
  });

  it('cancels an image proposal without a new model run, nodes, or budget use', async () => {
    const requests = replayManagedSteps({ tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    await click(button(i18n.t('agent.confirm.cancel')));

    expect(container.querySelector('[data-state="rejected"]')).not.toBeNull();
    expect(requests).toHaveLength(1);
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);
  });

  it('removes all action buttons from a closed image proposal', async () => {
    replayManagedSteps({ tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    const card = container.querySelector('[data-state="pending"]')!;
    expect(card.querySelector('button')?.textContent).toBe(i18n.t('agent.confirm.generate'));
    await click(button(i18n.t('agent.confirm.cancel')));

    expect(card.getAttribute('data-state')).toBe('rejected');
    expect(card.querySelectorAll('button')).toHaveLength(0);
  });

  it('sends change feedback to the model as a tool denial and asks again with a revised prompt', async () => {
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] },
      { tool_calls: [toolDelta('generate_image', 'g2', { prompt: '冷光画室' })] },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    await click(button(i18n.t('agent.confirm.requestChanges')));
    const composer = container.querySelector<HTMLTextAreaElement>('form textarea')!;
    expect(document.activeElement).toBe(composer);
    await type(composer, '把暖光改成冷光');
    expect(button(i18n.t('agent.confirm.generate')).disabled).toBe(true);
    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.sendReview')}"]`)!);
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(requests[1].messages.filter((m) => m.role === 'tool')).toEqual([
      expect.objectContaining({ tool_call_id: 'g1', content: '把暖光改成冷光' }),
    ]);
    expect(container.querySelector('[data-state="changes-requested"]')).not.toBeNull();
    expect(container.querySelector('[data-state="pending"]')?.textContent).toContain('冷光画室');
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);
  });

  it('denies a pending proposal in the model transcript when the user sends another message', async () => {
    const requests = replayManagedSteps({ tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] }, { content: '明白了，先不生成。' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    await click(button(i18n.t('agent.confirm.newMessage')));
    expect(container.textContent).toContain(i18n.t('agent.confirm.newNotice'));
    const composer = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.t('agent.composer.placeholder')}"]`)!;
    await type(composer, '先不生成，讨论一下背景');
    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.send')}"]`)!);
    await vi.waitFor(() => expect(container.textContent).toContain('明白了，先不生成。'));

    expect(requests).toHaveLength(2);
    expect(requests[1].messages.slice(-2)).toEqual([
      expect.objectContaining({ role: 'tool', tool_call_id: 'g1', content: 'Tool call execution denied.' }),
      expect.objectContaining({ role: 'user', content: '先不生成，讨论一下背景' }),
    ]);
    expect(container.querySelector('[data-state="rejected"]')).not.toBeNull();
    expect(container.querySelector('[data-state="pending"]')).toBeNull();
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
  });

  it('shows managed.error.rate_limited without raw text when failed arrives before head', async () => {
    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') return undefined;
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      queueMicrotask(() => {
        onEvent.emit({ type: 'failed', error: { code: 'rate_limited', retryable: true } });
      });
      return undefined;
    });

    const thread = makeThread();
    const chat = new Chat<CanvasAgentUIMessage>({
      id: thread.id,
      messages: [],
      transport: new AgentChatTransport(() => ({
        llmModelId: 'studio-chat-vision',
        imageModelId: 'studio-image-1',
        imageResolution: '2K',
      })),
    });

    await act(async () => {
      root.render(
        <ReactFlowProvider>
          <AgentConversation chat={chat} thread={thread} />
        </ReactFlowProvider>
      );
    });
    await act(async () => {
      await chat.sendMessage({ text: '画一只猫', metadata: { refs: [], requestedImageCount: null } });
    });

    expect(container.textContent).toContain(i18n.t('managed.error.rate_limited'));
    expect(container.textContent).not.toContain('rate_limited');
    expect(container.textContent).not.toContain('Failed to process');
    expect(container.textContent).not.toContain('429');
  });

  it('shows managed.error.rate_limited without raw text when failed arrives after chunks', async () => {
    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') return undefined;
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      queueMicrotask(() => {
        onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
        onEvent.emit({
          type: 'chunk',
          text: sseFrame({ choices: [{ index: 0, delta: { content: '开始生成' }, finish_reason: null }] }),
        });
        queueMicrotask(() => {
          onEvent.emit({ type: 'failed', error: { code: 'rate_limited', retryable: true } });
        });
      });
      return undefined;
    });

    const thread = makeThread();
    const chat = new Chat<CanvasAgentUIMessage>({
      id: thread.id,
      messages: [],
      transport: new AgentChatTransport(() => ({
        llmModelId: 'studio-chat-vision',
        imageModelId: 'studio-image-1',
        imageResolution: '2K',
      })),
    });

    await act(async () => {
      root.render(
        <ReactFlowProvider>
          <AgentConversation chat={chat} thread={thread} />
        </ReactFlowProvider>
      );
    });
    await act(async () => {
      await chat.sendMessage({ text: '画一只猫', metadata: { refs: [], requestedImageCount: null } });
    });

    expect(container.textContent).toContain(i18n.t('managed.error.rate_limited'));
    expect(container.textContent).not.toContain('rate_limited');
    expect(container.textContent).not.toContain('Failed to process');
  });

  it('suppresses SDK console.error and logs only white-label code on malformed choices containing sentinels', async () => {
    const sentinels = ['upstream-model-a', 'upstream.invalid', 'test-key-SENTINEL-b1'];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const transportSend = vi.spyOn(globalTransport, 'send').mockImplementation(() => undefined);

    try {
      mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
        if (cmd !== 'agent_chat_stream') return undefined;
        const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
        queueMicrotask(() => {
          onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          const malformed = {
            id: 'chatcmpl-0123456789abcdef',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'studio-chat-vision',
            choices: [{
              index: 0,
              delta: { content: 7 },
              finish_reason: null,
              internal_model: sentinels[0],
              request_url: `https://${sentinels[1]}`,
              api_key: sentinels[2],
            }],
          };
          onEvent.emit({ type: 'chunk', text: `data: ${JSON.stringify(malformed)}\n\ndata: [DONE]\n\n` });
          onEvent.emit({ type: 'end' });
        });
        return undefined;
      });

      const thread = makeThread();
      const chat = new Chat<CanvasAgentUIMessage>({
        id: thread.id,
        messages: [],
        transport: new AgentChatTransport(() => ({
          llmModelId: 'studio-chat-vision',
          imageModelId: 'studio-image-1',
          imageResolution: '2K',
        })),
      });

      await act(async () => {
        root.render(
          <ReactFlowProvider>
            <AgentConversation chat={chat} thread={thread} />
          </ReactFlowProvider>
        );
      });
      await act(async () => {
        await chat.sendMessage({ text: '你好', metadata: { refs: [], requestedImageCount: null } });
      });

      expect(container.textContent).toContain(i18n.t('managed.error.upstream_error'));
      const consoleDump = JSON.stringify(consoleError.mock.calls, (_k, v) =>
        v instanceof Error ? { ...v, name: v.name, message: v.message, stack: v.stack } : v
      );
      const loggerDump = JSON.stringify(transportSend.mock.calls);
      for (const sentinel of sentinels) {
        expect(consoleDump).not.toContain(sentinel);
        expect(loggerDump).not.toContain(sentinel);
        expect(container.textContent).not.toContain(sentinel);
      }
    } finally {
      consoleError.mockRestore();
      transportSend.mockRestore();
    }
  });

  it('reads image resolution options from the selected managed image model in ModelPickers', async () => {
    const thread = makeThread();
    await act(async () => {
      root.render(<ModelPickers thread={thread} disabled={false} onChange={() => undefined} />);
    });

    const triggers = Array.from(container.querySelectorAll('button'));
    const resolutionTrigger = triggers.find((b) => b.textContent?.includes('2K'));
    expect(resolutionTrigger).toBeTruthy();
    await act(async () => {
      resolutionTrigger?.click();
    });

    const resolutionSelectRoot = resolutionTrigger!.parentElement!;
    const optionsText = Array.from(resolutionSelectRoot.querySelectorAll('[role="option"], [data-slot="select-item"]'))
      .map((el) => el.textContent?.trim());
    expect(optionsText).toEqual(['1K', '2K']);
    expect(optionsText).not.toContain('4K');
  });

  it('maps ManagedError codes on AgentImageGrid retry to managed.error.<code>', async () => {
    const failedNodeId = useCanvasStore.getState().addNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, {
      isGenerating: false,
      generationError: 'failed',
      imageUrl: null,
    });
    mocks.retryImageGenerationResult.mockRejectedValueOnce({ code: 'rate_limited', retryable: true });

    await act(async () => {
      root.render(
        <AgentImageGrid
          part={{
            state: 'output-available',
            output: {
              status: 'completed',
              grantedCount: 1,
              sourceNodeIds: [],
              results: [{ nodeId: failedNodeId, status: 'failed' }],
              budget: { limit: 4, used: 1 },
            },
          }}
          onReusePrompt={() => undefined}
          onLocateGroup={() => undefined}
          onLocate={() => undefined}
          onContinue={() => undefined}
        />
      );
    });

    const retryButton = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes(i18n.t('agent.image.retry')));
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton?.click();
    });

    expect(mocks.showErrorDialog).toHaveBeenCalledWith(
      i18n.t('managed.error.rate_limited'),
      i18n.t('common.error'),
    );
  });

  it('strips hidden reasoning parts containing upstream model sentinels from persisted payload while keeping text and tool results', async () => {
    const sentinel = 'upstream-model-a';
    resetAgentThreadPersistence();
    let streamCall = 0;
    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') return undefined;
      streamCall += 1;
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      if (streamCall === 1) {
        queueMicrotask(() => {
          onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          const frames = [
            {
              id: 'chatcmpl-reason-1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'studio-chat-vision',
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: `内部身份 ${sentinel}` }, finish_reason: null }],
            },
            {
              id: 'chatcmpl-reason-1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'studio-chat-vision',
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: 'call_img_reason_1',
                    type: 'function',
                    function: {
                      name: 'generate_image',
                      arguments: JSON.stringify({ prompt: '橘猫', aspectRatio: '1:1', count: 1 }),
                    },
                  }],
                },
                finish_reason: null,
              }],
            },
            {
              id: 'chatcmpl-reason-1',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'studio-chat-vision',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
          ];
          for (const frame of frames) {
            onEvent.emit({ type: 'chunk', text: `data: ${JSON.stringify(frame)}\n\n` });
          }
          onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
          onEvent.emit({ type: 'end' });
        });
      } else {
        queueMicrotask(() => {
          onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          const frame = {
            id: 'chatcmpl-reason-2',
            object: 'chat.completion.chunk',
            created: 1700000001,
            model: 'studio-chat-vision',
            choices: [{ index: 0, delta: { reasoning_content: `再次提及 ${sentinel}`, content: '已为你生成图片' }, finish_reason: 'stop' }],
          };
          onEvent.emit({ type: 'chunk', text: `data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n` });
          onEvent.emit({ type: 'end' });
        });
      }
      return undefined;
    });

    const thread = makeThread();
    const chat = new Chat<CanvasAgentUIMessage>({
      id: thread.id,
      messages: [],
      transport: new AgentChatTransport(() => ({
        llmModelId: 'studio-chat-vision',
        imageModelId: 'studio-image-1',
        imageResolution: '2K',
      })),
      sendAutomaticallyWhen: shouldResumeAfterToolOutput,
    });

    await act(async () => {
      root.render(
        <ReactFlowProvider>
          <AgentConversation chat={chat} thread={thread} />
        </ReactFlowProvider>
      );
    });
    await act(async () => {
      await chat.sendMessage({ text: '画一只橘猫', metadata: { refs: [], requestedImageCount: 1 } });
    });
    await click(button(i18n.t('agent.confirm.generate')));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));
    await persistAgentMessages({
      projectId: thread.projectId,
      threadId: thread.id,
      messages: chat.messages,
      streaming: false,
    });

    const saveCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'upsert_agent_messages');
    expect(saveCalls).toHaveLength(1);
    const payloadBytes = new TextEncoder().encode(JSON.stringify(saveCalls[0][1]));
    const payloadText = new TextDecoder().decode(payloadBytes);
    expect(payloadText).not.toContain(sentinel);
    expect(payloadText).not.toContain('"type":"reasoning"');
    expect(payloadText).toContain('已为你生成图片');
    expect(payloadText).toContain('tool-generate_image');
    expect(payloadText).toContain('output-available');
    resetAgentThreadPersistence();
  });

  const cardsWithState = (state: string) => [...container.querySelectorAll(`[data-state="${state}"]`)];
  const cardButton = (label: string, scope: ParentNode = container) =>
    [...scope.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!;
  const approvalCards = () => [...container.querySelectorAll('[data-state="pending"][data-proposal]')];

  /** What a provider validates: every assistant tool_call has exactly one tool result. */
  const expectPairedToolCalls = (messages: Array<{ role: string; tool_call_id?: string; tool_calls?: Array<{ id: string }> }>) => {
    const called = messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id));
    const answered = messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id);
    expect(called.length).toBe(new Set(called).size);
    expect(new Set(answered)).toEqual(new Set(called));
  };

  /**
   * A confirmation card is one call: it must have exactly one execution outcome, and the images it
   * promised are the images the tool granted (and what the canvas rows actually contain).
   */
  const expectMatchingExecution = (
    providerMessages: Array<{ role: string; tool_call_id?: string; content?: string | null; tool_calls?: Array<{ id: string }> }>,
    uiMessages: CanvasAgentUIMessage[],
    { granted }: { granted: number },
  ) => {
    expectPairedToolCalls(providerMessages);
    const generateParts = uiMessages.flatMap((message) => message.parts)
      .filter((part) => part.type === 'tool-generate_image');
    expect(generateParts).toHaveLength(new Set(generateParts.map((part) => part.toolCallId)).size);
    const outputs = generateParts.flatMap((part) => {
      if (part.state !== 'output-available') return [];
      const output = part.output as { status: string; grantedCount: number; sourceNodeIds: string[] };
      return output.status === 'completed' ? [output] : [];
    });
    expect(outputs.map((output) => output.grantedCount)).toEqual([granted]);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(outputs.length);
    expect(outputs[0].sourceNodeIds).toHaveLength(mocks.runImageGenerationNodes.mock.calls[0][0].length);
    expect(resolveTurnBudget(uiMessages, 4).used).toBe(
      outputs.reduce((total, output) => total + output.grantedCount, 0),
    );
  };

  it('executes an approved proposal exactly once even when Generate is clicked twice', async () => {
    const sentinels = ['test-key-SENTINEL-2c9d', 'upstream.invalid', 'upstream-model-sentinel-2c9d'];
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室', extra: sentinels })] },
      { content: '图片已就绪' },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));

    // Persisting while the proposal waits must not carry anything outside the tool schema.
    const pendingRecord = serializeAgentMessage(chat.messages[chat.messages.length - 1], chat.id, 1, 0);
    for (const sentinel of sentinels) {
      expect(pendingRecord.partsJson).not.toContain(sentinel);
    }
    expect(pendingRecord.partsJson).not.toContain('inputSchemaInput');

    const generate = cardButton(i18n.t('agent.confirm.generate'));
    await click(generate);
    await click(generate);
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.imageEdit)).toHaveLength(1);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(1);
    expect(requests).toHaveLength(2);
    expectPairedToolCalls(requests[1].messages);
    for (const sentinel of sentinels) {
      expect(container.textContent).not.toContain(sentinel);
      expect(JSON.stringify(requests[1])).not.toContain(sentinel);
    }
  });

  it('asks for confirmation of each proposal of one step and runs only the approved one', async () => {
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' }), toolDelta('generate_image', 'g2', { prompt: '冷光画室' }, 1)] },
      { content: '第一张好了' },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画两个画室' }));

    expect(approvalCards()).toHaveLength(2);
    const [first, second] = approvalCards();
    expect(first.textContent).toContain('暖光画室');
    expect(second.textContent).toContain('冷光画室');
    await click(cardButton(i18n.t('agent.confirm.generate'), first));
    await click(cardButton(i18n.t('agent.confirm.cancel'), second));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expect(mocks.runImageGenerationNodes.mock.calls[0][0]).toHaveLength(1);
    expect(useCanvasStore.getState().nodes.filter((node) => node.type === CANVAS_NODE_TYPES.imageEdit)).toHaveLength(1);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(1);
    expect(cardsWithState('rejected')).toHaveLength(1);
    const tools = requests[1].messages.filter((message) => message.role === 'tool');
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_call_id: 'g1', content: expect.stringContaining('completed') }),
      expect.objectContaining({ tool_call_id: 'g2', content: 'Tool call execution denied.' }),
    ]));
    expectPairedToolCalls(requests[1].messages);
  });

  it('runs every proposal of one step once each when all are approved', async () => {
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' }), toolDelta('generate_image', 'g2', { prompt: '冷光画室' }, 1)] },
      { content: '两张都好了' },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画两个画室' }));
    for (const card of approvalCards()) {
      await click(cardButton(i18n.t('agent.confirm.generate'), card));
    }
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(2);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(2);
    expect(requests).toHaveLength(2);
    expectPairedToolCalls(requests[1].messages);
  });

  it('does not resume after a plain cancel and still sends a paired denial with the next message', async () => {
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] },
      { content: '好的，先聊背景' },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    await click(cardButton(i18n.t('agent.confirm.cancel')));

    expect(chat.status).toBe('ready');
    expect(requests).toHaveLength(1);
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);

    const composer = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.t('agent.composer.placeholder')}"]`)!;
    await type(composer, '先聊背景');
    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.send')}"]`)!);
    await vi.waitFor(() => expect(container.textContent).toContain('好的，先聊背景'));

    expect(requests).toHaveLength(2);
    expectPairedToolCalls(requests[1].messages);
    expect(requests[1].messages.find((message) => message.tool_call_id === 'g1')).toMatchObject({ content: 'Tool call execution denied.' });
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
  });

  it.each(['cancel-first', 'answer-first'] as const)('resumes once with the question answer and a denied image proposal (%s)', async (order) => {
    const requests = replayManagedSteps({ tool_calls: [
      toolDelta('generate_image', 'g1', { prompt: '暖光画室' }),
      toolDelta('ask_user', 'q1', askInput, 1),
    ] }, { content: '收到，店名用慢岛。' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '设计一张海报' }));

    const cancel = () => click(cardButton(i18n.t('agent.confirm.cancel'), approvalCards()[0]));
    const answer = async () => {
      const question = cardsWithState('pending').find((card) => card.textContent?.includes(askInput.questions[0].title))!;
      await type(question.querySelector('textarea')!, '慢岛');
      await click(cardButton(i18n.t('agent.ask.submit'), question));
    };
    const [first, second] = order === 'cancel-first' ? [cancel, answer] : [answer, cancel];
    await first();
    expect(requests).toHaveLength(1);
    await second();
    await vi.waitFor(() => {
      expect(chat.status).toBe('ready');
      expect(container.textContent).toContain('收到，店名用慢岛。');
    });

    expect(requests).toHaveLength(2);
    const messages = requests[1].messages;
    expectPairedToolCalls(messages);
    const results = messages.filter((message) => message.role === 'tool');
    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_call_id: 'g1', content: 'Tool call execution denied.' }),
      expect.objectContaining({ tool_call_id: 'q1', content: JSON.stringify({ name: { selected: [], custom: '慢岛' } }) }),
    ]));
    expect(cardsWithState('pending')).toHaveLength(0);
    expect(cardsWithState('rejected')).toHaveLength(1);
    expect(cardsWithState('answered')).toHaveLength(1);
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);
  });

  it('runs an approved proposal exactly once when the question of the same step is answered at the same time', async () => {
    const requests = replayManagedSteps({ tool_calls: [
      toolDelta('generate_image', 'g1', { prompt: '暖光画室' }),
      toolDelta('ask_user', 'q1', askInput, 1),
    ] }, { content: '收到，店名用慢岛。' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '设计一张海报' }));

    const approval = approvalCards()[0];
    const question = cardsWithState('pending').find((card) => card.textContent?.includes(askInput.questions[0].title))!;
    await type(question.querySelector('textarea')!, '慢岛');
    // Both resolve in the same batch: the two automatic requests must not run the tool twice.
    await act(async () => {
      cardButton(i18n.t('agent.confirm.generate'), approval).click();
      cardButton(i18n.t('agent.ask.submit'), question).click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('收到，店名用慢岛。'));

    expect(requests).toHaveLength(2);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expectMatchingExecution(requests[1].messages, chat.messages, { granted: 1 });
  });

  it('runs only the approved proposal of a step that also holds a cancelled one and an answered question', async () => {
    const requests = replayManagedSteps({ tool_calls: [
      toolDelta('generate_image', 'g1', { prompt: '暖光画室' }),
      toolDelta('generate_image', 'g2', { prompt: '冷光画室' }, 1),
      toolDelta('ask_user', 'q1', askInput, 2),
    ] }, { content: '收到，只画暖光版。' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '设计一张海报' }));

    const [warm, cool] = approvalCards();
    await click(cardButton(i18n.t('agent.confirm.generate'), warm));
    await click(cardButton(i18n.t('agent.confirm.cancel'), cool));
    const question = cardsWithState('pending').find((card) => card.textContent?.includes(askInput.questions[0].title))!;
    await type(question.querySelector('textarea')!, '慢岛');
    await click(cardButton(i18n.t('agent.ask.submit'), question));
    await vi.waitFor(() => expect(container.textContent).toContain('收到，只画暖光版。'));

    expect(requests).toHaveLength(2);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expect(requests[1].messages.filter((message) => message.role === 'tool')).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_call_id: 'g1', content: expect.stringContaining('completed') }),
      expect.objectContaining({ tool_call_id: 'g2', content: 'Tool call execution denied.' }),
      expect.objectContaining({ tool_call_id: 'q1', content: expect.stringContaining('慢岛') }),
    ]));
    expect(cardsWithState('approved')).toHaveLength(1);
    expect(cardsWithState('rejected')).toHaveLength(1);
    expect(cardsWithState('answered')).toHaveLength(1);
    expectMatchingExecution(requests[1].messages, chat.messages, { granted: 1 });
  });

  it('keeps a cancelled card of an earlier turn closed and runs only the new proposal', async () => {
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] },
      { tool_calls: [toolDelta('generate_image', 'g2', { prompt: '冷光画室' })] },
      { content: '冷光版好了' },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画一个画室' }));
    await click(cardButton(i18n.t('agent.confirm.cancel')));

    const composer = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.t('agent.composer.placeholder')}"]`)!;
    await type(composer, '再来一个冷光的');
    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.send')}"]`)!);
    await vi.waitFor(() => expect(approvalCards()).toHaveLength(1));

    // One closed card from the earlier turn, one answerable card from this turn.
    expect(cardsWithState('rejected')).toHaveLength(1);
    expect(cardsWithState('pending')).toHaveLength(1);
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    await click(cardButton(i18n.t('agent.confirm.generate'), approvalCards()[0]));
    await vi.waitFor(() => expect(container.textContent).toContain('冷光版好了'));

    expect(requests).toHaveLength(3);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expect(requests[2].messages.find((message) => message.tool_call_id === 'g1')).toMatchObject({
      content: 'Tool call execution denied.',
    });
    expectMatchingExecution(requests[2].messages, chat.messages, { granted: 1 });
  });

  it('generates the image count the card shows', async () => {
    const requests = replayManagedSteps({ tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室', count: 2 })] }, { content: '两张好了' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '来两张', metadata: { refs: [], requestedImageCount: 2 } }));

    expect(approvalCards()).toHaveLength(1);
    expect(approvalCards()[0].textContent).toContain(i18n.t('agent.confirm.count', { count: 2 }));
    expect(approvalCards()[0].textContent).not.toContain('本轮剩余');
    await click(cardButton(i18n.t('agent.confirm.generate'), approvalCards()[0]));
    await vi.waitFor(() => expect(container.textContent).toContain('两张好了'));

    expect(requests).toHaveLength(2);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expectMatchingExecution(requests[1].messages, chat.messages, { granted: 2 });
  });

  it('shows the shared remaining image allowance before approval without reserving or reordering it', async () => {
    const requests = replayManagedSteps({ tool_calls: [
      toolDelta('generate_image', 'g1', { prompt: '暖光画室', count: 3 }),
      toolDelta('generate_image', 'g2', { prompt: '冷光画室', count: 3 }, 1),
    ] }, { content: '图片已就绪' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画三张', metadata: { refs: [], requestedImageCount: 3 } }));

    const [first, second] = approvalCards();
    for (const card of [first, second]) {
      expect(card.textContent).toContain(i18n.t('agent.confirm.count', { count: 3 }));
      expect(card.textContent).toContain('本轮剩余 4 张');
      expect(card.textContent).toContain('按卡片顺序分配');
    }
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);
    await click(cardButton(i18n.t('agent.confirm.generate'), second));
    expect(first.textContent).toContain('本轮剩余 4 张');
    expect(requests).toHaveLength(1);
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(0);

    await click(cardButton(i18n.t('agent.confirm.generate'), first));
    await vi.waitFor(() => expect(container.textContent).toContain('图片已就绪'));
    expect(requests).toHaveLength(2);
    const messages = requests[1].messages;
    expectPairedToolCalls(messages);
    const grants = messages.filter((message) => message.role === 'tool')
      .map(({ tool_call_id, content }) => [tool_call_id, JSON.parse(content!).grantedCount]);
    expect(Object.fromEntries(grants)).toEqual({ g1: 3, g2: 1 });
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(2);
    expect(resolveTurnBudget(chat.messages, 4).used).toBe(4);
  });

  it('reopens a persisted pending proposal and executes it once when approved', async () => {
    const requests = replayManagedSteps({ content: '图片好了' });
    const chat = await mountConversation([userMessage('画画室'), {
      id: 'a1', role: 'assistant', parts: [
        { type: 'step-start' },
        {
          type: 'tool-generate_image', toolCallId: 'g1', state: 'approval-requested',
          input: { prompt: '暖光画室' }, approval: { id: 'approval-1' },
        },
      ],
    } as never]);

    expect(approvalCards()).toHaveLength(1);
    expect(approvalCards()[0].textContent).toContain('暖光画室');
    await click(cardButton(i18n.t('agent.confirm.generate'), approvalCards()[0]));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expectPairedToolCalls(requests[0].messages);
    expect(container.textContent).toContain('图片好了');
  });

  const interruptedApproval = {
    type: 'tool-generate_image', toolCallId: 'g1', state: 'approval-responded',
    input: { prompt: '暖光画室' }, approval: { id: 'approval-1', approved: true },
  } as const;

  it('shows a persisted approval with no execution result as cancelled on reload and denies it in the next request', async () => {
    const requests = replayManagedSteps({ content: '好的' });
    await mountConversation([userMessage('画画室'), {
      id: 'a1', role: 'assistant', parts: [{ type: 'step-start' }, interruptedApproval],
    }], true);

    expect(approvalCards()).toHaveLength(0);
    expect(cardsWithState('approved')).toHaveLength(0);
    expect(cardsWithState('rejected')).toHaveLength(1);
    expect(cardsWithState('rejected')[0].textContent).toContain(i18n.t('agent.confirm.rejected'));
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();

    const composer = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.t('agent.composer.placeholder')}"]`)!;
    await type(composer, '算了');
    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.send')}"]`)!);
    await vi.waitFor(() => expect(container.textContent).toContain('好的'));

    expect(requests).toHaveLength(1);
    expectPairedToolCalls(requests[0].messages);
    expect(requests[0].messages.find((message) => message.tool_call_id === 'g1')).toMatchObject({ content: 'Tool call execution denied.' });
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
  });

  it('does not replay an interrupted approval when another proposal is approved after reload', async () => {
    const requests = replayManagedSteps({ content: '好了' });
    const chat = await mountConversation([userMessage('画画室'), {
      id: 'a1', role: 'assistant', parts: [{ type: 'step-start' }, interruptedApproval, {
        type: 'tool-generate_image', toolCallId: 'g2', state: 'approval-requested',
        input: { prompt: '冷光画室' }, approval: { id: 'approval-2' },
      }],
    }], true);
    expect(approvalCards()).toHaveLength(1);
    await click(cardButton(i18n.t('agent.confirm.generate'), approvalCards()[0]));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
    expectPairedToolCalls(requests[0].messages);
    expect(requests[0].messages.find((message) => message.tool_call_id === 'g1')?.content).toBe('Tool call execution denied.');
  });

  it('stops a run that is executing after approval and keeps the next request paired', async () => {
    let streams = 0;
    const requests: Array<{ messages: Array<{ role: string; tool_call_id?: string; tool_calls?: Array<{ id: string }> }> }> = [];
    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') return undefined;
      streams += 1;
      requests.push(JSON.parse(String(args.bodyJson)));
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      if (streams === 1) {
        queueMicrotask(() => {
          onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: { tool_calls: [toolDelta('generate_image', 'g1', { prompt: '暖光画室' })] }, finish_reason: null }] }) });
          onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) });
          onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
          onEvent.emit({ type: 'end' });
        });
      } else if (streams === 2) {
        // Approved: the tool runs, then the model reply hangs until the user stops it.
        queueMicrotask(() => {
          onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: { content: '正在生成' }, finish_reason: null }] }) });
        });
      } else {
        queueMicrotask(() => {
          onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: { content: '继续好了' }, finish_reason: 'stop' }] }) });
          onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
          onEvent.emit({ type: 'end' });
        });
      }
      return undefined;
    });

    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    await click(cardButton(i18n.t('agent.confirm.generate')));
    await vi.waitFor(() => expect(chat.status).toBe('streaming'));

    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.stop')}"]`)!);
    await vi.waitFor(() => expect(chat.status).not.toBe('streaming'));
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'agent_chat_cancel')).toHaveLength(1);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);

    const composer = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.t('agent.composer.placeholder')}"]`)!;
    await type(composer, '继续');
    await click(container.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('agent.composer.send')}"]`)!);
    await vi.waitFor(() => expect(container.textContent).toContain('继续好了'));

    expect(streams).toBe(3);
    expectPairedToolCalls(requests[2].messages);
    expect(mocks.runImageGenerationNodes).toHaveBeenCalledTimes(1);
  });

  it('shows the failed state and no confirmation card when the model sends invalid generation arguments', async () => {
    const requests = replayManagedSteps({ tool_calls: [toolDelta('generate_image', 'g1', { prompt: 7 })] }, { content: '参数错了' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '画画室' }));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(approvalCards()).toHaveLength(0);
    expect(container.textContent).toContain(i18n.t('agent.image.failed'));
    expect(mocks.runImageGenerationNodes).not.toHaveBeenCalled();
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
    expect(requests).toHaveLength(2);
    expectPairedToolCalls(requests[1].messages);
  });

  it('answers one of two different questions of the same step without dropping the other', async () => {
    const requests = replayManagedSteps({ tool_calls: [
      toolDelta('ask_user', 'q1', { questions: [{ id: 'name', title: '店名是什么？' }] }),
      toolDelta('ask_user', 'q2', { questions: [{ id: 'tone', title: '用什么色调？' }] }, 1),
    ] }, { content: '收到' });
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '设计海报' }));

    expect(cardsWithState('pending')).toHaveLength(2);
    await type(cardsWithState('pending')[0].querySelector<HTMLTextAreaElement>('textarea')!, '慢岛');
    await click(cardButton(i18n.t('agent.ask.submit'), cardsWithState('pending')[0]));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(cardsWithState('pending')).toHaveLength(1);
    expect(cardsWithState('skipped')).toHaveLength(0);
    await type(cardsWithState('pending')[0].querySelector<HTMLTextAreaElement>('textarea')!, '冷色调');
    await click(cardButton(i18n.t('agent.ask.submit'), cardsWithState('pending')[0]));
    await vi.waitFor(() => expect(container.textContent).toContain('收到'));

    expect(requests).toHaveLength(2);
    expect(requests[1].messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(['q1', 'q2']);
    expectPairedToolCalls(requests[1].messages);
  });

  it.each([
    { tool: 'generate_image', head: '{"prompt":"暖光画室",', tail: '"count":1}', label: '暖光画室' },
    { tool: 'ask_user', head: '{"questions":[{"title":"店名是什么？",', tail: '"id":"name"}]}', label: '店名是什么？' },
  ])('shows $tool activity without exposing streamed card arguments before validation', async ({ tool, head, tail, label }) => {
    const sentinels = ['test-key-SENTINEL-34a5be', 'upstream.invalid'];
    const fragment = `{"ignored":${JSON.stringify(sentinels)},${head.slice(1)}`;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    mocks.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd !== 'agent_chat_stream') return undefined;
      const onEvent = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      queueMicrotask(async () => {
        onEvent.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
        onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: { content: '先确认一下：' }, finish_reason: null }] }) });
        onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'g1', type: 'function', function: { name: tool, arguments: fragment } }] }, finish_reason: null }] }) });
        await released;
        onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: tail } }] }, finish_reason: null }] }) });
        onEvent.emit({ type: 'chunk', text: sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) });
        onEvent.emit({ type: 'chunk', text: 'data: [DONE]\n\n' });
        onEvent.emit({ type: 'end' });
      });
      return undefined;
    });
    const chat = await mountConversation();
    await act(async () => { void chat.sendMessage({ text: '画画室' }); });
    try {
      await vi.waitFor(() => expect(container.querySelector('[data-state="working"]')?.textContent ?? '').toContain(i18n.t(`agent.activity.${tool}`)));
      expect(cardsWithState('pending')).toHaveLength(0);
      const stored = serializeAgentMessage(chat.messages[chat.messages.length - 1], chat.id, 1, 0).partsJson;
      for (const secret of [label, ...sentinels]) {
        expect(container.textContent).not.toContain(secret);
        expect(JSON.stringify(chat.messages)).not.toContain(secret);
        expect(stored).not.toContain(secret);
      }
      expect(stored).not.toContain('data-preparing-tool');
    } finally {
      await act(async () => release());
    }
    await vi.waitFor(() => expect(cardsWithState('pending')).toHaveLength(1));
    expect(cardsWithState('pending')[0].textContent).toContain(label);
    expect(container.querySelector('[data-state="working"]')).toBeNull();
  });

  it('asks the same question again after a resume without leaving two answerable cards', async () => {
    const requests = replayManagedSteps(
      { tool_calls: [toolDelta('ask_user', 'q1', askInput)] },
      { tool_calls: [toolDelta('ask_user', 'q2', askInput)] },
      { content: '结束了' },
    );
    const chat = await mountConversation();
    await act(async () => chat.sendMessage({ text: '设计海报' }));
    await type(cardsWithState('pending')[0].querySelector<HTMLTextAreaElement>('textarea')!, '慢岛');
    await click(cardButton(i18n.t('agent.ask.submit'), cardsWithState('pending')[0]));
    await vi.waitFor(() => expect(chat.status).toBe('ready'));

    expect(cardsWithState('pending')).toHaveLength(1);
    expect(cardsWithState('answered')).toHaveLength(1);
    await type(cardsWithState('pending')[0].querySelector<HTMLTextAreaElement>('textarea')!, '慢岛');
    await click(cardButton(i18n.t('agent.ask.submit'), cardsWithState('pending')[0]));
    await vi.waitFor(() => expect(container.textContent).toContain('结束了'));

    expect(requests).toHaveLength(3);
    expectPairedToolCalls(requests[2].messages);
  });
});
