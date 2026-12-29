// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import Studio from './Studio';
import { webSession } from './session';

vi.mock('@/features/canvas/Canvas', () => ({ Canvas: () => null }));
vi.mock('@/useAppShell', () => ({ useAppShell: () => ({ openSettings: vi.fn() }) }));
vi.mock('@/commands/managed', () => ({ managedRestore: vi.fn() }));

beforeEach(() => {
  vi.stubEnv('MODE', 'web');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('parent', {});
});

afterEach(() => {
  history.replaceState(null, '', '/studio/');
  webSession.setState({ status: 'idle' });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['', '?p=project'])('shows the matching workspace before authentication resolves at /studio/%s', async search => {
  history.replaceState(null, '', '/studio/' + search);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Studio />));
    expect(container.querySelector('dialog')).toBeNull();
    if (search) {
      expect(container.querySelector('.project-library')).toBeNull();
      expect(container.querySelector('button[aria-label="' + i18n.t('titleBar.back') + '"]')).toBeTruthy();
      expect(container.querySelector('main[aria-busy=true]')).toBeTruthy();
    } else {
      expect(container.querySelector('.project-library h1')?.textContent).toBe(i18n.t('settings.sectionCanvas'));
      expect(container.querySelector('.project-skeleton')).toBeTruthy();
    }
    for (const status of ['expired', 'changed', 'unavailable', 'error'] as const) {
      await act(async () => webSession.setState({ status }));
      expect(container.querySelector('dialog[open] [role=status]')?.textContent).toBe(i18n.t(`studio.${status}`));
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
