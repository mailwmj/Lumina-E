import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import { deserializeAgentMessage, serializeAgentMessage } from './agentThreadRepository';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const PREVIEW = `data:image/webp;base64,${'A'.repeat(2000)}`;

const viewImagesMessage = {
  id: 'a-1',
  role: 'assistant',
  parts: [{
    type: 'tool-view_images',
    toolCallId: 'c1',
    state: 'output-available',
    input: { nodeIds: ['n1'] },
    output: { images: [{ nodeId: 'n1', displayName: '猫', mimeType: 'image/webp', dataUrl: PREVIEW }] },
  }, {
    type: 'file',
    mediaType: 'image/png',
    url: 'data:image/png;base64,iVBORw0KGgo=',
  }],
} as unknown as UIMessage;

describe('serializeAgentMessage', () => {
  it('stores no base64 image data, only node ids and metadata', () => {
    const record = serializeAgentMessage(viewImagesMessage, 't1', 0, 1);
    expect(record.partsJson).not.toMatch(/base64/);
    expect(record.partsJson).not.toContain('dataUrl');
    expect(record.partsJson).toContain('"nodeId":"n1"');
    expect(record.partsJson).toContain('"displayName":"猫"');
  });

  it('round-trips text, metadata and order fields', () => {
    const message = {
      id: 'u-1',
      role: 'user',
      metadata: { refs: [{ nodeId: 'n1' }], requestedImageCount: 3 },
      parts: [{ type: 'text', text: '出 3 张' }],
    } as UIMessage;
    const record = serializeAgentMessage(message, 't1', 4, 99);
    expect(record).toMatchObject({ id: 'u-1', threadId: 't1', seq: 4, role: 'user', createdAt: 99 });
    expect(deserializeAgentMessage(record)).toEqual(message);
  });

  it('stores only white-label public_model_id and no upstream model name in metadata', () => {
    const message = {
      id: 'a-2',
      role: 'assistant',
      metadata: { model: 'studio-chat' },
      parts: [{ type: 'text', text: '已完成' }],
    } as unknown as UIMessage;
    const record = serializeAgentMessage(message, 't1', 5, 100);
    expect(record.metadataJson).toBe('{"model":"studio-chat"}');
    expect(record.metadataJson).not.toContain('upstream-model-a');
    expect(record.metadataJson).not.toContain('upstream.invalid');
  });

  it('strips reasoning parts on serialize and ignores legacy reasoning parts on deserialize', () => {
    const message = {
      id: 'a-3',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: '内部思考：我是 upstream-model-a', state: 'done' },
        { type: 'reasoning-file', mediaType: 'text/plain', url: 'https://upstream.invalid/r' },
        { type: 'text', text: '可见回复内容' },
        {
          type: 'tool-generate_image',
          toolCallId: 'call-1',
          state: 'output-available',
          input: { prompt: '猫' },
          output: { status: 'completed', results: [{ nodeId: 'n-img-1' }] },
        },
      ],
    } as unknown as UIMessage;

    const record = serializeAgentMessage(message, 't1', 6, 101);
    expect(record.partsJson).not.toContain('upstream-model-a');
    expect(record.partsJson).not.toContain('upstream.invalid');
    expect(record.partsJson).not.toContain('"reasoning"');
    expect(record.partsJson).not.toContain('"reasoning-file"');
    expect(record.partsJson).toContain('可见回复内容');
    expect(record.partsJson).toContain('n-img-1');

    const legacyRecord = {
      id: 'a-legacy',
      threadId: 't1',
      seq: 7,
      role: 'assistant' as const,
      partsJson: JSON.stringify([
        { type: 'reasoning', text: '旧线程里的 upstream-model-a', state: 'done' },
        { type: 'text', text: '旧回复' },
      ]),
      metadataJson: null,
      createdAt: 102,
    };
    const loaded = deserializeAgentMessage(legacyRecord);
    expect(loaded.parts).toEqual([{ type: 'text', text: '旧回复' }]);
  });
});
