// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentStreamEvent } from '@/commands/managed';
import { managedChatFetch, ManagedStreamError } from './agentModelFactory';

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

beforeEach(() => {
  tauri.invoke.mockReset();
});

describe('managedChatFetch with native Response', () => {
  it.each([204, 205, 304])('resolves null-body Response for status %i without throwing or hanging', async (status) => {
    let channel: MockChannelInstance<AgentStreamEvent> | null = null;
    tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'agent_chat_stream') {
        channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      }
      return undefined;
    });

    const fetchPromise = managedChatFetch('studio-chat')('https://managed.lumina.invalid/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });

    let settleCount = 0;
    let resolvedResponse: Response | undefined;
    fetchPromise.then((res) => {
      settleCount += 1;
      resolvedResponse = res;
    }, () => {
      settleCount += 1;
    });

    let caught: unknown;
    try {
      channel!.emit({ type: 'head', status, content_type: 'application/json' });
    } catch (error) {
      caught = error;
    }
    channel!.emit({ type: 'failed', error: { code: 'upstream_error', retryable: false } });
    await Promise.resolve();
    await Promise.resolve();

    expect(caught).toBeUndefined();
    expect(settleCount).toBe(1);
    expect(resolvedResponse?.status).toBe(status);
    expect(resolvedResponse?.body).toBeNull();
  });

  it.each([101, 199, 600])('rejects and cancels once when native Response rejects invalid status %i', async (status) => {
    let channel: MockChannelInstance<AgentStreamEvent> | null = null;
    let requestId = '';
    tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'agent_chat_stream') {
        requestId = String(args.requestId);
        channel = args.onEvent as MockChannelInstance<AgentStreamEvent>;
      }
      return undefined;
    });

    const fetchPromise = managedChatFetch('studio-chat')('https://managed.lumina.invalid/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });

    let settleCount = 0;
    let rejectedError: unknown;
    fetchPromise.then(() => {
      settleCount += 1;
    }, (err) => {
      settleCount += 1;
      rejectedError = err;
    });

    let caught: unknown;
    try {
      channel!.emit({ type: 'head', status, content_type: 'application/json' });
    } catch (error) {
      caught = error;
    }
    channel!.emit({ type: 'failed', error: { code: 'upstream_error', retryable: false } });
    await Promise.resolve();
    await Promise.resolve();

    expect(caught).toBeUndefined();
    expect(settleCount).toBe(1);
    expect(rejectedError).toBeInstanceOf(ManagedStreamError);
    expect((rejectedError as ManagedStreamError).code).toBe('upstream_error');
    const cancelCalls = tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'agent_chat_cancel');
    expect(cancelCalls).toHaveLength(1);
    expect(cancelCalls[0][1]).toEqual({ requestId });
  });
});
