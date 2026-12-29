import { z } from 'zod';
import { v4 as uuid, validate } from 'uuid';
import type { ImageJobInput, PublicJob } from '@/commands/ai';
import type { PublicRelayJob, SubmitVideoJobRequest } from '@/commands/relay';
import { LiveImageRejection, PendingJobLookup, VideoPreparationError } from '@/features/canvas/application/generationJobRecovery';
import { assetUrl, canvasAssetId } from '@/platform/assetUrl';
import type { Handler } from '../commands';
import { CanvasError, canvasRequest } from '../http';
import { webSession } from '../session';
import { persist } from './assets';
import { liveCatalogSchema } from './sessionCatalog';
import { waitForProject } from './projects';

const jobSchema = z.object({
  id: z.uuid(), clientRequestId: z.uuid(), kind: z.enum(['image', 'video']),
  status: z.enum(['running', 'succeeded', 'failed', 'cancelled']),
  error: z.object({ code: z.enum(['upstream_failed', 'source_not_found']), retryable: z.boolean() }).nullable(),
  output: z.object({ assetId: z.uuid() }).nullable(),
});
const liveJobSchema = jobSchema.extend({
  kind: z.literal('image'),
  phase: z.enum(['queued', 'generating', 'reconciling', 'fetching']).nullable(),
  billing: z.enum(['pending', 'charged', 'uncharged']),
  amountMicros: z.string().regex(/^(0|[1-9]\d*)$/).nullable(),
  error: z.object({
    code: z.enum(['source_not_found', 'model_unavailable', 'input_unavailable', 'upstream_rejected', 'generation_failed',
      'unknown_timeout', 'charged_failure', 'result_unavailable']),
    retryable: z.boolean(),
  }).nullable(),
  output: z.object({ assetId: z.uuid(), width: z.int().positive(), height: z.int().positive() }).nullable(),
}).refine(job =>
  (job.status === 'running') === !!job.phase && (job.status === 'succeeded') === !!job.output
  && (job.status === 'failed') === !!job.error && (!job.error?.retryable || job.billing === 'uncharged')
  && (job.billing === 'pending' ? job.amountMicros === null
    : job.amountMicros !== null && (job.billing === 'uncharged') === (job.amountMicros === '0'))
);
type Job = z.infer<typeof jobSchema> | z.infer<typeof liveJobSchema>;

async function readJob(path: '/jobs' | `/jobs/${string}`, options?: RequestInit) {
  const raw = await canvasRequest<{ billing?: string }>(path, options);
  const { useManagedCatalogStore } = await import('@/features/managed/managedCatalogStore');
  const live = raw?.billing !== undefined || useManagedCatalogStore.getState().mode === 'live';
  const result = (live ? liveJobSchema : jobSchema).safeParse(raw);
  if (!result.success || (result.data.status === 'succeeded' && !result.data.output)) {
    throw new CanvasError('upstream_error', true, 'response');
  }
  return result.data;
}

type Lookup = { projectId: string; clientRequestId: string };
type Target = { jobId: string };

function invalidInput(): never {
  throw new CanvasError('invalid_input', false, 'response');
}

function assetIds(projectId: string, sources: string[], kind: 'image' | 'video' | 'audio') {
  return Promise.all(sources.map(async source => canvasAssetId(await persist(source, projectId, kind))!));
}

function transient(error: unknown): boolean {
  return error instanceof CanvasError && (error.retryable || error.kind === 'response');
}

