import { CanvasAgentActionError } from './canvasAgentAction';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { isCanvasProgrammaticConnectionValid } from '@/features/canvas/application/canvasConnection';
import { CANVAS_NODE_TYPES as types, isImageEditNode, isUploadNode, isExportImageNode,
  type CanvasEdge, type CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { useCanvasStore } from '@/stores/canvasStore';
import type { CanvasAgentActionRequest } from '../domain/types';
import { prepareAgentImages } from './importCanvasAgentImages';
import { layoutWorkflow, type WorkflowShot } from './workflowLayout';
import { resolveWorkflowModel } from './workflowModels';

type Build = Extract<CanvasAgentActionRequest, { type: 'build_workflow' }>;

export async function buildWorkflow(request: Build, assertCurrent: () => void) {
  const batchId = crypto.randomUUID();
  const origin = { x: 0, y: 0 };
  const existing = new Map(useCanvasStore.getState().nodes.map(node => [node.id, node]));
  const imports = new Set(request.images?.map(image => image.clientId));
  const consumers = new Map<string, Set<string>>();
  for (const id of imports) {
    if (existing.has(id) || id === '$image') throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Ambiguous image clientId.');
  }

  // Resolve every shot before performing any file import or canvas mutation.
  const plans = request.shots.map((shot, index) => {
    const imageRefs = shot.image?.references ?? [];
    const videoRefs = shot.video?.references ?? (shot.video && shot.image ? ['$image'] : []);
    if (imageRefs.includes('$image') || (!shot.image && videoRefs.includes('$image'))) {
      throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Missing source for generated image.');
    }
    for (const refs of [imageRefs, videoRefs]) {
      if (new Set(refs).size !== refs.length) throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Duplicate image reference.');
      for (const id of refs) {
        if (id === '$image') continue;
        const node = existing.get(id);
        if (!imports.has(id) && (!(isImageEditNode(node) || isUploadNode(node) || isExportImageNode(node))
          || !(node.data.imageUrl || node.data.referenceImageUrl) || node.data.isGenerating || node.data.generationError)) {
          throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Reference must be a ready canvas image or imported clientId.');
        }
        const usedBy = consumers.get(id) ?? new Set<string>();
        usedBy.add(shot.id);
        consumers.set(id, usedBy);
      }
    }
    const label = [String(index + 1).padStart(2, '0'), shot.label ?? shot.id].join(' · ');
    const imageParams = shot.image && {
      ...resolveWorkflowModel('image', shot.image, imageRefs.length),
      outputCount: shot.image.outputCount ?? 1,
    };
    const videoParams = shot.video && resolveWorkflowModel('video', shot.video, videoRefs.length);
    const image = shot.image && imageParams && canvasNodeFactory.createNode(types.imageEdit, origin, {
      prompt: shot.image.prompt, model: imageParams.model, size: imageParams.resolution,
      requestAspectRatio: imageParams.aspectRatio, aspectRatio: imageParams.aspectRatio,
      outputCount: imageParams.outputCount, workflowStrictModel: true,
    });
    const video = shot.video && videoParams && canvasNodeFactory.createNode(types.autoVideo, origin, {
      prompt: shot.video.prompt, ...videoParams,
      ...(image && videoRefs.includes('$image') ? {
        workflowImageNodeId: image.id, workflowImageOrder: videoRefs.indexOf('$image'),
      } : {}),
    });
    return { shotId: shot.id, label, groupId: crypto.randomUUID(), image, video,
      imageParams, videoParams, imageRefs, videoRefs };
  });
  if ([...imports].some(id => !consumers.has(id))) throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Unused imported image.');

  const prepared = await prepareAgentImages(request.projectId, request.images ?? []);
  assertCurrent();
  const canvas = useCanvasStore.getState();
  const assets = new Map(prepared.map(({ input, prepared }) => [input.clientId,
    canvasNodeFactory.createNode(types.upload, origin, {
      ...prepared, displayName: input.displayName ?? input.clientId,
    }),
  ]));
  const nodes = [...canvas.nodes, ...assets.values()];
  const edges: CanvasEdge[] = [...canvas.edges];
  function connect(target: CanvasNode, refs: string[]) {
    nodes.push(target);
    refs.forEach((id, inputOrder) => {
      if (id === '$image') return;
      const source = assets.get(id)?.id ?? id;
      const connection = { source, target: target.id, sourceHandle: 'source', targetHandle: 'target' };
      if (!isCanvasProgrammaticConnectionValid(connection, nodes, edges)) {
        throw new CanvasAgentActionError('INVALID_WORKFLOW', 'Invalid workflow image connection.');
      }
      edges.push({ ...connection, id: crypto.randomUUID(), type: 'disconnectableEdge',
        data: { valueType: 'image', inputOrder } });
    });
  }
  const shared = [...assets].filter(([id]) => consumers.get(id)!.size > 1).map(([, node]) => node);
  const shots: WorkflowShot[] = plans.map(({ groupId, shotId, label, image, video, imageRefs, videoRefs }) => {
    if (image) connect(image, imageRefs);
    if (video) connect(video, videoRefs);
    const local = [...new Set([...imageRefs, ...videoRefs])].flatMap(id => {
      const asset = assets.get(id);
      return asset && !shared.includes(asset) ? [asset] : [];
    });
    return { batchId, groupId, shotId, label, assets: local, image, video };
  });
  const added = layoutWorkflow({ existingNodes: canvas.nodes, edges, viewport: canvas, shared, shots });
  canvas.applyWorkflow([...canvas.nodes, ...added], edges);
  return {
    batchId, nodeIdMap: Object.fromEntries([...assets].map(([id, node]) => [id, node.id])),
    shots: plans.map(({ shotId, groupId, image, video, imageParams, videoParams }) => ({
      shotId, groupId,
      image: image && imageParams && { nodeId: image.id, ...imageParams },
      video: video && videoParams && { nodeId: video.id, ...videoParams },
    })),
  };
}
