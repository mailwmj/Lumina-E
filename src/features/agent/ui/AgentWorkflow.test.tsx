// @vitest-environment happy-dom
import { Chat } from '@ai-sdk/react';
import { ReactFlowProvider } from '@xyflow/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentThread } from '@/features/agent/application/agentThreadActions';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { updateWorkflow } from '@/features/agent/application/tools/updateWorkflow';
import { prepareWorkflowChunk } from '@/features/agent/application/workflowChat';
import { getAgentDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { buildWorkflow } from '@/features/canvas-agent/application/workflowBuild';
import { writeReceipt } from '@/features/canvas-agent/application/workflowReceipts';
import { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { WorkflowContext } from '@/features/canvas-agent/hooks/workflowContext';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { AgentConversation } from './AgentConversation';

describe('workflow cards in the creative assistant', () => {
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const projectId = 'studio';
  let root: Root;
  let container: HTMLDivElement;
  const canvas = useCanvasStore.getState;
  const button = (text: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
  const click = (element: HTMLElement) => act(async () => element.click());

  beforeEach(async () => {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    useAgentUiStore.getState().resetProject(projectId, [], {});
    useProjectStore.setState({ currentProjectId: projectId, currentProject: {
      id: projectId, name: 'Studio', nodes: [], edges: [], history: { past: [], future: [] },
      viewport: { x: 0, y: 0, zoom: 1 }, nodeCount: 0, createdAt: 1, updatedAt: 1,
    } });
    useManagedSessionStore.setState({ status: 'authenticated', session: { account: {
      user_id: 'studio-user', display_name: 'User', enterprise_name: '', username: 'user', must_change_password: false,
    } } });
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'text', display_name: 'Text', capability: 'text',
      supports_tools: true, supports_vision: true, sort_order: 0,
    }, {
      public_model_id: 'image', display_name: 'Studio image', capability: 'image', sort_order: 1,
      options: { resolutions: ['2K'], aspect_ratios: ['3:4'], default_resolution: '2K', default_aspect_ratio: '3:4' },
    }, {
      public_model_id: 'film', display_name: 'Studio film', capability: 'video', sort_order: 2,
      options: {
        aspect_ratios: ['16:9'], resolutions: ['720p'], durations: [5], default_duration: 5,
        default_resolution: '720p', default_aspect_ratio: '16:9', min_images: 1, max_images: 3,
        max_videos: 0, max_audios: 0, max_total: 3, modes: ['reference'],
        reference_landscape_only: false, billing_unit: 'second', sale_prices: { '720p': 2700 },
      },
    }]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    canvas().setCanvasData([], []);
    useProjectStore.setState({ currentProjectId: null, currentProject: null });
    useAgentUiStore.getState().resetProject(null, [], {});
    useManagedCatalogStore.getState().clear();
    useManagedSessionStore.setState({ session: null, status: 'idle' });
    localStorage.clear();
    sessionStorage.clear();
    delete environment.IS_REACT_ACT_ENVIRONMENT;
  });

  async function open(parts: CanvasAgentUIMessage['parts']) {
    const thread = createAgentThread(projectId);
    const chat = new Chat<CanvasAgentUIMessage>({ id: thread.id, messages: parts.length ? [{ id: 'a', role: 'assistant', parts }] : [] });
    await act(async () => root.render(
      <WorkflowContext.Provider value={new WorkflowRuns()}>
        <ReactFlowProvider><AgentConversation chat={chat} thread={thread} /></ReactFlowProvider>
      </WorkflowContext.Provider>,
    ));
    return chat;
  }

  const shots = [{ id: 'door', label: '开门', image: { prompt: '冬日的暖光', outputCount: 2 as const }, video: { prompt: '缓缓推近' } }];
  async function build() {
    return buildWorkflow({ type: 'build_workflow', projectId, baseRevision: 'r', shots }, () => {
      expect(useProjectStore.getState().currentProjectId).toBe(projectId);
    });
  }

  async function proposal(nodeIds: string[]): Promise<CanvasAgentUIMessage['parts'][number]> {
    const chunk = await prepareWorkflowChunk({
      type: 'tool-input-available', toolName: 'run_workflow', toolCallId: 'run', input: { nodeIds },
    }, projectId);
    if (chunk.type !== 'tool-input-available') throw new Error('Expected workflow input');
    return {
      type: 'tool-run_workflow', toolCallId: 'run', state: 'approval-requested',
      approval: { id: 'review' }, input: chunk.input as { nodeIds: string[] },
    };
  }

  const settle = () => act(async () => new Promise(resolve => window.setTimeout(resolve, 250)));

  it('suggests a storyboard before any images are attached without submitting it', async () => {
    const chat = await open([]);
    await click(button('规划分镜并串联图生视频'));
    expect(getAgentDraft(useAgentUiStore.getState(), chat.id).text).toContain('图生视频节点');
    expect(chat.messages).toHaveLength(0);
  });

  it('locates a stage in a built shot and marks removed nodes without submitting jobs', async () => {
    const output = await build();
    await open([{ type: 'tool-build_workflow', toolCallId: 'setup', input: { shots }, state: 'output-available', output }]);
    expect(container.textContent).toContain('开门');
    expect(container.textContent).toContain('未发起生成');
    await click(button('视频'));
    expect(canvas().selectedNodeId).toBe(output.shots[0].video!.nodeId);
    expect(canvas().nodes.every(node => !node.data.isGenerating)).toBe(true);
    await act(async () => canvas().setCanvasData([], []));
    expect(container.textContent).toContain('已从画布删除');
  });

  it.each([undefined, {}, { items: 'invalid' }])('can decline but never approve a missing or malformed review (%j)', async review => {
    const output = await build();
    const input = { nodeIds: [output.shots[0].image!.nodeId], review };
    const chat = await open([{
      type: 'tool-run_workflow', toolCallId: 'run', state: 'approval-requested',
      approval: { id: 'review' }, input,
    }]);
    expect(button('确认生成')?.disabled).toBe(true);
    await click(button('取消'));
    expect(chat.messages[0].parts[0]).toMatchObject({ state: 'approval-responded', approval: { approved: false } });
  });

  it('locates an edited video without triggering generation or creating a duplicate', async () => {
    const [shot] = (await build()).shots;
    const nodeId = shot.video!.nodeId;
    const input = { updates: [{ nodeId, prompt: '仰拍' }] };
    const output = updateWorkflow(input, new WorkflowRuns());
    await open([{ type: 'tool-update_workflow', toolCallId: 'update', state: 'output-available', input, output }]);
    await click(button(i18n.t('agent.workflow.updated', { count: 1 })));
    expect(canvas().selectedNodeId).toBe(nodeId);
    expect(canvas().nodes.find(node => node.id === nodeId)?.data.prompt).toBe('仰拍');
    expect(canvas().nodes).toHaveLength(3);
  });

  it('checks the signed shot details and estimates before approving both steps in the SDK', async () => {
    const [shot] = (await build()).shots;
    const chat = await open([await proposal([shot.image!.nodeId, shot.video!.nodeId])]);
    await settle();
    for (const text of ['冬日的暖光', '缓缓推近', 'Studio image', 'Studio film', '720p', '5 秒', '预计消耗 13.5 积分', '积分暂时无法估算', '第 1 张']) {
      expect(container.textContent).toContain(text);
    }
    expect(container.querySelector('button[aria-label^="图片1"]')).toBeNull();
    expect(button('确认生成').disabled).toBe(false);
    await click(button('确认生成'));
    expect(chat.messages[0].parts[0]).toMatchObject({ state: 'approval-responded', approval: { approved: true } });
  });

  it('shows the full image and video quote inside the approval button and prices standalone images', async () => {
    const catalog = useManagedCatalogStore.getState();
    catalog.setModels(catalog.models.map(model => model.capability === 'image' ? {
      ...model, options: { resolutions: ['2K'], aspect_ratios: ['3:4'], image_prices: { generate: { '*': 1500 }, edit: {} } },
    } : model));
    const [shot] = (await build()).shots;
    await open([{
      type: 'tool-generate_image', toolCallId: 'still', state: 'approval-requested',
      approval: { id: 'standalone' }, input: { prompt: 'Sunlight' },
    }, await proposal([shot.image!.nodeId, shot.video!.nodeId])]);
    await settle();
    expect(button('1.5').title).toBe('生成 · 预计消耗 1.5 积分');
    expect(button('16.5').title).toBe('确认生成 · 预计消耗 16.5 积分');
  });

  it('labels an ungenerated input in its exact ordered reference slot', async () => {
    const [reference] = canvas().addNodeBatch([{
      type: CANVAS_NODE_TYPES.upload, position: { x: 0, y: 0 }, data: { imageUrl: 'https://example.test/first.png' },
    }]);
    const { shots: [shot] } = await buildWorkflow({
      type: 'build_workflow', projectId, baseRevision: 'r',
      shots: [{ ...shots[0], video: { prompt: '用@图片2的光影', references: [reference, '$image'] } }],
    }, () => expect(useProjectStore.getState().currentProjectId).toBe(projectId));
    await open([await proposal([shot.image!.nodeId, shot.video!.nodeId])]);
    const label = i18n.t('agent.workflow.pendingImage', { index: 2 });
    const placeholder = button(label);
    expect(placeholder).toBeDefined();
    await click(placeholder);
    expect(canvas().selectedNodeId).toBe(shot.image!.nodeId);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.test/first.png');
  });

  it('disables approval when the canvas changes and accepts revision text instead', async () => {
    const [shot] = (await build()).shots;
    const chat = await open([await proposal([shot.image!.nodeId])]);
    await settle();
    expect(button('确认生成').disabled).toBe(false);
    await act(async () => canvas().updateNodeData(shot.image!.nodeId, { prompt: '夏日' }));
    expect(button('确认生成').disabled).toBe(true);
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('重新核对');
    await click(button('修改方案'));
    await act(async () => useAgentUiStore.getState().setDraftText(chat.id, '改成冷光'));
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true })));
    expect(chat.messages[0].parts[0]).toMatchObject({ state: 'approval-responded', approval: { approved: false, reason: '改成冷光' } });
  });

  it('targets a mixed image and workflow review and reports missing candidates in English', async () => {
    await i18n.changeLanguage('en');
    const [shot] = (await build()).shots;
    const chat = await open([{
      type: 'tool-generate_image', toolCallId: 'other', state: 'approval-requested',
      approval: { id: 'standalone' }, input: { prompt: 'Sunlight' },
    }, await proposal([shot.video!.nodeId])]);
    expect(container.textContent).toContain(i18n.t('node.videoGen.validation.workflow_candidate_required'));
    expect(button('Confirm generation').disabled).toBe(true);
    await act(async () => useAgentUiStore.getState().setDraftText(chat.id, 'Run images first'));
    expect(container.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    await click([...container.querySelectorAll('button')].filter(b => b.textContent === 'Edit plan')[1]);
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true })));
    expect(chat.messages[0].parts[0]).toMatchObject({ state: 'approval-requested' });
    expect(chat.messages[0].parts[1]).toMatchObject({ approval: { approved: false, reason: 'Run images first' } });
  });

  it('does not queue a paid approval behind another generation card in the same step', async () => {
    const [shot] = (await build()).shots;
    const chat = await open([{
      type: 'tool-generate_image', toolCallId: 'still', state: 'approval-requested',
      approval: { id: 'standalone' }, input: { prompt: 'Sunlight' },
    }, await proposal([shot.image!.nodeId, shot.video!.nodeId])]);
    await settle();
    expect(button('生成').disabled).toBe(true);
    expect(button('确认生成').disabled).toBe(true);
    expect(container.textContent).toContain('合并');
    await click(button('生成'));
    await click(button('确认生成'));
    expect(chat.messages[0].parts).toMatchObject([{ state: 'approval-requested' }, { state: 'approval-requested' }]);
    await click(button('取消'));
    await settle();
    expect(button('确认生成').disabled).toBe(false);
    expect(chat.messages[0].parts[1]).toMatchObject({ state: 'approval-requested' });
    await click(button('取消'));
    expect(chat.messages[0].parts).toMatchObject([{ approval: { approved: false } }, { approval: { approved: false } }]);
  });

  it('shows completed results, replaces a candidate in place and keeps the selection after a move', async () => {
    const [shot] = (await build()).shots;
    const source = shot.image!.nodeId;
    const target = shot.video!.nodeId;
    const ids = canvas().addNodeBatch(['one', 'two'].map(name => ({
      type: CANVAS_NODE_TYPES.exportImage, position: { x: 0, y: 0 }, data: { imageUrl: 'https://example.test/' + name + '.png' },
    })));
    ids.forEach(id => canvas().addEdge(source, id));
    const requestId = 'isolated';
    const record = [{ nodeId: source, kind: 'image', status: 'submitted', resultNodeIds: ids }];
    await writeReceipt({ requestId, userId: 'studio-user', projectId }, JSON.stringify(record), true);
    const receipt = await new WorkflowRuns().status({ projectId, requestId });
    await open([{ type: 'tool-workflow_status', toolCallId: 'progress', state: 'output-available', input: { requestId }, output: receipt }]);
    expect(container.textContent).toContain('已完成 1 / 1 步');
    const inputs = () => canvas().edges.filter(edge => edge.target === target).map(edge => edge.source);
    await click(button('用于视频'));
    expect(inputs()).toEqual([ids[0]]);
    await click(button('用于视频'));
    expect(inputs()).toEqual([ids[1]]);
    await act(async () => canvas().updateNodePosition(ids[1], { x: 300, y: -300 }));
    expect(inputs()).toEqual([ids[1]]);
    await click(container.querySelector('button[aria-label="定位结果 2"]')!);
    expect(canvas().selectedNodeId).toBe(ids[1]);
  });

  it('keeps a single current status card and explains blocked stages without leaking internal errors', async () => {
    const [shot] = (await build()).shots;
    const requestId = 'blocked';
    const nodeIds = [shot.image!.nodeId, shot.video!.nodeId];
    const record = [
      { nodeId: nodeIds[0], kind: 'image', status: 'failed', resultNodeIds: [] },
      { nodeId: nodeIds[1], kind: 'video', status: 'blocked', resultNodeIds: [] },
    ];
    await writeReceipt({ requestId, userId: 'studio-user', projectId }, JSON.stringify(record), true);
    const receipt = await new WorkflowRuns().status({ projectId, requestId });
    await open([
      { type: 'tool-run_workflow', toolCallId: 'request', state: 'output-available', input: { nodeIds }, output: { ...receipt, grantedCount: 2 } },
      { type: 'tool-workflow_status', toolCallId: 'query', state: 'output-available', input: { requestId }, output: receipt },
      { type: 'tool-workflow_status', toolCallId: 'failure', state: 'output-error', input: { requestId },
        errorText: JSON.stringify({ code: 'workflow_request_not_found', diagnostic: '/private/secret.jpg' }) },
    ]);
    await settle();
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.textContent).toContain(i18n.t('agent.workflow.issue.blocked'));
    expect(container.textContent).toContain(i18n.t('agent.workflow.unavailable'));
    expect(container.textContent).not.toContain('secret');
  });

  it('recovers an interrupted approval by reading the original receipt instead of resubmitting', async () => {
    const [shot] = (await build()).shots;
    const requestId = 'agent-recover';
    const nodeId = shot.image!.nodeId;
    const step = { nodeId, kind: 'image' as const, resultNodeIds: [], results: [], status: 'unknown' as const };
    const output = { projectId, requestId, completed: 0, total: 1, grantedCount: 2, steps: [step] };
    const chat = await open([{
      type: 'tool-run_workflow', toolCallId: 'resume', state: 'output-available', input: { nodeIds: [nodeId] }, output,
    }]);
    await settle();
    expect(container.textContent).toContain('避免重复提交');
    expect(container.textContent).toContain('无法读取最新进度');
    await writeReceipt({ requestId, userId: 'studio-user', projectId }, JSON.stringify([
      { nodeId, kind: 'image', status: 'failed', resultNodeIds: [] },
    ]), true);
    await click(button('刷新进度'));
    await settle();
    expect(container.textContent).toContain('生成失败');
    expect(container.textContent).not.toContain('无法读取最新进度');
    expect(chat.messages[0].parts).toHaveLength(1);
    expect(canvas().nodes).toHaveLength(3);
  });
});
