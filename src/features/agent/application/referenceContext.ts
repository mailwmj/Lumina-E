import { z } from 'zod';
import { readAgentImageState } from '@/features/agent/application/agentImageState';
import type { AgentMessageMetadata } from '@/features/agent/domain/types';
import { CANVAS_NODE_TYPES, type CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import type { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';

interface ContextMessagePart {
  type: string;
  state?: string;
  output?: unknown;
}

interface ContextMessage {
  role: string;
  metadata?: unknown;
  parts: ContextMessagePart[];
}

const generator = z.object({ nodeId: z.string() });
const built = z.object({ shots: z.array(z.object({
  groupId: z.string(), image: generator.optional(), video: generator.optional(),
})) });
const submitted = z.object({
  requestId: z.string().min(1).max(160),
  steps: z.array(z.object({
    kind: z.enum(['image', 'video']), resultNodeIds: z.array(z.string()).max(4),
  })).max(48),
});
const generated = z.object({ sourceNodeIds: z.array(z.string()).optional(), results: z.array(generator).optional() });
type Receipt = z.infer<typeof submitted>;

function latestImageBatch(messages: readonly ContextMessage[], live: Receipt | undefined) {
  const updates = new Map<string, Receipt>();
  for (const part of messages.flatMap(message => message.parts).reverse()) {
    if (part.state !== 'output-available') continue;
    if (part.type === 'tool-generate_image') {
      const images = generated.safeParse(part.output).data?.results;
      if (images?.length) return { ids: images.map(item => item.nodeId) };
    }
    if (part.type !== 'tool-run_workflow' && part.type !== 'tool-workflow_status') continue;
    const receipt = submitted.safeParse(part.output).data;
    if (!receipt) continue;
    const { requestId } = receipt;
    if (part.type === 'tool-workflow_status') {
      if (!updates.has(requestId)) updates.set(requestId, receipt);
      continue;
    }
    if (!receipt.steps.some(step => step.kind === 'image')) continue;
    const current = live?.requestId === requestId ? live : updates.get(requestId) ?? receipt;
    const rows = current.steps.filter(step => step.kind === 'image');
    // A partial run must not shift ordinal references to another shot, or to a previous run.
    const ids = rows.some(row => !row.resultNodeIds.length) ? [] : rows.flatMap(row => row.resultNodeIds);
    return { requestId, ids };
  }
}

export async function latestWorkflowReceipt(
  messages: readonly ContextMessage[], runs: WorkflowRuns, projectId: string,
): Promise<Receipt | undefined> {
  const requestId = latestImageBatch(messages, undefined)?.requestId;
  if (!requestId) return;
  try {
    return await runs.status({ projectId, requestId });
  } catch (error) {
    if (!(error instanceof Error) || !['workflow_request_not_found', 'workflow_receipt_storage_failed'].includes(error.message)) {
      throw error;
    }
    // Keep the latest request visible for status recovery without reusing potentially stale results.
    return { requestId, steps: [] };
  }
}

function createdNodeIds(part: ContextMessagePart): string[] {
  if (part.type === 'tool-build_workflow') {
    const output = built.safeParse(part.output);
    return output.success ? output.data.shots.flatMap(shot =>
      [shot.groupId, ...(shot.image ? [shot.image.nodeId] : []), ...(shot.video ? [shot.video.nodeId] : [])]) : [];
  }
  if (part.type !== 'tool-generate_image') return [];
  const output = generated.safeParse(part.output).data;
  return [...(output?.sourceNodeIds ?? []), ...(output?.results ?? []).map(result => result.nodeId)];
}

/** A status query can reveal late results, but cannot claim another thread’s work. */
export function agentNodeSources<M extends ContextMessage>(messages: readonly M[]) {
  const sources = new Map<string, M>();
  const submissions = new Map<string, M>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts) {
      if (part.state !== 'output-available') continue;
      if (part.type === 'tool-run_workflow' || part.type === 'tool-workflow_status') {
        const receipt = submitted.safeParse(part.output).data;
        if (!receipt) continue;
        if (part.type === 'tool-run_workflow') submissions.set(receipt.requestId, message);
        const source = submissions.get(receipt.requestId);
        if (source) {
          for (const step of receipt.steps) for (const id of step.resultNodeIds) sources.set(id, source);
        }
        continue;
      }
      for (const id of createdNodeIds(part)) sources.set(id, message);
    }
  }
  return sources;
}

export function collectAgentNodeIds(messages: readonly ContextMessage[]): string[] {
  return [...agentNodeSources(messages).keys()];
}

