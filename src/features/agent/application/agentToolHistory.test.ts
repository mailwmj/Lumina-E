import { convertToModelMessages } from 'ai';
import { describe, expect, it } from 'vitest';

import { deserializeAgentMessage, serializeAgentMessage } from '@/features/agent/infrastructure/agentThreadRepository';
import { withoutIncompleteToolCalls } from './agentChatTransport';
import type { CanvasAgentUIMessage } from './canvasAgent';

describe('tool history when resuming a conversation', () => {
  const answer = { lettering: { selected: [], custom: '保留原字样，补一张细节图' } };
  const reply: CanvasAgentUIMessage = {
    role: 'assistant', id: 'reply', parts: [
      { type: 'step-start' },
      { type: 'text', text: '需要确认一个细节' },
      { type: 'tool-ask_user', toolCallId: 'invalid-question', state: 'output-error', input: undefined, errorText: 'invalid' },
      { type: 'step-start' },
      { type: 'tool-generate_image', toolCallId: 'invalid-plan', state: 'output-error', input: undefined, errorText: 'invalid' },
      { type: 'step-start' },
      {
        type: 'tool-ask_user', toolCallId: 'question', state: 'output-available',
        input: { questions: [{ id: 'lettering', title: '文字怎么处理？' }] }, output: answer,
      },
    ],
  };

  it.each(['live', 'restored'])('sends the confirmed answer without malformed calls or orphan results (%s)', async (mode) => {
    const message = mode === 'live' ? reply
      : deserializeAgentMessage<CanvasAgentUIMessage>(serializeAgentMessage(reply, 'thread', 1, 1));
    const before = structuredClone(message);
    const history = await convertToModelMessages(withoutIncompleteToolCalls([message]));
    const parts = history.flatMap((item) => typeof item.content === 'string' ? [] : [...item.content]);
    expect(parts.filter(part => part.type === 'tool-call').map(part => part.toolCallId)).toEqual(['question']);
    expect(parts.filter(part => part.type === 'tool-result')).toMatchObject([
      { toolCallId: 'question', output: { type: 'json', value: answer } },
    ]);
    expect(parts).toContainEqual(expect.objectContaining({ type: 'text', text: '需要确认一个细节' }));
    expect(message).toEqual(before);
  });

  it('retains failed executions with valid input so the model can address the failure', async () => {
    const message: CanvasAgentUIMessage = {
      id: 'attempt', role: 'assistant', parts: [{
        type: 'tool-generate_image', toolCallId: 'failed', state: 'output-error',
        input: { prompt: '展示衣服的细节' }, errorText: 'failed',
      }],
    };
    expect(withoutIncompleteToolCalls([message])).toEqual([message]);
  });
});
