import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Channel } from '@tauri-apps/api/core';
import type { LanguageModel } from 'ai';
import { v4 as uuidv4 } from 'uuid';

import {
  agentChatCancel,
  agentChatStream,
  extractManagedError,
  type AgentStreamEvent,
  type ManagedError,
  type ManagedErrorCode,
  type PublicModel,
} from '@/commands/managed';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import type { TextReasoningEffort } from '@/features/canvas/models/types';

// Fixed provider name and placeholder baseURL: all actual routing happens in Rust.
const PROVIDER_NAME = 'lumina';
const MANAGED_PLACEHOLDER_BASE_URL = 'https://managed.lumina.invalid/v1';
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface AgentLanguageModel {
  model: LanguageModel;
  providerOptions: Record<string, Record<string, string>>;
}

export class ManagedStreamError extends Error {
  readonly code: ManagedErrorCode;
  readonly retryable: boolean;

  constructor(error: ManagedError) {
    super(error.code);
    this.name = 'ManagedStreamError';
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export function mapManagedErrorToHttpStatus(code: ManagedErrorCode): number {
  switch (code) {
    case 'auth_expired':
    case 'invalid_credentials':
      return 401;
    case 'account_disabled':
    case 'password_change_required':
    case 'enterprise_suspended':
    case 'enterprise_expired':
      return 403;
    case 'model_unavailable':
      return 404;
    case 'route_changed':
      return 409;
    case 'rate_limited':
      return 429;
    case 'quota_exceeded':
      return 402;
    case 'content_filtered':
    case 'invalid_input':
    case 'weak_password':
    case 'wrong_password':
      return 400;
    case 'upstream_timeout':
      return 504;
    case 'control_plane_unavailable':
      return 503;
    case 'cancelled':
      return 499;
    case 'upstream_error':
    case 'download_failed':
    default:
      return 502;
  }
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function createManagedErrorResponse(error: ManagedError): Response {
  return new Response(
    JSON.stringify({ error: { code: error.code } }),
    {
      status: mapManagedErrorToHttpStatus(error.code),
      headers: { 'content-type': 'application/json' },
    }
  );
}

function readRequestBodyJson(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') {
    return body;
  }
  if (body instanceof Uint8Array) {
    return new TextDecoder().decode(body);
  }
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(body));
  }
  return '';
}

export function extractAgentManagedError(error: unknown, depth = 0): ManagedError | null {
  if (depth > 5 || error == null) {
    return null;
  }
  const direct = extractManagedError(error);
  if (direct) {
    return direct;
  }
  if (typeof error === 'string') {
    try {
      const parsed = JSON.parse(error) as Record<string, unknown>;
      return extractAgentManagedError(parsed, depth + 1);
    } catch {
      return null;
    }
  }
  if (typeof error !== 'object') {
    return null;
  }

  const record = error as Record<string, unknown>;
  if ('error' in record && record.error !== undefined) {
    const nested = extractAgentManagedError(record.error, depth + 1);
    if (nested) return nested;
  }
  if (typeof record.responseBody === 'string' && record.responseBody.trim()) {
    const fromBody = extractAgentManagedError(record.responseBody, depth + 1);
    if (fromBody) return fromBody;
  }
  if ('data' in record && record.data !== undefined) {
    const fromData = extractAgentManagedError(record.data, depth + 1);
    if (fromData) return fromData;
  }
  if ('cause' in record && record.cause !== undefined) {
    const fromCause = extractAgentManagedError(record.cause, depth + 1);
    if (fromCause) return fromCause;
  }
  if ('lastError' in record && record.lastError !== undefined) {
    const fromLastError = extractAgentManagedError(record.lastError, depth + 1);
    if (fromLastError) return fromLastError;
  }
  if (error instanceof Error && error.message) {
    return extractManagedError(error.message);
  }
  return null;
}

/**
 * Custom `fetch` implementation for `@ai-sdk/openai-compatible` that routes all LLM traffic
 * through Rust's `agent_chat_stream` IPC command and Tauri `Channel<AgentStreamEvent>`.
 */
