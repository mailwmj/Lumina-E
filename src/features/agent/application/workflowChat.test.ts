// @vitest-environment happy-dom
import { Chat } from '@ai-sdk/react';
import { convertToModelMessages, readUIMessageStream, type UIMessageChunk } from 'ai';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { buildWorkflow } from '@/features/canvas-agent/application/workflowBuild';
import { deserializeAgentMessage, serializeAgentMessage } from '../infrastructure/agentThreadRepository';
import type { CanvasAgentUIMessage } from './canvasAgent';
import { AgentChatTransport, agentToolChunks, shouldResumeAfterToolOutput, withoutIncompleteToolCalls } from './agentChatTransport';
import { approvedWorkflows, removeWorkflowReview } from './workflowChat';

const projectId = 'local-workflow-chat';
const question: CanvasAgentUIMessage = { role: 'user', id: 'u', parts: [{ type: 'text', text: '做一段视频' }] };
const request = { projectId, requestId: 'agent-approval-1' };

beforeEach(() => {
  useProjectStore.setState({ currentProjectId: projectId, currentProject: {
    id: projectId, name: 'Shots', nodes: [], edges: [], history: { past: [], future: [] },
    viewport: { x: 0, y: 0, zoom: 1 }, nodeCount: 0, createdAt: 1, updatedAt: 1,
  } });
  useManagedSessionStore.setState({ status: 'authenticated', session: { account: {
    user_id: 'tester', display_name: 'User', enterprise_name: '', username: 'user', must_change_password: false,
  } } });
  useManagedCatalogStore.getState().setModels([{
    public_model_id: 'text', display_name: 'Chat', capability: 'text', supports_tools: true, sort_order: 0,
  }, {
    public_model_id: 'film', display_name: 'Movie', capability: 'video', sort_order: 1,
    options: {
      aspect_ratios: ['16:9'], resolutions: ['720p'], durations: [5], default_duration: 5,
      default_resolution: '720p', default_aspect_ratio: '16:9', min_images: 0, max_images: 1,
      max_videos: 0, max_audios: 0, max_total: 1, modes: ['text'],
      reference_landscape_only: false, billing_unit: 'second', sale_prices: { '720p': 3000 },
    },
  }]);
});

afterEach(() => {
  useCanvasStore.getState().setCanvasData([], []);
  useProjectStore.setState({ currentProject: null, currentProjectId: null });
  useManagedCatalogStore.getState().clear();
  useManagedSessionStore.setState({ session: null, status: 'idle' });
  localStorage.clear();
});

async function proposal() {
  const built = await buildWorkflow({
    type: 'build_workflow', projectId, baseRevision: 'initial',
    shots: [{ id: '01', video: { prompt: 'Pan across the lake.' } }],
  }, () => expect(useProjectStore.getState().currentProjectId).toBe(projectId));
  const nodeIds = [built.shots[0].video!.nodeId];
  const call = { toolCallId: 'run', toolName: 'run_workflow' };
  const input = { nodeIds, review: { fingerprint: 'untrusted' } };
  const frames: UIMessageChunk[] = [
    { type: 'start', messageId: 'a' }, { type: 'start-step' },
    { type: 'tool-input-start', ...call },
    { type: 'tool-input-available', ...call, input },
    { type: 'tool-approval-request', toolCallId: 'run', approvalId: 'approval-1', inputSchemaInput: input },
    { type: 'finish-step' }, { type: 'finish' },
  ];
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) { frames.forEach(frame => controller.enqueue(frame)); controller.close(); },
  }).pipeThrough(agentToolChunks(projectId));
  let message: CanvasAgentUIMessage | undefined;
  for await (const update of readUIMessageStream<CanvasAgentUIMessage>({ stream })) message = update;
  const record = serializeAgentMessage(message!, 'thread', 1, 100);
  expect(record.partsJson).not.toContain('untrusted');
  const restored = deserializeAgentMessage<CanvasAgentUIMessage>(record);
  const runs = new WorkflowRuns();
  const chat = new Chat<CanvasAgentUIMessage>({
    id: 'thread', messages: [question, restored],
    transport: new AgentChatTransport(() => ({ llmModelId: 'text', imageModelId: null, imageResolution: null }),
      { workspace: { projectId, runs } }),
    sendAutomaticallyWhen: shouldResumeAfterToolOutput,
  });
  return { chat, runs, restored, nodeIds };
}

