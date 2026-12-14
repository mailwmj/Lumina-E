// @vitest-environment happy-dom
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import i18n from '@/i18n';
import { useProjectStore } from '@/stores/projectStore';
import { TitleBar } from './TitleBar';

it('shows the app name at home and only the project name in the canvas and its tooltip', ({ onTestFinished }) => {
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(() => {
    root.unmount();
    useProjectStore.setState({ currentProject: null, currentProjectId: null });
  });
  const title = () => container.querySelector<HTMLSpanElement>('span[title]');
  flushSync(() => root.render(<TitleBar />));
  expect(title()?.textContent).toBe(i18n.t('app.title'));
  flushSync(() => useProjectStore.setState({
    currentProjectId: 'test',
    currentProject: {
      id: 'test', name: '测试', createdAt: 0, updatedAt: 0, nodeCount: 0,
      nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, history: { past: [], future: [] },
    },
  }));
  const projectTitle = title();
  expect(projectTitle?.textContent).toBe('测试');
  expect(projectTitle?.title).toBe('测试');
});