export function managedChatFetch(publicModelId: string): typeof fetch {
  return (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const requestId = uuidv4();
    const bodyJson = readRequestBodyJson(init?.body);
    const encoder = new TextEncoder();

    return new Promise<Response>((resolve, reject) => {
      let responseSettled = false;
      let closed = false;
      let cancelCalled = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let pendingHighSurrogate = '';

      const cleanupAbortListener = () => {
        signal?.removeEventListener('abort', handleAbort);
      };

      const settleResolve = (response: Response) => {
        if (responseSettled) {
          return;
        }
        responseSettled = true;
        resolve(response);
      };

      const settleReject = (error: unknown) => {
        if (responseSettled) {
          return;
        }
        responseSettled = true;
        reject(error);
      };

      const cancelOnce = () => {
        if (cancelCalled || closed) {
          return;
        }
        cancelCalled = true;
        void agentChatCancel(requestId).catch(() => undefined);
      };

      const handleCancel = () => {
        cancelOnce();
        closed = true;
        cleanupAbortListener();
      };

      const handleAbort = () => {
        if (closed) {
          return;
        }
        cancelOnce();
        closed = true;
        cleanupAbortListener();
        const abortError = createAbortError();
        if (!responseSettled) {
          settleReject(abortError);
        } else if (streamController) {
          try {
            streamController.error(abortError);
          } catch {
            // Stream controller may already be closed or errored.
          }
        }
      };

      signal?.addEventListener('abort', handleAbort, { once: true });

      const channel = new Channel<AgentStreamEvent>();
      channel.onmessage = (event: AgentStreamEvent) => {
        if (closed) {
          return;
        }

        if (event.type === 'head') {
          if (responseSettled) {
            return;
          }
          if (NULL_BODY_STATUSES.has(event.status)) {
            try {
              const response = new Response(null, {
                status: event.status,
                headers: { 'content-type': event.content_type },
              });
              settleResolve(response);
            } catch {
              cancelOnce();
              closed = true;
              cleanupAbortListener();
              settleReject(new ManagedStreamError({ code: 'upstream_error', retryable: false }));
            }
            return;
          }

          let localController: ReadableStreamDefaultController<Uint8Array> | null = null;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              localController = controller;
            },
            cancel() {
              handleCancel();
            },
          });
          try {
            const response = new Response(stream, {
              status: event.status,
              headers: { 'content-type': event.content_type },
            });
            streamController = localController;
            settleResolve(response);
          } catch {
            cancelOnce();
            closed = true;
            cleanupAbortListener();
            streamController = null;
            void stream.cancel().catch(() => undefined);
            settleReject(new ManagedStreamError({ code: 'upstream_error', retryable: false }));
          }
          return;
        }

        if (event.type === 'chunk') {
          if (!streamController) {
            return;
          }
          let text = pendingHighSurrogate + event.text;
          pendingHighSurrogate = '';
          if (text.length > 0) {
            const lastCode = text.charCodeAt(text.length - 1);
            if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
              pendingHighSurrogate = text.slice(-1);
              text = text.slice(0, -1);
            }
          }
          if (text.length > 0) {
            try {
              streamController.enqueue(encoder.encode(text));
            } catch {
              // Consumer may have cancelled the stream concurrently.
            }
          }
          return;
        }

        if (event.type === 'end') {
          closed = true;
          cleanupAbortListener();
          if (streamController) {
            try {
              if (pendingHighSurrogate) {
                streamController.enqueue(encoder.encode(pendingHighSurrogate));
                pendingHighSurrogate = '';
              }
              streamController.close();
            } catch {
              // Already closed or cancelled.
            }
          } else if (!responseSettled) {
            settleResolve(new Response(null, { status: 204 }));
          }
          return;
        }

        if (event.type === 'failed') {
          closed = true;
          cleanupAbortListener();
          if (!responseSettled) {
            settleResolve(createManagedErrorResponse(event.error));
          } else if (streamController) {
            try {
              streamController.error(new ManagedStreamError(event.error));
            } catch {
              // Already closed or errored.
            }
          }
        }
      };

      void agentChatStream(requestId, publicModelId, bodyJson, channel).catch((err: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        cleanupAbortListener();
        const managed = extractManagedError(err) ?? {
          code: 'upstream_error' as const,
          retryable: false,
        };
        if (!responseSettled) {
          settleResolve(createManagedErrorResponse(managed));
        } else if (streamController) {
          try {
            streamController.error(new ManagedStreamError(managed));
          } catch {
            // Already closed or errored.
          }
        }
      });
    });
  };
}

export function createAgentLanguageModel(
  managedModels: readonly PublicModel[],
  publicModelId: string,
  reasoningEffort: TextReasoningEffort | null,
  fetchImpl?: typeof fetch,
): AgentLanguageModel {
  const resolved = resolveTextModelSelection(managedModels, publicModelId);
  if (!resolved) {
    throw new ManagedStreamError({ code: 'model_unavailable', retryable: false });
  }
  const provider = createOpenAICompatible({
    name: PROVIDER_NAME,
    baseURL: MANAGED_PLACEHOLDER_BASE_URL,
    fetch: fetchImpl ?? managedChatFetch(resolved.publicModelId),
    includeUsage: true,
    supportsMultiPartToolContent: true,
  });

  const effectiveReasoningEffort = reasoningEffort
    && resolved.reasoningEfforts.includes(reasoningEffort)
    ? reasoningEffort
    : null;

  return {
    model: provider.chatModel(resolved.publicModelId),
    // Send reasoning_effort only when supported by the selected model; Rust request_profile maps provider specifics.
    providerOptions: effectiveReasoningEffort
      ? { [PROVIDER_NAME]: { reasoningEffort: effectiveReasoningEffort } }
      : {},
  };
}
