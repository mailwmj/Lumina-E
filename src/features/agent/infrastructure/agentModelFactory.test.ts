import { generateText } from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentStreamEvent, PublicModel } from '@/commands/managed';
import {
  createAgentLanguageModel,
  extractAgentManagedError,
  managedChatFetch,
  ManagedStreamError,
} from './agentModelFactory';

const tauri = vi.hoisted(() => {
  class MockChannel<T = unknown> {
    onmessage: ((message: T) => void) | null = null;
    constructor(onmessage?: (message: T) => void) {
      if (onmessage) this.onmessage = onmessage;
    }
    emit(event: T): void {
      this.onmessage?.(event);
    }
  }
  return {
    MockChannel,
    invoke: vi.fn(),
  };
});

type MockChannelInstance<T = unknown> = InstanceType<typeof tauri.MockChannel<T>>;

vi.mock('@tauri-apps/api/core', () => ({
  Channel: tauri.MockChannel,
  invoke: tauri.invoke,
  isTauri: () => true,
}));

function textModel(overrides: Partial<PublicModel> = {}): PublicModel {
  return {
    public_model_id: 'studio-chat',
    display_name: 'Studio Chat',
    capability: 'text',
    sort_order: 1,
    supports_vision: true,
    supports_tools: true,
    reasoning_efforts: ['low', 'high', 'max'],
    ...overrides,
  };
}

function captureFetch() {
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 0,
      model: 'studio-chat',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }), { headers: { 'content-type': 'application/json' } });
  });
  return { requests, fetchImpl: fetchImpl as unknown as typeof fetch };
}

beforeEach(() => {
  tauri.invoke.mockReset();
});

describe('createAgentLanguageModel', () => {
  it('uses placeholder baseURL, omits apiKey/Authorization, and leaves thinking mapping to Rust', async () => {
    const { requests, fetchImpl } = captureFetch();
    const { model, providerOptions } = createAgentLanguageModel(
      [textModel()],
      'studio-chat',
      'max',
      fetchImpl,
    );
    await generateText({ model, providerOptions, prompt: 'hi', maxRetries: 0 });

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://managed.lumina.invalid/v1/chat/completions');
    expect(requests[0].headers.get('authorization')).toBeNull();
    expect(requests[0].body.model).toBe('studio-chat');
    expect(requests[0].body.reasoning_effort).toBe('max');
    expect(requests[0].body).not.toHaveProperty('thinking');
  });

  it('omits reasoning_effort when reasoning is null', async () => {
    const { requests, fetchImpl } = captureFetch();
    const { model, providerOptions } = createAgentLanguageModel(
      [textModel()],
      'studio-chat',
      null,
      fetchImpl,
    );
    await generateText({ model, providerOptions, prompt: 'hi', maxRetries: 0 });
    expect(requests[0].body).not.toHaveProperty('reasoning_effort');
  });

  it('omits reasoning_effort when global reasoningEffort is not in model reasoningEfforts', async () => {
    const { requests, fetchImpl } = captureFetch();
    const { model, providerOptions } = createAgentLanguageModel(
      [textModel({ reasoning_efforts: ['low', 'medium'] })],
      'studio-chat',
      'max',
      fetchImpl,
    );
    expect(providerOptions).toEqual({});
    await generateText({ model, providerOptions, prompt: 'hi', maxRetries: 0 });
    expect(requests[0].body).not.toHaveProperty('reasoning_effort');
  });

  it('throws ManagedStreamError(model_unavailable) when the model is not in the catalog', () => {
    try {
      createAgentLanguageModel([textModel()], 'missing-model', null, vi.fn());
      expect.unreachable('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ManagedStreamError);
      expect((error as ManagedStreamError).code).toBe('model_unavailable');
    }
  });
});

describe('managedChatFetch', () => {
  it('resolves Response immediately on head, streams encoded UTF-8 chunks, and closes on end', async () => {
    tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'agent_chat_stream') {
        const channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
        queueMicrotask(() => {
          channel.emit({ type: 'head', status: 200, content_type: 'text/event-stream; charset=utf-8' });
          channel.emit({ type: 'chunk', text: 'data: {"text":"你好' });
          channel.emit({ type: 'chunk', text: '世界"}\n\n' });
          channel.emit({ type: 'end' });
        });
      }
      return undefined;
    });

    const customFetch = managedChatFetch('studio-chat');
    const response = await customFetch('https://managed.lumina.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'studio-chat', messages: [{ role: 'user', content: 'hi' }] }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(await response.text()).toBe('data: {"text":"你好世界"}\n\n');
    expect(tauri.invoke).toHaveBeenCalledWith('agent_chat_stream', expect.objectContaining({
      publicModelId: 'studio-chat',
      bodyJson: JSON.stringify({ model: 'studio-chat', messages: [{ role: 'user', content: 'hi' }] }),
    }));
  });

  it('resolves a JSON error Response when failed arrives before head', async () => {
    tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'agent_chat_stream') {
        const channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
        queueMicrotask(() => {
          channel.emit({ type: 'failed', error: { code: 'rate_limited', retryable: true } });
        });
      }
      return undefined;
    });

    const response = await managedChatFetch('studio-chat')('https://managed.lumina.invalid/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });

    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ error: { code: 'rate_limited' } });
  });

  it('errors the open stream with ManagedStreamError when failed arrives after head', async () => {
    tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'agent_chat_stream') {
        const channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
        queueMicrotask(() => {
          channel.emit({ type: 'head', status: 200, content_type: 'text/event-stream' });
          channel.emit({ type: 'chunk', text: 'data: partial\n\n' });
          queueMicrotask(() => {
            channel.emit({ type: 'failed', error: { code: 'auth_expired', retryable: false } });
          });
        });
      }
      return undefined;
    });

    const response = await managedChatFetch('studio-chat')('https://managed.lumina.invalid/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });

    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: partial\n\n');
    await expect(reader.read()).rejects.toMatchObject({ code: 'auth_expired', retryable: false });
  });

  it('calls agent_chat_cancel once on ReadableStream.cancel and signal abort', async () => {
    let requestId = '';
    tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'agent_chat_stream') {
        requestId = String(args.requestId);
        const channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
        queueMicrotask(() => {
          channel.emit({ type: 'head', status: 200, content_type: 'text/event-stream' });
        });
      }
      return undefined;
    });

    const controller = new AbortController();
    const response = await managedChatFetch('studio-chat')('https://managed.lumina.invalid/v1/chat/completions', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });

    await response.body!.cancel();
    controller.abort();

    const cancels = tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'agent_chat_cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0][1]).toEqual({ requestId });
  });

  it('extracts ManagedError from APICallError responseBody and nested cause', () => {
    expect(extractAgentManagedError({ responseBody: '{"error":{"code":"rate_limited"}}' }))
      .toEqual({ code: 'rate_limited', retryable: false });
    expect(extractAgentManagedError({
      message: 'Failed to process successful response',
      cause: new ManagedStreamError({ code: 'rate_limited', retryable: true }),
    })).toEqual({ code: 'rate_limited', retryable: true });
  });
});