// Keep ordinary creative notation (3/4, f/2.8) while dropping private lines auto-added from the canvas.
function canvasText(value: string): string {
  const location = /:\/\/|\\|(?:^|[^\p{L}\p{N}])\/\S|\/(?:Users|home|private|var|tmp|Volumes)\/|data:[^,:\s]*;base64,/iu;
  const credential = /\b(?:authorization|bearer|api[_-]?key|token|secret|password|cookie|sk-[\w-]{10,})\b/i;
  return value.split(/\r?\n/).map(line =>
    location.test(line) || credential.test(line) ? '[omitted]' : line).join('\n');
}

function describeNode(nodes: readonly CanvasNode[], id: string): string {
  const node = nodes.find((candidate) => candidate.id === id);
  const nodeId = canvasText(id);
  if (!node) {
    return `${nodeId}: deleted by the user`;
  }
  const name = canvasText(resolveNodeDisplayName(node.type, node.data));
  if (node.type === CANVAS_NODE_TYPES.group) return `${nodeId} (${name}): shot group`;
  if (node.type === CANVAS_NODE_TYPES.autoVideo) {
    const data = node.data as { prompt?: string; model?: string; workflowSelectedImageId?: string };
    const selected = canvasText(data.workflowSelectedImageId ?? '-');
    const prompt = JSON.stringify(canvasText(data.prompt ?? ''));
    return `${nodeId} (${name}): video generator, model ${canvasText(data.model ?? '-')}, selected image ${selected}, prompt ${prompt}`;
  }
  if (node.type === CANVAS_NODE_TYPES.exportVideo) {
    const data = node.data as { videoUrl?: string; generationError?: string; isGenerating?: boolean };
    const status = data.isGenerating ? 'running' : data.generationError ? 'failed' : data.videoUrl ? 'ready' : 'unavailable';
    return `${nodeId} (${name}): video ${status}`;
  }
  if (node.type === CANVAS_NODE_TYPES.imageEdit) {
    const data = node.data as { prompt?: string; model?: string };
    return `${nodeId} (${name}): generation node, model ${canvasText(data.model ?? '-')}, prompt ${JSON.stringify(canvasText(data.prompt ?? ''))}`;
  }
  const state = readAgentImageState(nodes, id);
  return `${nodeId} (${name}): ${state.status}`;
}

function referenceLines(nodes: readonly CanvasNode[], metadata: AgentMessageMetadata): string[] {
  return (metadata.refs ?? []).map((ref, index) => {
    const node = nodes.find((candidate) => candidate.id === ref.nodeId);
    const name = node ? resolveNodeDisplayName(node.type, node.data) : 'deleted';
    return `图片${index + 1} = ${canvasText(ref.nodeId)} (${canvasText(name)})`;
  });
}

/**
 * Returns a copy for the model only (never persisted): every user message gets its 图片N
 * mapping, and the newest one also gets the live state of referenced and agent-made nodes,
 * so manual canvas edits since the last turn reach the model.
 */
export function withReferenceContext<M extends ContextMessage>(
  messages: readonly M[], nodes: readonly CanvasNode[], receipt?: Receipt,
): M[] {
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf('user');
  const agentNodeIds = collectAgentNodeIds(messages);
  const latest = latestImageBatch(messages, receipt);

  return messages.map((message, index) => {
    if (message.role !== 'user') return message;
    const metadata = (message.metadata ?? {}) as AgentMessageMetadata;
    const sections: string[] = [];
    if (metadata.revisionOf) sections.push(`[Revise proposal] ${canvasText(metadata.revisionOf)}`);
    const refs = referenceLines(nodes, metadata);
    if (refs.length) {
      sections.push(`[Referenced images]\n${refs.join('\n')}`);
    }
    if (index === lastUserIndex) {
      if (latest?.ids.length) {
        const ids = latest.ids.map((nodeId, order) => `${order + 1} = ${canvasText(nodeId)}`);
        sections.push(`[Latest results]\n${ids.join('\n')}`);
      } else if (latest?.requestId) {
        sections.push(`[Latest workflow] Image results unavailable. Check workflow_status for ${canvasText(latest.requestId)} before selecting images.`);
      }
      const watched = [...new Set([...(metadata.refs ?? []).map(ref => ref.nodeId), ...agentNodeIds, ...(latest?.ids ?? [])])];
      if (watched.length) {
        sections.push(`[Current canvas state]\n${watched.map((nodeId) => describeNode(nodes, nodeId)).join('\n')}`);
      }
    }
    if (!sections.length) return message;
    return { ...message, parts: [...message.parts, { type: 'text', text: sections.join('\n\n') }] };
  });
}
