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
import { AgentConversation } from '@/features/agent/ui/AgentConversation';
import { AgentImageGrid } from '@/features/agent/ui/AgentImageGrid';
import { ModelPickers } from '@/features/agent/ui/ModelPickers';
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
});