// Serialize once, after all uploads. A rejection of a replay cannot settle the first POST.
async function submit(request: object): Promise<Job | null> {
  const body = JSON.stringify(request);
  const live = 'expectedUnitPrice' in request;
  for (let attempt = 0; attempt < (live ? 1 : 3); attempt++) {
    if (attempt) {
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
      if (webSession.getState().status !== 'ready') return null;
    }
    try {
      return await readJob('/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
    } catch (error) {
      if (live && error instanceof CanvasError) {
        if (error.apiCode === 'idempotency_conflict') return null;
        if (error.apiCode === 'quote_changed' || error.apiCode === 'model_unavailable') {
          const result = liveCatalogSchema.safeParse(error.catalog);
          if (!result.success) throw new LiveImageRejection('价格暂时无法确认，请刷新后再试');
          const { useManagedCatalogStore } = await import('@/features/managed/managedCatalogStore');
          if (webSession.getState().status === 'ready') useManagedCatalogStore.getState().replaceLiveCatalog(result.data);
          throw new LiveImageRejection(error.apiCode === 'quote_changed'
            ? '价格已更新，请再次点击生成' : '所选模型或规格已停用，请重新选择');
        }
        if (error.apiCode === 'budget_insufficient') throw new LiveImageRejection('预算不足，请联系管理员处理。');
        if (error.code === 'input_too_large') throw new LiveImageRejection('参考图太大，请减少张数或换小一点的图片');
        if (error.status === 422) throw new LiveImageRejection('请检查图片和所选规格，再次生成');
      }
      if (!transient(error)) {
        if (attempt && error instanceof CanvasError) return null;
        throw error;
      }
    }
  }
  return null;
}

async function submitImage(input: ImageJobInput) {
  if (input.output_scope.type !== 'project' || Object.keys(input.extra_params ?? {}).length) invalidInput();
  const { useManagedCatalogStore } = await import('@/features/managed/managedCatalogStore');
  if ((useManagedCatalogStore.getState().mode === 'live') !== Boolean(input.live)) invalidInput();
  const projectId = input.output_scope.project_id;
  await waitForProject(projectId);
  const clientRequestId = input.live?.clientRequestId ?? uuid();
  const referenceAssetIds = await assetIds(projectId, input.reference_images, 'image');
  if (input.live) {
    const { assertSubmissionCurrent } = await import('@/features/canvas/application/liveImageSubmission');
    assertSubmissionCurrent(projectId, input.live);
  }
  const job = await submit({
    projectId, clientRequestId, kind: 'image', modelId: input.public_model_id, prompt: input.prompt,
    aspectRatio: input.aspect_ratio, resolution: input.resolution,
    transparentBackground: input.transparent_background ?? false,
    referenceAssetIds,
    ...(input.live && { expectedUnitPrice: input.live.expectedUnitPrice }),
  });
  // The image gateway persists one opaque string. Keep a distinct lookup handle
  // until we learn the server UUID. Never send this handle to an ID endpoint.
  return job?.id ?? `request:${projectId}:${clientRequestId}`;
}

function relay(job: Job): PublicRelayJob {
  return {
    job_id: job.id, task: 'video_generate', status: job.status, error: job.error, recovery: null,
    result: job.output ? { files: [{ role: 'video', format: 'mp4', index: null, path: assetUrl(job.output.assetId) }] } : null,
  };
}

async function submitVideo(req: SubmitVideoJobRequest & Pick<ImageJobInput, 'extra_params'>) {
  const { useManagedCatalogStore } = await import('@/features/managed/managedCatalogStore');
  if (useManagedCatalogStore.getState().mode !== 'standard' || Object.keys(req.extra_params ?? {}).length) invalidInput();
  const { project_id: projectId, params } = req;
  let imageAssetIds, videoAssetIds, audioAssetIds;
  try {
    await waitForProject(projectId);
    [imageAssetIds, videoAssetIds, audioAssetIds] = await Promise.all([
      assetIds(projectId, req.images, 'image'), assetIds(projectId, req.videos, 'video'), assetIds(projectId, req.audios, 'audio'),
    ]);
  } catch (error) {
    throw new VideoPreparationError(error);
  }
  const job = await submit({
    projectId, clientRequestId: req.client_request_id, kind: 'video', modelId: req.public_model_id,
    prompt: req.prompt, aspectRatio: params.aspect_ratio, resolution: params.resolution,
    mode: params.mode, seconds: params.seconds, imageAssetIds, videoAssetIds, audioAssetIds,
  });
  // generateVideo already persisted the key and enters lookup on uncertain submission.
  if (!job) throw new CanvasError('control_plane_unavailable', true, 'network');
  return relay(job);
}

function jobPath(id: string): `/jobs/${string}` {
  if (!validate(id)) invalidInput();
  return `/jobs/${id}`;
}

function lookupPath({ projectId, clientRequestId }: Lookup, kind: Job['kind']): `/jobs/${string}` {
  if (!validate(projectId) || !validate(clientRequestId)) invalidInput();
  return `/jobs/by-request/${clientRequestId}?projectId=${projectId}&kind=${kind}`;
}

function imagePath(id: string) {
  if (!id.startsWith('request:')) return jobPath(id);
  const [, projectId, clientRequestId] = id.split(':');
  return lookupPath({ projectId, clientRequestId }, 'image');
}

async function query(path: `/jobs/${string}`): Promise<Job> {
  const lookup = path.startsWith('/jobs/by-request/');
  while (true) {
    try {
      return await readJob(path);
    } catch (error) {
      if (!(error instanceof CanvasError)) throw error;
      if (webSession.getState().status === 'ready') {
        if (lookup && (error.status === 404 || transient(error))) throw new PendingJobLookup(error.code);
        if (error.kind === 'response') throw new CanvasError(error.code, true, 'response');
        throw error;
      }
      if (webSession.getState().status === 'changed') throw error;
      await new Promise<void>((resolve, reject) => {
        const stop = webSession.subscribe(({ status }) => {
          if (status !== 'ready' && status !== 'changed') return;
          stop();
          if (status === 'ready') resolve();
          else reject(error);
        });
      });
    }
  }
}

const getImage: Handler = async args => {
  const { jobId } = args as Target;
  const path = imagePath(jobId);
  let job;
  try {
    job = await query(path);
  } catch (error) {
    if (!(error instanceof CanvasError) || !transient(error)) throw error;
    return {
      job_id: jobId, status: 'running', local_path: null, error: null,
      recovery: { retry_count: 1, requires_manual_requery: false, next_retry_at: null, last_error: error },
    } satisfies PublicJob;
  }
  return {
    ...('billing' in job && { live: {
      phase: job.phase, billing: job.billing, amountMicros: job.amountMicros, output: job.output,
    } }),
    job_id: job.id, status: job.status, error: job.error, recovery: null,
    local_path: job.output ? assetUrl(job.output.assetId) : null,
  } satisfies PublicJob;
};

async function getVideo(jobId: string): Promise<PublicRelayJob> {
  try {
    return relay(await query(jobPath(jobId)));
  } catch (error) {
    if (!(error instanceof CanvasError) || error.status !== 404) throw error;
    return { job_id: jobId, task: 'video_generate', status: 'failed', error, recovery: null, result: null };
  }
}

async function cancel(jobId: string) {
  const id = jobId.startsWith('request:') ? (await query(imagePath(jobId))).id : jobId;
  await canvasRequest(`${jobPath(id)}/cancel`, { method: 'POST' });
}

export const generation = {
  submit_generate_image_job: args => submitImage((args as { input: ImageJobInput }).input),
  get_generate_image_job: getImage,
  retry_generate_image_job: getImage,
  cancel_generate_image_job: args => cancel((args as Target).jobId),
  submit_video_job: args => submitVideo((args as { req: SubmitVideoJobRequest }).req),
  recover_video_job: async args => relay(await query(lookupPath(args as Lookup, 'video'))),
  get_relay_job: args => getVideo((args as Target).jobId),
  cancel_relay_job: args => cancel((args as Target).jobId),
} as const satisfies Record<string, Handler>;
