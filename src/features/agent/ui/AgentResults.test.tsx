// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgentThread } from '@/features/agent/application/agentThreadActions';
import { useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { subscribeOpenGlobalErrorDialog } from '@/features/app/errorDialogEvents';
import { canvasNodeFactory } from '@/features/canvas/application/canvasServices';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import i18n from '@/i18n';
import { useCanvasStore } from '@/stores/canvasStore';
import { disposeAllAgentChats, ensureAgentChat, getLoadedAgentChat } from './agentChatRegistry';
import { AgentImageGrid } from './AgentImageGrid';
import { ThreadSwitcher } from './ThreadSwitcher';

const result = (name: string) => canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, {
  imageUrl: `https://example.test/${name}.png`,
  previewImageUrl: `https://example.test/${name}-small.jpg`,
});

describe('Agent results and history', () => {
  const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  let container: HTMLDivElement;
  let root: Root;
  const click = (element: HTMLElement) => act(async () => element.click());
  const button = (text: string) => Array.from(container.querySelectorAll('button'))
    .find((item) => item.textContent?.trim() === text)!;

  beforeEach(async () => {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    useAgentUiStore.getState().resetProject('project', [], {});
    await i18n.changeLanguage('zh');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    disposeAllAgentChats();
    useAgentUiStore.getState().resetProject(null, [], {});
    useCanvasStore.getState().setCanvasData([], []);
    useCanvasStore.getState().closeImageViewer();
    delete environment.IS_REACT_ACT_ENVIRONMENT;
  });

  it('opens the chosen original, preserves result indices and locates only surviving group nodes', async () => {
    const first = result('first');
    const last = result('last');
    const failed = canvasNodeFactory.createNode(CANVAS_NODE_TYPES.exportImage, { x: 0, y: 0 }, {
      generationError: 'Image failed', imageUrl: null,
    });
    useCanvasStore.getState().setCanvasData([last, failed, first], []);
    const ids = [first.id, 'deleted', failed.id, last.id];
    const locations: string[][] = [];
    const edits: [string, number][] = [];
    const reused: [string, readonly string[]][] = [];
    const prompt = '落日下的海浪';
    await act(async () => root.render(<AgentImageGrid
      part={{
        state: 'output-available', input: { prompt, referenceNodeIds: [last.id, first.id] },
        output: {
          status: 'completed', grantedCount: ids.length, sourceNodeIds: [],
          results: ids.map((nodeId) => ({ nodeId, status: 'ready' })), budget: { limit: 4, used: 4 },
        },
      }}
      onReusePrompt={(value, refs) => reused.push([value, refs])}
      onLocate={(id) => locations.push([id])}
      onLocateGroup={(group) => locations.push(group)}
      onContinue={(id, index) => edits.push([id, index])}
    />));
    const images = container.querySelectorAll('img');
    expect(images).toHaveLength(2);
    await click(images[1]);
    expect(useCanvasStore.getState().imageViewer).toMatchObject({
      isOpen: true, currentNodeId: last.id, currentIndex: 1,
      imageList: [first.data.imageUrl, last.data.imageUrl],
    });
    expect(locations).toEqual([]);
    await act(async () => useCanvasStore.getState().closeImageViewer());
    await click(button('查看本组'));
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="定位结果 4"]')!);
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="继续修改结果 4"]')!);
    expect(locations).toEqual([[first.id, failed.id, last.id], [last.id]]);
    expect(edits).toEqual([[last.id, 3]]);

    const failures: string[] = [];
    const unsubscribe = subscribeOpenGlobalErrorDialog(({ message }) => failures.push(message));
    try {
      await click(button('重试'));
      expect(failures).toEqual([i18n.t('node.imageNode.retrySourceMissing')]);
    } finally {
      unsubscribe();
    }
    await click(button('复用提示词'));
    expect(reused).toEqual([[prompt, [last.id, first.id]]]);
    await click(button('复制提示词'));
    expect(await navigator.clipboard.readText()).toBe(prompt);
    expect(container.textContent).toContain('已复制');
  });

  it('keeps waiting notices only while the nodes are still generating and updates the count as results arrive', async () => {
    const first = result('sunset');
    const last = result('beach');
    useCanvasStore.getState().setCanvasData([first, last], []);
    for (const node of [first, last]) useCanvasStore.getState().updateNodeData(node.id, { isGenerating: true });
    await act(async () => root.render(<AgentImageGrid
      part={{ state: 'output-available', output: {
        status: 'completed', grantedCount: 2, sourceNodeIds: [], budget: { limit: 4, used: 2 },
        results: [{ nodeId: first.id, status: 'timeout' }, { nodeId: last.id, status: 'stopped_waiting' }],
      } }}
      onLocate={() => {}} onLocateGroup={() => {}} onContinue={() => {}} onReusePrompt={() => {}}
    />));
    expect(container.textContent).toContain('0 / 2');
    expect(container.textContent).toContain(i18n.t('agent.image.timeout'));
    expect(container.textContent).toContain(i18n.t('agent.image.stoppedWaiting'));
    await act(async () => useCanvasStore.getState().updateNodeData(last.id, { isGenerating: false }));
    expect(container.textContent).toContain('1 / 2');
    expect(container.textContent).not.toContain(i18n.t('agent.image.stoppedWaiting'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(last.data.previewImageUrl);
  });

  it('keeps a refused prompt available for correction without showing a result or retry', async () => {
    await i18n.changeLanguage('en');
    const prompt = 'A foggy sea at sunrise';
    const reused: [string, readonly string[]][] = [];
    await act(async () => root.render(<AgentImageGrid
      part={{ state: 'output-available', input: { prompt }, output: {
        status: 'refused', grantedCount: 0, code: 'budget_exhausted', reason: 'Limit reached', budget: { limit: 1, used: 1 },
      } }}
      onLocate={() => {}} onLocateGroup={() => {}} onContinue={() => {}}
      onReusePrompt={(value, refs) => reused.push([value, refs])}
    />));
    expect(container.textContent).toContain(i18n.t('agent.image.refused'));
    expect(container.querySelector('img')).toBeNull();
    expect(button('Retry')).toBeUndefined();
    expect(button('Prompt')).toBeDefined();
    await click(button('Prompt'));
    expect(container.textContent).toContain(prompt);
    await click(button('Reuse prompt'));
    expect(reused).toEqual([[prompt, []]]);
  });

  it('tracks live results and pending actions without loading historical transcripts', async () => {
    const ready = result('poster');
    const old = createAgentThread('project');
    const current = createAgentThread('project');
    const chat = await ensureAgentChat('project', current.id);
    useAgentUiStore.getState().addNodeOrigins({ [ready.id]: { threadId: old.id, messageId: 'output' } });
    useCanvasStore.getState().setCanvasData([ready], []);
    const store = useAgentUiStore.getState();
    await act(async () => root.render(<ThreadSwitcher
      threads={store.threads} activeThreadId={current.id} onSelect={store.setActiveThreadId}
      onRename={() => undefined} onDelete={() => undefined}
    />));
    await click(container.querySelector('button')!);
    const [activeRow, oldRow] = container.querySelectorAll('li');
    expect(oldRow.querySelector('img')?.getAttribute('src')).toBe(ready.data.previewImageUrl);
    expect(activeRow.querySelector('img')).toBeNull();

    await act(async () => {
      chat.messages = [{ id: 'approval', role: 'assistant', parts: [{
        type: 'tool-generate_image', toolCallId: 'generate', state: 'approval-requested',
        approval: { id: 'proposal' }, input: { prompt: '海浪' },
      }] }];
      useCanvasStore.getState().updateNodeData(ready.id, { isGenerating: true });
    });
    expect(activeRow.textContent).toContain('待确认');
    expect(oldRow.textContent).toContain('进行中');
    expect(oldRow.querySelector('img')).toBeNull();
    await act(async () => {
      chat.messages = [...chat.messages, { id: 'answer', role: 'user', parts: [{ type: 'text', text: '暂停' }] }];
      useCanvasStore.getState().setCanvasData([], []);
    });
    expect(activeRow.textContent).not.toContain('待确认');
    expect(oldRow.textContent).not.toContain('进行中');
    await act(async () => {
      chat.messages = [...chat.messages, { id: 'question', role: 'assistant', parts: [{
        type: 'tool-ask_user', toolCallId: 'ask', state: 'input-available',
        input: { questions: [{ id: 'size', title: '尺寸' }] },
      }] }];
    });
    expect(activeRow.textContent).toContain('待回答');
    expect(oldRow.querySelector('img')).toBeNull();
    expect(getLoadedAgentChat(old.id)).toBeUndefined();
    await click(oldRow.querySelector('button')!);
    expect(useAgentUiStore.getState().activeThreadId).toBe(old.id);
  });
});
