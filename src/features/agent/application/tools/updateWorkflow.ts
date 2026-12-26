import { z } from 'zod';

import { workflowToolSchemas } from '../../../../../canvas-agent/src/canvas/workflowSchema';
import {
  CANVAS_NODE_TYPES, IMAGE_SIZES, isGroupNode, isImageEditNode, isVideoGenNode, type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';
import type { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { useCanvasStore } from '@/stores/canvasStore';
import { validateWorkflowNodes } from '../workflowApproval';

const shot = workflowToolSchemas.canvas_build_workflow.shape.shots.element.shape;
const image = shot.image.unwrap().shape;
const video = shot.video.unwrap().shape;
const patch = z.strictObject({
  nodeId: workflowToolSchemas.canvas_run_workflow.shape.nodeIds.element,
  prompt: image.prompt.optional(),
  model: image.model,
  resolution: image.resolution,
  aspectRatio: image.aspectRatio,
  outputCount: image.outputCount,
  duration: video.duration,
  inputMode: video.inputMode,
}).refine(value => Object.entries(value).some(([key, field]) => key !== 'nodeId' && field !== undefined),
  'Each edit requires a changed setting.');

export const updateWorkflowInput = z.strictObject({
  updates: z.array(patch).min(1).max(48).refine(
    updates => new Set(updates.map(item => item.nodeId)).size === updates.length, 'Duplicate node ID',
  ),
});

function editNode(node: CanvasNode, update: z.infer<typeof patch>): CanvasNode {
  const { model, prompt, aspectRatio, resolution, outputCount, duration, inputMode } = update;
  const common = {
    ...(model !== undefined && { model }),
    ...(prompt !== undefined && { prompt }),
  };
  if (isImageEditNode(node)) {
    if (duration !== undefined || inputMode !== undefined) throw new Error('invalid_workflow');
    return { ...node, data: {
      ...node.data, ...common, workflowStrictModel: true,
      ...(resolution !== undefined && { size: z.enum(IMAGE_SIZES).parse(resolution) }),
      ...(aspectRatio !== undefined && { requestAspectRatio: aspectRatio }),
      ...(outputCount !== undefined && { outputCount }),
    } };
  }
  if (!isVideoGenNode(node) || node.type !== CANVAS_NODE_TYPES.autoVideo) throw new Error('unsupported_workflow_node');
  if (outputCount !== undefined) throw new Error('invalid_workflow');
  return { ...node, data: {
    ...node.data, ...common,
    ...(resolution !== undefined && { resolution }),
    ...(aspectRatio !== undefined && { aspectRatio }),
    ...(duration !== undefined && { duration }),
    ...(inputMode !== undefined && { inputMode }),
  } };
}

export function updateWorkflow(input: z.infer<typeof updateWorkflowInput>, runs: WorkflowRuns) {
  const { updates } = updateWorkflowInput.parse(input);
  const canvas = useCanvasStore.getState();
  const nodes = new Map(canvas.nodes.map(node => [node.id, node]));
  const updatedNodeIds = updates.map(update => update.nodeId);
  const stages = new Set(updatedNodeIds);
  for (const update of updates) {
    const node = nodes.get(update.nodeId);
    const group = node?.parentId ? nodes.get(node.parentId) : undefined;
    if (!node || !isGroupNode(group) || group.data.workflowGroup !== true) throw new Error('invalid_workflow_nodes');
    nodes.set(update.nodeId, editNode(node, update));
    if (isVideoGenNode(node) && node.data.workflowImageNodeId && !node.data.workflowSelectedImageId) {
      stages.add(node.data.workflowImageNodeId);
    }
  }
  const next = [...nodes.values()];
  const ids = [...stages];
  runs.assertIdle(ids);
  validateWorkflowNodes(next, canvas.edges, ids);
  canvas.applyWorkflow(next, canvas.edges);
  return { updatedNodeIds };
}
