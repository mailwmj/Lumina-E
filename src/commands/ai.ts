import { recordRuntimeAction } from '@/lib/logger/runtimeEvents';
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { ManagedError } from '@/commands/managed';
import { logger } from '@/lib/logger';

export type ImageJobOutputScope =
  | { type: 'project'; project_id: string }
  | { type: 'batch_crop'; batch_id: string };

export interface LiveImageSubmission {
  nodeId: string;
  sourceId: string;
  canvasVersion: number;
  navigation: number;
  clientRequestId: string;
  expectedUnitPrice: number;
}

export interface ImageJobInput {
  live?: LiveImageSubmission;
  public_model_id: string;
  prompt: string;
  aspect_ratio: string;
  resolution: string;
  reference_images: string[];
  output_scope: ImageJobOutputScope;
  transparent_background?: boolean;
  extra_params?: Record<string, unknown> | null;
}

export type PublicJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'not_found';

export interface PublicJobRecovery {
  retry_count: number;
  next_retry_at: number | null;
  requires_manual_requery: boolean;
  last_error: ManagedError | null;
}

export interface LiveImageStatus {
  phase: 'queued' | 'generating' | 'reconciling' | 'fetching' | null;
  billing: 'pending' | 'charged' | 'uncharged';
  amountMicros: string | null;
  output: { width: number; height: number } | null;
}

export interface PublicJob {
  live?: LiveImageStatus;
  job_id: string;
  status: PublicJobStatus;
  local_path: string | null;
  error: ManagedError | null;
  recovery: PublicJobRecovery | null;
}

export interface GenerateTextRequest {
  public_model_id: string;
  text: string;
  image_paths?: string[];
  reasoning_effort?: string;
}

function buildSanitizedImageJobInput(input: ImageJobInput): ImageJobInput {
  return {
    ...(input.live && { live: input.live }),
    public_model_id: input.public_model_id,
    prompt: input.prompt,
    aspect_ratio: input.aspect_ratio,
    resolution: input.resolution,
    reference_images: [...input.reference_images],
    output_scope: input.output_scope.type === 'project'
      ? { type: 'project', project_id: input.output_scope.project_id }
      : { type: 'batch_crop', batch_id: input.output_scope.batch_id },
    ...(input.extra_params !== undefined ? { extra_params: input.extra_params } : {}),
    ...(input.transparent_background !== undefined
      ? { transparent_background: input.transparent_background }
      : {}),
  };
}

function buildSanitizedGenerateTextRequest(request: GenerateTextRequest): GenerateTextRequest {
  return {
    public_model_id: request.public_model_id,
    text: request.text,
    ...(request.image_paths && request.image_paths.length > 0
      ? { image_paths: [...request.image_paths] }
      : {}),
    ...(request.reasoning_effort ? { reasoning_effort: request.reasoning_effort } : {}),
  };
}

export function normalizeGeneratedTextResponse(result: unknown): string {
  if (typeof result !== 'string' || !result.trim()) {
    throw new Error('API 返回内容为空');
  }
  return result;
}

export async function generateText(request: GenerateTextRequest): Promise<string> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }
  const sanitized = buildSanitizedGenerateTextRequest(request);
  const result = await invoke<string>('generate_text', { request: sanitized });
  return normalizeGeneratedTextResponse(result);
}

export async function submitGenerateImageJob(input: ImageJobInput): Promise<string> {
  const sanitized = buildSanitizedImageJobInput(input);
  logger.info('[AI] submit_generate_image_job', {
    public_model_id: sanitized.public_model_id,
    aspect_ratio: sanitized.aspect_ratio,
    resolution: sanitized.resolution,
    reference_images_count: sanitized.reference_images.length,
    output_scope_type: sanitized.output_scope.type,
    tauri: isTauri(),
  });

  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }

  recordRuntimeAction('image-generate');
  const jobId = await invoke<string>('submit_generate_image_job', { input: sanitized });
  if (typeof jobId !== 'string' || !jobId.trim()) {
    throw new Error('submit_generate_image_job returned invalid job id');
  }
  return jobId.trim();
}

export async function getGenerateImageJob(jobId: string): Promise<PublicJob> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }

  const result = await invoke<PublicJob>('get_generate_image_job', { jobId });
  if (!result || typeof result !== 'object' || typeof result.status !== 'string') {
    throw new Error('get_generate_image_job returned invalid payload');
  }
  return result;
}

export async function retryGenerateImageJob(jobId: string): Promise<PublicJob> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }

  const result = await invoke<PublicJob>('retry_generate_image_job', { jobId });
  if (!result || typeof result !== 'object' || typeof result.status !== 'string') {
    throw new Error('retry_generate_image_job returned invalid payload');
  }
  return result;
}

export async function cancelGenerateImageJob(jobId: string): Promise<void> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }

  await invoke<void>('cancel_generate_image_job', { jobId });
}
