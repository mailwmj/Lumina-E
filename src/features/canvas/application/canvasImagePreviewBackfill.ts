import type {
  CanvasImageDisplayTiers,
  CanvasNode,
  CanvasNodeData,
  CanvasWorkflowNode,
  StoryboardFrameItem,
} from '@/features/canvas/domain/canvasNodes';
import {
  isExportImageNode,
  isImageEditNode,
  isUploadNode,
} from '@/features/canvas/domain/canvasNodes';

export type CanvasImagePreviewJob =
  | {
    kind: 'node';
    nodeId: string;
    imageUrl: string;
  }
  | {
    kind: 'storyboardFrame';
    nodeId: string;
    frameId: string;
    imageUrl: string;
  };

export type CanvasImageDisplayTiersJob = {
  kind: 'displayTiers';
  nodeId: string;
  imageUrl: string;
  previewImageUrl: string | null;
  referenceImageUrl: string | null;
};

export type CanvasImageBackfillJob = CanvasImagePreviewJob | CanvasImageDisplayTiersJob;

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function isImageDataNode(node: CanvasWorkflowNode): boolean {
  return isUploadNode(node) || isImageEditNode(node) || isExportImageNode(node);
}

/**
 * Display tiers need every smaller derivative in place first, so the preview
 * backfill of the same node always runs before its tier job is collected.
 */
function needsDisplayTiers(
  data: Record<string, unknown>
): data is Record<string, unknown> & { imageUrl: string } {
  const imageUrl = nonEmptyString(data.imageUrl);
  if (!imageUrl || data.imagePreviewBlockedFor === imageUrl || data.isGenerating === true) {
    return false;
  }
  if (needsDerivatives(data.imageUrl, data.previewImageUrl, data.referenceImageUrl)) {
    return false;
  }
  const displayTiers = data.displayTiers as CanvasImageDisplayTiers | null | undefined;
  return !displayTiers || displayTiers.source !== imageUrl;
}

function needsDerivatives(
  imageUrl: unknown,
  previewImageUrl: unknown,
  referenceImageUrl: unknown
): imageUrl is string {
  const source = nonEmptyString(imageUrl);
  const preview = nonEmptyString(previewImageUrl);
  const reference = nonEmptyString(referenceImageUrl);
  return Boolean(source && (!preview || !reference));
}

function getStoryboardFrames(data: CanvasWorkflowNode['data']): StoryboardFrameItem[] {
  const frames = (data as { frames?: unknown }).frames;
  return Array.isArray(frames) ? frames as StoryboardFrameItem[] : [];
}

export function getCanvasImagePreviewJobKey(job: CanvasImagePreviewJob): string {
  return job.kind === 'node'
    ? `${job.kind}:${job.nodeId}:${job.imageUrl}`
    : `${job.kind}:${job.nodeId}:${job.frameId}:${job.imageUrl}`;
}

export function collectCanvasImagePreviewJobs(
  nodes: readonly CanvasWorkflowNode[]
): CanvasImagePreviewJob[] {
  const jobs: CanvasImagePreviewJob[] = [];

  for (const node of nodes) {
    const data = node.data as Record<string, unknown>;
    if (data.imagePreviewBlockedFor !== data.imageUrl && needsDerivatives(data.imageUrl, data.previewImageUrl, data.referenceImageUrl)) {
      jobs.push({
        kind: 'node',
        nodeId: node.id,
        imageUrl: data.imageUrl,
      });
    }

    for (const frame of getStoryboardFrames(node.data)) {
      if (frame.imagePreviewBlockedFor !== frame.imageUrl && needsDerivatives(frame.imageUrl, frame.previewImageUrl, frame.referenceImageUrl)) {
        jobs.push({
          kind: 'storyboardFrame',
          nodeId: node.id,
          frameId: frame.id,
          imageUrl: frame.imageUrl,
        });
      }
    }
  }

  return jobs;
}

export function createCanvasImageDisplayTiersPatch(
  node: CanvasNode,
  job: CanvasImageDisplayTiersJob,
  tiers: CanvasImageDisplayTiers
): Partial<CanvasNodeData> | null {
  if (!isImageDataNode(node)) {
    return null;
  }
  const data = node.data as Record<string, unknown>;
  if (!needsDisplayTiers(data) || nonEmptyString(data.imageUrl) !== job.imageUrl) {
    return null;
  }
  return { displayTiers: tiers } as Partial<CanvasNodeData>;
}

export function getCanvasImageBackfillJobKey(job: CanvasImageBackfillJob): string {
  return job.kind === 'displayTiers'
    ? `${job.kind}:${job.nodeId}:${job.imageUrl}`
    : getCanvasImagePreviewJobKey(job);
}

export function collectCanvasImageDisplayTiersJobs(
  nodes: readonly CanvasWorkflowNode[]
): CanvasImageDisplayTiersJob[] {
  const jobs: CanvasImageDisplayTiersJob[] = [];

  for (const node of nodes) {
    if (!isImageDataNode(node)) {
      continue;
    }
    const data = node.data as Record<string, unknown>;
    if (!needsDisplayTiers(data)) {
      continue;
    }
    jobs.push({
      kind: 'displayTiers',
      nodeId: node.id,
      imageUrl: data.imageUrl,
      previewImageUrl: nonEmptyString(data.previewImageUrl),
      referenceImageUrl: nonEmptyString(data.referenceImageUrl),
    });
  }

  return jobs;
}

export function createCanvasImagePreviewPatch(
  node: CanvasNode,
  job: CanvasImagePreviewJob,
  derivatives: { previewImageUrl: string; referenceImageUrl: string }
): Partial<CanvasNodeData> | null {
  const data = node.data as Record<string, unknown>;
  if (job.kind === 'node') {
    if (
      data.imageUrl !== job.imageUrl
      || !needsDerivatives(data.imageUrl, data.previewImageUrl, data.referenceImageUrl)
    ) {
      return null;
    }
    return derivatives as Partial<CanvasNodeData>;
  }

  const frames = getStoryboardFrames(node.data);
  const frameIndex = frames.findIndex((frame) => frame.id === job.frameId);
  const frame = frameIndex >= 0 ? frames[frameIndex] : null;
  if (
    !frame
    || frame.imageUrl !== job.imageUrl
    || !needsDerivatives(frame.imageUrl, frame.previewImageUrl, frame.referenceImageUrl)
  ) {
    return null;
  }

  const nextFrames = frames.map((item) => (
    item.id === job.frameId ? { ...item, ...derivatives } : item
  ));
  return { frames: nextFrames } as Partial<CanvasNodeData>;
}

export function createBlockedPreviewPatch(
  node: CanvasNode,
  job: CanvasImageBackfillJob
): Partial<CanvasNodeData> | null {
  if (job.kind === 'storyboardFrame') {
    const frames = getStoryboardFrames(node.data);
    const frame = frames.find((item) => item.id === job.frameId);
    if (frame?.imageUrl !== job.imageUrl) return null;
    return {
      frames: frames.map((item) => item === frame ? { ...item, imagePreviewBlockedFor: job.imageUrl } : item),
    };
  }
  if (node.data.imageUrl !== job.imageUrl) return null;
  return { imagePreviewBlockedFor: job.imageUrl };
}
