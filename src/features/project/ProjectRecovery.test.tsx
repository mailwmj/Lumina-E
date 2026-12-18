// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useCanvasStore } from '@/stores/canvasStore';
import { collectCanvasImagePreviewJobs } from '@/features/canvas/application/canvasImagePreviewBackfill';
import { setPausedPreviews } from './application/projectPreviews';
import i18n from '@/i18n';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { useProjectStore, type Project } from '@/stores/projectStore';
import { ProjectRecovery } from './ProjectRecovery';

it('opens without mounting images, keeps files and connections, and allows selective recovery', async () => {
  await i18n.changeLanguage('zh');
  const initial = useProjectStore.getState();
  const initialCanvas = useCanvasStore.getState();
  const project: Project = {
    id: 'safe', name: '项目', nodeCount: 2, createdAt: 0, updatedAt: 0,
    nodes: ['large', 'small'].map((name) => ({
      id: name, type: CANVAS_NODE_TYPES.upload, position: { x: 1, y: 2 },
      data: { imageUrl: '/' + name + '.png', aspectRatio: '1:1' },
    })),
    edges: [{ id: 'link', source: 'large', target: 'small' }],
    history: { past: [], future: [] }, viewport: { x: 0, y: 0, zoom: 1 },
  };
  const container = document.createElement('div');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(container);
  const root = createRoot(container);
  try {
    useProjectStore.setState({ currentProject: project, currentProjectId: project.id, safeMode: true });
    await act(async () => root.render(<ProjectRecovery />));
    expect(container.querySelector('img, video, canvas')).toBeNull();
    expect(container.textContent).toContain('large.png');
    const small = Array.from(container.querySelectorAll('label')).find(label => label.textContent?.includes('small.png'))!;
    await act(async () => small.querySelector('input')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    const state = useProjectStore.getState();
    expect(state.safeMode).toBe(false);
    expect(state.currentProject?.nodes[0].data).toMatchObject({ imageUrl: '/large.png', imagePreviewBlockedFor: '/large.png' });
    expect(state.currentProject?.nodes[1].data.imagePreviewBlockedFor).toBeFalsy();
    expect(state.currentProject?.edges).toEqual(project.edges);
    expect(state.currentProject?.history).toEqual(project.history);
    expect(project.nodes[0].data.imagePreviewBlockedFor).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    useProjectStore.setState(initial, true);
    useCanvasStore.setState(initialCanvas, true);
  }
});

it('keeps paused frames isolated after restoring the canvas from a project', () => {
  const imageUrl = '/project/large.png';
  const original = useCanvasStore.getState();
  try {
    const nodes = setPausedPreviews([{
      id: 'story', type: CANVAS_NODE_TYPES.storyboardSplit, position: { x: 0, y: 0 },
      data: { gridRows: 1, gridCols: 1, aspectRatio: '1:1', frames: [
        { id: '1', imageUrl, note: '', order: 0 },
      ] },
    }], new Set([imageUrl]));
    original.setCanvasData(nodes, []);
    expect(collectCanvasImagePreviewJobs(useCanvasStore.getState().nodes)).toEqual([]);
    const resumed = setPausedPreviews(useCanvasStore.getState().nodes, new Set());
    expect(collectCanvasImagePreviewJobs(resumed)).toEqual([
      { kind: 'storyboardFrame', nodeId: 'story', frameId: '1', imageUrl },
    ]);
  } finally {
    useCanvasStore.setState(original, true);
  }
});
