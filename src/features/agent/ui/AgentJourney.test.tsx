// @vitest-environment happy-dom
import { Chat } from '@ai-sdk/react';
import { ReactFlowProvider } from '@xyflow/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentThread } from '@/features/agent/application/agentThreadActions';
import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';
import { getAgentDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { AgentConversation } from './AgentConversation';
import { addDraftFiles, draftRefFromNode } from './agentDraftRefs';

describe('creative work in AgentConversation', () => {
  let root: Root;
  let container: HTMLElement;
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

  beforeEach(async () => {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    useAgentUiStore.getState().resetProject('studio', [], {});
    useManagedCatalogStore.getState().setModels([{
      public_model_id: 'text', display_name: 'Text', capability: 'text',
      supports_tools: true, supports_vision: true, sort_order: 0,
    }, {
      public_model_id: 'image', display_name: 'Image', capability: 'image', sort_order: 1,
      supports_edit: true, max_reference_images: 2,
      options: { resolutions: ['2K'], aspect_ratios: ['3:4'], default_resolution: '2K', default_aspect_ratio: '3:4' },
    }]);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useCanvasStore.getState().setCanvasData([], []);
    useAgentUiStore.getState().resetProject(null, [], {});
    useManagedCatalogStore.getState().clear();
    delete environment.IS_REACT_ACT_ENVIRONMENT;
  });

  async function open(messages: CanvasAgentUIMessage[]) {
    const thread = createAgentThread('studio');
    const chat = new Chat<CanvasAgentUIMessage>({ id: thread.id, messages });
    await act(async () => root.render(
      <ReactFlowProvider><AgentConversation chat={chat} thread={thread} /></ReactFlowProvider>,
    ));
    return chat;
  }

  function proposal(id: string): CanvasAgentUIMessage {
    return {
      id: 'proposal', role: 'assistant', parts: [{
        type: 'tool-generate_image', toolCallId: 'tool-' + id, state: 'approval-requested',
        approval: { id }, input: { prompt: '冬日的暖光', aspectRatio: '3:4' },
      }],
    };
  }

  it('adds a suggestion to the editable draft without sending or losing the attached images', async () => {
    const chat = await open([]);
    await act(async () => {
      for (const name of ['服装', '背景']) {
        useCanvasStore.getState().addNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, {
          imageUrl: 'https://example.test/' + name + '.png', displayName: name,
        });
      }
      useAgentUiStore.getState().addDraftRefs(chat.id, useCanvasStore.getState().nodes.map(node => draftRefFromNode(node)!));
      useAgentUiStore.getState().setDraftText(chat.id, '保留衣服');
    });
    const combine = [...container.querySelectorAll('button')].find(button => button.textContent === i18n.t('agent.empty.combine'));
    await act(async () => combine!.click());
    const draft = getAgentDraft(useAgentUiStore.getState(), chat.id);
    expect(draft.text).toContain('保留衣服');
    expect(draft.text).toContain('【图片1】');
    expect(draft.text).toContain('【图片2】');
    expect(draft.refs.map(ref => ref.nodeId)).toEqual(useCanvasStore.getState().nodes.map(node => node.id));
    expect(document.activeElement).toBe(container.querySelector('form textarea'));
    expect(chat.messages).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('treats a composer reply to a proposal as a revision without approving generation', async () => {
    const chat = await open([proposal('review')]);
    await act(async () => useAgentUiStore.getState().setDraftText(chat.id, '换成冷光'));
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true })));
    expect(chat.messages).toHaveLength(1);
    expect(chat.messages[0].parts[0]).toMatchObject({
      state: 'approval-responded', approval: { id: 'review', approved: false, reason: '换成冷光' },
    });
    expect(getAgentDraft(useAgentUiStore.getState(), chat.id).text).toBe('');
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
  });

  it('disables sending a deleted reference until it is replaced or removed', async () => {
    const chat = await open([]);
    const canvas = useCanvasStore.getState();
    const store = useAgentUiStore.getState();
    await act(async () => {
      canvas.addNode(CANVAS_NODE_TYPES.upload, { x: 0, y: 0 }, { imageUrl: 'https://example.test/coat.png' });
      store.addDraftRefs(chat.id, [draftRefFromNode(useCanvasStore.getState().nodes[0])!]);
      store.setDraftText(chat.id, '换成冷光');
    });
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(false);
    await act(async () => canvas.setCanvasData([], []));
    expect(submit.disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(i18n.t('agent.confirm.missingRef'));
    const draft = getAgentDraft(useAgentUiStore.getState(), chat.id);
    expect(draft.text).toBe('换成冷光');
    await act(async () => store.removeDraftRef(chat.id, draft.refs[0].id));
    expect(submit.disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('marks interrupted preliminary results as background work until their nodes finish', async () => {
    const canvas = useCanvasStore.getState();
    canvas.addNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, { isGenerating: true });
    const nodeId = useCanvasStore.getState().nodes[0].id;
    await open([{
      id: 'interrupted', role: 'assistant', parts: [{
        type: 'tool-generate_image', toolCallId: 'job', state: 'output-available', preliminary: true,
        input: { prompt: '冬日的暖光' }, output: {
          status: 'completed', grantedCount: 1, sourceNodeIds: [], budget: { used: 1, limit: 4 },
          results: [{ nodeId, status: 'generating' }],
        },
      }],
    }]);
    expect(container.textContent).toContain(i18n.t('agent.image.stoppedWaiting'));
    await act(async () => canvas.updateNodeData(nodeId, {
      imageUrl: 'https://example.test/winter.png', isGenerating: false,
    }));
    expect(container.textContent).not.toContain(i18n.t('agent.image.stoppedWaiting'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.test/winter.png');
  });

  it('sends feedback only for the explicitly selected proposal in a group', async () => {
    const message = proposal('first');
    message.parts.push(...proposal('second').parts);
    const chat = await open([message]);
    await act(async () => useAgentUiStore.getState().setDraftText(chat.id, '调亮背景'));
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    const edit = [...container.querySelectorAll<HTMLButtonElement>('[data-proposal="second"] button')]
      .find(button => button.textContent === i18n.t('agent.confirm.requestChanges'));
    await act(async () => edit!.click());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(chat.messages[0].parts[0]).toMatchObject({ state: 'approval-requested' });
    expect(chat.messages[0].parts[1]).toMatchObject({
      state: 'approval-responded', approval: { id: 'second', approved: false, reason: '调亮背景' },
    });
  });

  it('reports empty image files and recovers with a bounded import without losing the draft', async () => {
    const chat = await open([]);
    const store = useAgentUiStore.getState();
    const add = (files: File[]) => addDraftFiles(chat.id, files, null, i18n.t('agent.composer.pastedImage'));
    await act(async () => {
      store.setDraftText(chat.id, '做个海报');
      await add([new File([], 'empty.png', { type: 'image/png' })]);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(i18n.t('agent.composer.readFailed'));
    await act(async () => {
      await add(Array.from({ length: 8 }, (_, index) =>
        new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], index + '.svg', { type: 'image/svg+xml' })));
    });
    expect(getAgentDraft(useAgentUiStore.getState(), chat.id).refs).toHaveLength(6);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('textarea')!.value).toBe('做个海报');
    expect(useCanvasStore.getState().nodes).toHaveLength(0);
  });

  it('does not let a missing chat model discard a draft', async () => {
    useManagedCatalogStore.getState().clear();
    const chat = await open([]);
    await act(async () => useAgentUiStore.getState().setDraftText(chat.id, '继续'));
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    expect(chat.messages).toHaveLength(0);
  });
});
