// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { UIMessage } from 'ai';
import { collectNodeOrigins } from './agentThreadService';
import { collectAgentNodeIds } from './referenceContext';
import { resolveTurnBudget, TurnBudgetCounter } from './turnBudget';
import { buildAgentInstructions } from './agentInstructions';

describe('built-in workflow conversation history', () => {
  it('counts only submitted workflow images against the same budget as single images', () => {
    const messages = [
      { role: 'user', parts: [] },
      { role: 'assistant', parts: [
        { type: 'tool-build_workflow', state: 'output-available', output: { grantedCount: 9 } },
        { type: 'tool-run_workflow', state: 'output-available', output: { grantedCount: 2 } },
        { type: 'tool-generate_image', state: 'output-available', output: { grantedCount: 1 } },
        { type: 'tool-run_workflow', state: 'output-denied' },
      ] },
    ];
    const budget = resolveTurnBudget(messages, 4);
    expect(budget).toEqual({ used: 3, limit: 4 });
    const counter = new TurnBudgetCounter(budget.limit, budget.used);
    expect(counter.tryGrant(2)).toBe(false);
    expect(counter.tryGrant(1)).toBe(true);
    expect(counter.tryGrant(0)).toBe(true);
    expect(counter.take(1)).toBe(0);
  });

  it('honors a revised image count on a workflow proposal without resetting usage', () => {
    expect(resolveTurnBudget([
      { role: 'user', parts: [] },
      { role: 'assistant', parts: [
        { type: 'tool-generate_image', state: 'output-available', output: { grantedCount: 1 } },
        { type: 'tool-run_workflow', state: 'approval-responded', approval: { approved: false, reason: '改成 6 张' } },
      ] },
    ], 4)).toEqual({ used: 1, limit: 6 });
  });

  it('links the new group and each generator back to the message without claiming existing references', () => {
    const messages: UIMessage[] = [{
      role: 'assistant', id: 'build', parts: [{
        type: 'tool-build_workflow', toolCallId: 'create', state: 'output-available',
        input: { shots: [{ video: { references: ['original'] } }] },
        output: { shots: [{ groupId: 'group', image: { nodeId: 'frame' }, video: { nodeId: 'clip' } }] },
      }],
    }];
    expect(collectNodeOrigins('project', 'thread', messages).map(item => item.nodeId)).toEqual(['group', 'frame', 'clip']);
    expect(collectAgentNodeIds(messages)).toEqual(['group', 'frame', 'clip']);
  });

  it('explains the no-charge and approval boundaries even for a text-only model', () => {
    const rules = buildAgentInstructions({
      budget: { limit: 4, used: 0 }, requestedImageCount: null, vision: false, imageResolution: '2K',
    });
    for (const name of ['build_workflow', 'run_workflow', 'list_models', 'update_workflow', 'workflow_status', 'select_workflow_image', '$image']) {
      expect(rules).toContain(name);
    }
    expect(rules).not.toContain('view_images');
  });
});

it('attributes late result IDs only to the originating submission in this conversation', () => {
  const receipt = (requestId: string, ids: string[]) => ({ requestId, steps: [{ kind: 'video', resultNodeIds: ids }] });
  const messages: UIMessage[] = [{
    role: 'assistant', id: 'run', parts: [{
      type: 'tool-run_workflow', toolCallId: 'run', state: 'output-available', input: {}, output: receipt('a', []),
    }],
  }, {
    role: 'assistant', id: 'update', parts: ['a', 'b', 'a'].map((id, index) => ({
      type: 'tool-workflow_status', toolCallId: 'status' + index, state: 'output-available', input: {},
      output: receipt(id, [id + '-clip']),
    })),
  }];
  expect(collectNodeOrigins('p', 't', messages)).toEqual([{ nodeId: 'a-clip', projectId: 'p', threadId: 't', messageId: 'run' }]);
  expect(collectAgentNodeIds(messages)).toEqual(['a-clip']);
});
