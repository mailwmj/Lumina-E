import { invoke } from '@tauri-apps/api/core';

export interface FeedbackDraft {
  message: string;
  screenshots: string[];
}

const errors = ['not_configured', 'logs_unavailable', 'invalid_draft', 'invalid_image', 'rate_limited', 'delivery_failed'] as const;
export type FeedbackError = typeof errors[number];

export function feedbackError(reason: unknown): FeedbackError {
  return errors.find((code) => code === reason) ?? 'delivery_failed';
}

export function readDiagnostics() {
  return invoke<string>('feedback_diagnostics');
}

export function downloadFeedbackLogs() {
  return invoke<string>('download_feedback_logs');
}

export function submitFeedback(draft: FeedbackDraft) {
  return invoke<string>('submit_feedback', { draft });
}

export async function readScreenshots(files: File[], remaining: number): Promise<string[]> {
  if (files.length > remaining || files.some((file) =>
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > 8 * 1024 * 1024
  )) {
    throw new DOMException('Invalid screenshot', 'DataError');
  }
  return Promise.all(files.map((file) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new DOMException('Read aborted', 'AbortError'));
    reader.readAsDataURL(file);
  })));
}
