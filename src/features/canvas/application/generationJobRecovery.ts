import { isDesktop } from '@/platform/runtime';
import type { ManagedError } from '@/commands/managed';

export interface GenerationJobRecoverySnapshot {
  retry_count: number;
  next_retry_at?: number | null;
  requires_manual_requery: boolean;
  last_error?: ManagedError | string | null;
}

export type ImageGenerationRecoveryState = 'retrying' | 'attention_required';

const MINIMUM_RECOVERY_POLL_DELAY_MS = 250;
const MAXIMUM_RECOVERY_POLL_DELAY_MS = 30_000;

export function resolveImageGenerationRecoveryState(
  recovery?: GenerationJobRecoverySnapshot | null
): ImageGenerationRecoveryState | null {
  if (!recovery) {
    return null;
  }

  return recovery.requires_manual_requery ? 'attention_required' : 'retrying';
}

export function resolveGenerationPollDelay(
  recovery: GenerationJobRecoverySnapshot | null | undefined,
  nowMs: number,
  fallbackDelayMs: number
): number {
  const nextRetryAt = recovery?.next_retry_at;
  if (typeof nextRetryAt !== 'number' || !Number.isFinite(nextRetryAt)) {
    return fallbackDelayMs;
  }

  return Math.min(
    MAXIMUM_RECOVERY_POLL_DELAY_MS,
    Math.max(MINIMUM_RECOVERY_POLL_DELAY_MS, nextRetryAt - nowMs)
  );
}

export function waitForGenerationPoll(delay: number): Promise<void> {
  if (isDesktop()) return new Promise(resolve => setTimeout(resolve, delay));
  return new Promise(resolve => {
    const resume = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', resume);
      resolve();
    };
    const visible = () => { if (!document.hidden) resume(); };
    const timer = setTimeout(resume, Math.min(delay, MAXIMUM_RECOVERY_POLL_DELAY_MS));
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', resume);
  });
}

// A confirmed refusal created no job. Preparation errors must keep any previous lookup key.
export class LiveImageRejection extends Error {}

export class VideoPreparationError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

// Request-key lookups may race a POST that has not committed yet.
export class PendingJobLookup extends Error {
  readonly retryable = true;
  constructor(readonly code: ManagedError['code']) {
    super(code);
  }
}

export async function querySubmittedJob<T>(read: () => Promise<T>, current: () => boolean, live = false): Promise<T | null> {
  let deadline = Date.now() + 120_000;
  let delay = 1000;
  do {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof PendingJobLookup)) throw error;
      // A connection failure gives no evidence about whether the job exists.
      if (live && error.code !== 'job_not_found') deadline = Date.now() + 120_000;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      await waitForGenerationPoll(Math.min(delay, remaining));
      delay = Math.min(MAXIMUM_RECOVERY_POLL_DELAY_MS, delay * 2);
    }
  } while (current());
  return null;
}
