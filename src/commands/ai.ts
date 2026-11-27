import { invoke, isTauri } from '@tauri-apps/api/core';
import type { ManagedError } from '@/commands/managed';
import { logger } from '@/lib/logger';

export type ImageJobOutputScope =
  | { type: 'project'; project_id: string }
  | { type: 'batch_crop'; batch_id: string };

export interface ImageJobInput {
  public_model_id: string;
  prompt: string;
  aspect_ratio: string;
  resolution: string;
  reference_images: string[];
  output_scope: ImageJobOutputScope;
  extra_params?: Record<string, unknown> | null;
}

export type PublicJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'not_found';

export interface PublicJobRecovery {
  retry_count: number;
  next_retry_at: number | null;
  requires_manual_requery: boolean;
  last_error: ManagedError | null;
}

export interface PublicJob {
  job_id: string;
  status: PublicJobStatus;
  local_path: string | null;
  error: ManagedError | null;
  recovery: PublicJobRecovery | null;
}

export interface DiscoveredImageModel {
  id: string;
  label?: string;
}

export interface DiscoverTextModelsRequest {
  base_url: string;
  api_key: string;
}

export interface GenerateTextRequest {
  text: string;
  model: string;
  api_key: string;
  base_url: string;
  reference_images?: string[];
  reasoning_effort?: string;
}

function buildSanitizedImageJobInput(input: ImageJobInput): ImageJobInput {
  return {
    public_model_id: input.public_model_id,
    prompt: input.prompt,
    aspect_ratio: input.aspect_ratio,
    resolution: input.resolution,
    reference_images: [...input.reference_images],
    output_scope: input.output_scope.type === 'project'
      ? { type: 'project', project_id: input.output_scope.project_id }
      : { type: 'batch_crop', batch_id: input.output_scope.batch_id },
    ...(input.extra_params !== undefined ? { extra_params: input.extra_params } : {}),
  };
}

export async function discoverTextModels(
  request: DiscoverTextModelsRequest
): Promise<DiscoveredImageModel[]> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }
  return await invoke<DiscoveredImageModel[]>('discover_text_models', { request });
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
  const result = await invoke<string>('generate_text', { request });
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

export async function cancelVideoGenerationTask(
  apiKey: string,
  baseUrl: string,
  taskId: string
): Promise<void> {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 容器环境，请使用 `npm run tauri dev` 启动');
  }
  await invoke('cancel_video_generation_task', { apiKey, baseUrl, taskId });
}
