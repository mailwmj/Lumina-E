// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES, type CanvasNode, type CanvasNodeData } from '@/features/canvas/domain/canvasNodes';
import { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { writeReceipt } from '@/features/canvas-agent/application/workflowReceipts';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useProjectStore } from '@/stores/projectStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { latestWorkflowReceipt, withReferenceContext } from './referenceContext';

function node(type: CanvasNode['type'], id: string, data: Partial<CanvasNodeData>): CanvasNode {
  return { ...canvasNodeFactory.createNode(type, { x: 0, y: 0 }, data), id };
}

function contextText(message: { parts: Array<{ type: string; text?: string }> }): string {
  return message.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

const transcript = [
  { role: 'user', metadata: { refs: [{ nodeId: 'upload-1' }] }, parts: [{ type: 'text', text: '把它变成水彩' }] },
  {
    role: 'assistant',
    parts: [{
      type: 'tool-generate_image',
      state: 'output-available',
      output: { sourceNodeIds: ['gen-1'], results: [{ nodeId: 'result-1', status: 'ready' }] },
    }],
  },
  { role: 'user', metadata: { refs: [] }, parts: [{ type: 'text', text: '再暖一点' }] },
];

describe('withReferenceContext', () => {
  it('maps referenced images to 图片N with node id and name', () => {
    const nodes = [node(CANVAS_NODE_TYPES.upload, 'upload-1', { imageUrl: 'a.png', displayName: '猫' })];
    const [first] = withReferenceContext(transcript, nodes);
    expect(contextText(first)).toContain('图片1 = upload-1 (猫)');
  });

  it('reports the live state of agent-made nodes after the user edited the canvas by hand', () => {
    const nodes = [
      node(CANVAS_NODE_TYPES.upload, 'upload-1', { imageUrl: 'a.png' }),
      node(CANVAS_NODE_TYPES.imageEdit, 'gen-1', { prompt: '用户手改后的提示词', model: 'm1' }),
      node(CANVAS_NODE_TYPES.exportImage, 'result-1', { isGenerating: true }),
    ];
    const last = withReferenceContext(transcript, nodes)[2];
    expect(contextText(last)).toContain('gen-1');
    expect(contextText(last)).toContain('用户手改后的提示词');
    expect(contextText(last)).toContain('result-1');
    expect(contextText(last)).toMatch(/result-1 \([^)]*\): generating/);
  });

  it('tells the model when the user deleted an agent-made node', () => {
    const last = withReferenceContext(transcript, [])[2];
    expect(contextText(last)).toContain('result-1: deleted by the user');
  });

  it('preserves result numbering after a deletion and distinguishes a revised plan from a new task', () => {
    const messages = [
      transcript[0],
      { role: 'assistant', parts: [{
        type: 'tool-generate_image', state: 'output-available',
        output: { results: [{ nodeId: 'old' }, { nodeId: 'kept' }] },
      }] },
      { role: 'user', metadata: { revisionOf: 'plan', refs: [{ nodeId: 'kept' }] }, parts: [] },
    ];
    const last = withReferenceContext(messages, [node(CANVAS_NODE_TYPES.exportImage, 'kept', { imageUrl: 'b.png' })])[2];
    expect(contextText(last)).toContain('[Latest results]\n1 = old\n2 = kept');
    expect(contextText(last)).toContain('[Revise proposal] plan');
    expect(contextText(last)).toContain('old: deleted by the user');
  });

  it('adds the canvas state only to the newest user message and leaves the input untouched', () => {
    const before = JSON.stringify(transcript);
    const [first] = withReferenceContext(transcript, []);
    expect(contextText(first)).not.toContain('[Current canvas state]');
    expect(JSON.stringify(transcript)).toBe(before);
  });

  it('keeps ordinary visual instructions but never appends paths, credentials or private diagnostics', () => {
    const nodes = [
      node(CANVAS_NODE_TYPES.upload, 'upload-1', { displayName: 'C:\\private\\shot.png' }),
      node(CANVAS_NODE_TYPES.imageEdit, 'gen-1', {
        prompt: '3/4 view, f/2.8, warm light', model: 'public-model',
      }),
      node(CANVAS_NODE_TYPES.exportImage, 'result-1', { generationError: 'Failure at /private/result' }),
      node(CANVAS_NODE_TYPES.group, 'shot', { displayName: '/private/sequence' }),
      node(CANVAS_NODE_TYPES.autoVideo, 'clip', {
        model: 'Bearer private-model', prompt: '慢推\nfile:///private/story.png\nhttps://host?token=private',
      }),
    ];
    const messages = [transcript[0], transcript[1], {
      role: 'assistant', parts: [{ type: 'tool-build_workflow', state: 'output-available',
        output: { shots: [{ groupId: 'shot', video: { nodeId: 'clip' } }] } }],
    }, transcript[2]];
    const augmented = withReferenceContext(messages, nodes);
    expect(JSON.stringify(augmented)).not.toMatch(/private|Bearer|https:|file:/);
    expect(contextText(augmented[3])).toContain('3/4 view, f/2.8, warm light');
    expect(contextText(augmented[3])).toContain('慢推');
    expect(contextText(augmented[3])).toContain('failed');
  });

  it('never offers an older image after a workflow started, and uses only its own ordered results', () => {
    const workflow = (type: string, requestId: string, ids: string[]) => ({
      role: 'assistant', parts: [{ type, state: 'output-available', output: { requestId, steps: [
        { kind: 'image', resultNodeIds: ids }, { kind: 'video', resultNodeIds: ['movie'] },
      ] } }],
    });
    const ordered = [...transcript.slice(0, 2), workflow('tool-run_workflow', 'new', [])];
    const pending = withReferenceContext([...ordered, transcript[2]], []);
    expect(contextText(pending[3])).not.toContain('[Latest results]');
    expect(contextText(pending[3])).toContain('new');
    const complete = withReferenceContext([...ordered, workflow('tool-workflow_status', 'new', ['first', 'second']),
      workflow('tool-workflow_status', 'older', ['unrelated']), transcript[2]], [
      node(CANVAS_NODE_TYPES.exportImage, 'second', { imageUrl: 'ready.png' }),
    ]);
    expect(contextText(complete[5])).toContain('[Latest results]\n1 = first\n2 = second');
    expect(contextText(complete[5])).toContain('first: deleted by the user');
    expect(contextText(complete[5])).toContain('second (结果图片): ready');
    expect(contextText(complete[5])).not.toMatch(/unrelated|3 = movie/);
  });

  it('recovers a later batch from real receipts even when no status tool was used', async () => {
    const projectId = 'workflow-context';
    const userId = 'owner';
    const requestId = 'current';
    const runs = new WorkflowRuns();
    const results = [crypto.randomUUID(), crypto.randomUUID()];
    const step = { kind: 'image', nodeId: crypto.randomUUID(), status: 'submitted', resultNodeIds: results };
    const messages = [...transcript.slice(0, 2), { role: 'assistant', parts: [{
      type: 'tool-run_workflow', state: 'output-available',
      output: { requestId, steps: [{ ...step, resultNodeIds: [] }] },
    }] }, transcript[2]];
    useManagedSessionStore.setState({ status: 'authenticated', session: { account: {
      user_id: userId, display_name: 'User', enterprise_name: '', username: 'user', must_change_password: false,
    } } });
    useProjectStore.setState({ currentProjectId: projectId, currentProject: {
      id: projectId, name: 'Review', nodes: [], edges: [], history: { past: [], future: [] },
      viewport: { x: 0, y: 0, zoom: 1 }, nodeCount: 0, createdAt: 1, updatedAt: 1,
    } });
    const nodes = results.map(id => node(CANVAS_NODE_TYPES.exportImage, id, { imageUrl: '/private/shot.png' }));
    useCanvasStore.getState().setCanvasData(nodes, []);
    try {
      const missing = await latestWorkflowReceipt(messages, runs, projectId);
      expect(contextText(withReferenceContext(messages, nodes, missing)[3])).toContain('[Latest workflow]');
      expect(await writeReceipt({ projectId, userId, requestId }, JSON.stringify([step]), true)).toBe(true);
      const live = await latestWorkflowReceipt(messages, runs, projectId);
      const text = contextText(withReferenceContext(messages, nodes, live)[3]);
      expect(text).toContain(`[Latest results]\n1 = ${results[0]}\n2 = ${results[1]}`);
      expect(text).not.toContain('private');
      await expect(latestWorkflowReceipt(messages, runs, 'different')).rejects.toThrow('project_changed');
    } finally {
      runs.dispose();
      useCanvasStore.getState().setCanvasData([], []);
      useProjectStore.setState({ currentProjectId: null, currentProject: null });
      useManagedSessionStore.setState({ session: null, status: 'idle' });
      localStorage.clear();
    }
  });
});