it('requires a local decision, keeps the preview private and never runs superseded or denied proposals', async () => {
  const { chat, runs, restored } = await proposal();
  expect(approvedWorkflows(restored).size).toBe(0);
  expect(JSON.stringify(restored)).toContain('"estimate":1.5');
  const modelInput = await convertToModelMessages([{ ...restored, parts: restored.parts.map(removeWorkflowReview) }]);
  expect(JSON.stringify(modelInput)).not.toContain('fingerprint');
  const closed = withoutIncompleteToolCalls([restored, question]);
  expect(closed[0].parts).toContainEqual(expect.objectContaining({
    type: 'tool-run_workflow', state: 'approval-responded', approval: { id: 'approval-1', approved: false },
  }));
  await chat.addToolApprovalResponse({ id: 'approval-1', approved: false });
  expect(shouldResumeAfterToolOutput({ messages: chat.messages })).toBe(false);
  await expect(runs.status(request)).rejects.toThrow('workflow_request_not_found');
  expect(useCanvasStore.getState().nodes).toHaveLength(2);
});

it('executes a confirmed video through the SDK even with external MCP off and reports the native gateway failure', async () => {
  const { chat, runs, nodeIds } = await proposal();
  await chat.addToolApprovalResponse({ id: 'approval-1', approved: true });
  // The desktop gateway is unavailable in this isolated WebView. No paid request can leave it.
  await expect.poll(async () => (await runs.status(request)).steps[0].status).toBe('failed');
  const receipt = await runs.status(request);
  expect(receipt.steps[0]).toMatchObject({ nodeId: nodeIds[0], kind: 'video' });
  expect(receipt.steps[0].resultNodeIds).toHaveLength(1);
  await expect.poll(() => chat.messages[1].parts.some(part =>
    part.type === 'tool-run_workflow' && part.state === 'output-available')).toBe(true);
  runs.dispose();
});

it('treats interrupted approvals as uncertain instead of cancelled or eligible for resubmission', async () => {
  const { restored, nodeIds } = await proposal();
  const interrupted: CanvasAgentUIMessage = { ...restored, parts: restored.parts.map(part =>
    part.type === 'tool-run_workflow' && part.state === 'approval-requested'
      ? { ...part, state: 'approval-responded', approval: { ...part.approval, approved: true } }
      : part) };
  const recovered = withoutIncompleteToolCalls([interrupted, question])[0];
  expect(recovered.parts).toContainEqual(expect.objectContaining({
    type: 'tool-run_workflow', state: 'output-available', output: expect.objectContaining({
      ...request, steps: [expect.objectContaining({ status: 'unknown', nodeId: nodeIds[0] })],
    }),
  }));
  expect(approvedWorkflows(recovered).size).toBe(0);
  expect(shouldResumeAfterToolOutput({ messages: [recovered] })).toBe(false);
});

it('keeps the workflow error and submits nothing if the shot changes after the preview', async () => {
  const { chat, runs, nodeIds } = await proposal();
  useCanvasStore.getState().updateNodeData(nodeIds[0], { prompt: 'Edited on canvas' });
  await chat.addToolApprovalResponse({ id: 'approval-1', approved: true });
  await expect.poll(() => chat.messages[1].parts.find(part =>
    part.type === 'tool-run_workflow' && part.state === 'output-error')).toMatchObject({ errorText: 'workflow_changed' });
  await expect(runs.status(request)).rejects.toThrow('workflow_request_not_found');
  expect(useCanvasStore.getState().nodes).toHaveLength(2);
  runs.dispose();
});
