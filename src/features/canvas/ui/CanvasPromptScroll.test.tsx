// @vitest-environment happy-dom
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

// @ts-expect-error node builtins are outside the app type program.
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

import '@/i18n';
import { ImageReferencePromptInput } from './ImageReferencePromptInput';

it.each([
  { platform: 'macos', focused: false, expected: 'hidden' },
  { platform: 'macos', focused: true, expected: 'auto' },
  { platform: 'default', focused: false, expected: 'auto' },
])('uses overflow-y $expected for $platform canvas prompts with focus=$focused', async ({
  platform, focused, expected,
}) => {
  const css = readFileSync('src/index.css', 'utf8');
  const style = document.createElement('style');
  const processor = postcss([tailwindcss({
    content: ['src/features/canvas/ui/ImageReferencePromptInput.tsx'],
  })]);
  style.textContent = (await processor.process(css, { from: undefined })).css;
  document.head.append(style);
  const canvas = document.createElement('div');
  canvas.className = 'canvas-surface';
  const node = document.createElement('div');
  node.className = 'react-flow__node';
  canvas.append(node);
  document.body.append(canvas);
  const root = createRoot(node);
  const html = document.documentElement;
  html.dataset.platform = platform;
  try {
    flushSync(() => root.render(
      <ImageReferencePromptInput
        value={'long prompt\n'.repeat(40)}
        imageInputs={[]}
        placeholder=""
        ariaLabel="prompt"
        onValueChange={() => {}}
      />
    ));
    const prompt = node.querySelector<HTMLElement>('[role="textbox"]')!;
    if (focused) prompt.focus();
    expect(getComputedStyle(prompt).overflowY).toBe(expected);
  } finally {
    root.unmount();
    canvas.remove();
    style.remove();
    delete html.dataset.platform;
  }
});
