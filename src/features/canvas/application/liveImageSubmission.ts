import { v4 as uuid } from 'uuid';
import type { LiveImageSubmission } from '@/commands/ai';
import { useCanvasStore } from '@/stores/canvasStore';
import { projectNavigationVersion, confirmedProjectNodes, flushAllPendingPersists, useProjectStore } from '@/stores/projectStore';
import { useShallow } from 'zustand/react/shallow';
import { IMAGE_OUTPUT_COUNTS, isExportImageNode, type CanvasEdge, type CanvasNode } from '../domain/canvasNodes';
import { flushCanvasPersist } from './canvasPersistFlush';
import { LiveImageRejection } from './generationJobRecovery';
import { isGenerationJobCurrent } from './generationJobGuard';

const saveFailed = '图片未提交，请先保存项目再生成';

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
  const outputs = nodes.map(nodeId => {
    const previous = useCanvasStore.getState().nodes.find(n => n.id === nodeId);
    const handle = isExportImageNode(previous) && previous.data.generationJobId;
    const prefix = `request:${projectId}:`;
    const clientRequestId = handle && handle.startsWith(prefix) ? handle.slice(prefix.length) : uuid();
    return { nodeId, sourceId, canvasVersion, navigation: projectNavigationVersion(), expectedUnitPrice, clientRequestId };
  });
  for (const output of outputs) {
    useCanvasStore.getState().updateNodeDataWithoutHistory(output.nodeId, {
      generationJobId: requestHandle(projectId, output), generationSubmitting: true, liveBilling: 'pending',
      liveJobId: undefined, liveAmountMicros: null, livePhase: null, liveCancelled: false,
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

export function liveSubmissionFailure(nodeId: string, error: unknown, message: string) {
  const node = useCanvasStore.getState().nodes.find(n => n.id === nodeId);
  return {
    generationSubmitting: false, liveBilling: 'uncharged' as const, generationErrorRetryable: true,
    generationError: message + '（未扣费）',
    generationJobId: error instanceof LiveImageRejection || !isExportImageNode(node) ? null : node.data.generationJobId,
  };
}

// Returning to the generator always shows the price for the remaining outputs.
export function liveOutputs(sourceId: string, { nodes, edges }: { nodes: CanvasNode[]; edges: CanvasEdge[] }) {
  const targets = new Set(edges.filter(e => e.source === sourceId).map(e => e.target));
  const outputs = nodes.filter(isExportImageNode).filter(node => targets.has(node.id) && node.data.liveBilling);
  if (outputs.some(({ data }) => data.isGenerating && (
    data.generationSubmitting || data.generationJobId?.startsWith('request:') || data.livePhase === 'reconciling'
  ))) return null;
  // Several batches can fail together. Only reserve keys for outputs the gateway will submit.
  return outputs.filter(({ data }) => !data.isGenerating && data.liveBilling === 'uncharged'
    && data.generationErrorRetryable && !data.imageUrl && data.generationError)
    .slice(0, Math.max(...IMAGE_OUTPUT_COUNTS)).map(node => node.id);
}

export function useLiveOutputs(sourceId: string, live: boolean) {
  return useCanvasStore(useShallow(state => live ? liveOutputs(sourceId, state) : []));
}
