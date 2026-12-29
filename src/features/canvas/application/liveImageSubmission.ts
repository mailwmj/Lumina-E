import { v4 as uuid } from 'uuid';
import type { LiveImageSubmission } from '@/commands/ai';
import { useCanvasStore } from '@/stores/canvasStore';
import { projectNavigationVersion, confirmedProjectNodes, flushAllPendingPersists, useProjectStore } from '@/stores/projectStore';
import { isExportImageNode } from '../domain/canvasNodes';
import { flushCanvasPersist } from './canvasPersistFlush';
import { isGenerationJobCurrent } from './generationJobGuard';

export const saveFailed = '项目未保存，图片未提交，未扣费。请先保存项目再生成';

export function currentCanvas(projectId: string, canvasVersion: number) {
  const state = useProjectStore.getState();
  return state.currentProjectId === projectId && state.canvasVersion === canvasVersion;
}

export function ownsSubmission(projectId: string, item: LiveImageSubmission) {
  return currentCanvas(projectId, item.canvasVersion)
    && isGenerationJobCurrent(item.nodeId, requestHandle(projectId, item));
}

function requestHandle(projectId: string, item: LiveImageSubmission) {
  return `request:${projectId}:${item.clientRequestId}`;
}

export function assertSubmissionCurrent(projectId: string, item: LiveImageSubmission) {
  const { edges } = useCanvasStore.getState();
  if (item.navigation !== projectNavigationVersion() || !ownsSubmission(projectId, item) || useProjectStore.getState().persistError
    || !edges.some(edge => edge.source === item.sourceId && edge.target === item.nodeId)) {
    throw new Error(saveFailed);
  }
}

export async function saveLiveRequests(
  projectId: string, canvasVersion: number, sourceId: string,
  nodes: readonly string[], expectedUnitPrice: number
): Promise<LiveImageSubmission[]> {
  if (!currentCanvas(projectId, canvasVersion)) throw new Error(saveFailed);
  const outputs = nodes.map(nodeId => ({
    nodeId, sourceId, canvasVersion, navigation: projectNavigationVersion(), expectedUnitPrice, clientRequestId: uuid(),
  }));
  for (const output of outputs) {
    useCanvasStore.getState().updateNodeDataWithoutHistory(output.nodeId, {
      generationJobId: requestHandle(projectId, output), generationSubmitting: true, liveBilling: 'pending',
    });
  }
  if (!flushCanvasPersist() || !await flushAllPendingPersists()) throw new Error(saveFailed);
  const saved = confirmedProjectNodes();
  for (const output of outputs) {
    assertSubmissionCurrent(projectId, output);
    const node = saved.find(n => n.id === output.nodeId);
    if (!isExportImageNode(node) || node.data.generationJobId !== requestHandle(projectId, output)) {
      throw new Error(saveFailed);
    }
  }
  return outputs;
}
