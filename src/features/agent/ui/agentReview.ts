import type { CanvasAgentUIMessage } from '@/features/agent/application/canvasAgent';

type Part = CanvasAgentUIMessage['parts'][number];

export function waitingForImageResult(part: Part): boolean {
  if (part.type !== 'tool-generate_image') return false;
  if (part.state === 'approval-responded') return part.approval.approved;
  return part.state === 'output-available' && part.preliminary === true && part.output.status === 'completed'
    && part.output.results.some((result) => result.status === 'generating');
}

export interface ReviewChoice {
  messageId: string;
  approvalId: string | null;
}

export function resolveReview(message: CanvasAgentUIMessage | undefined, choice: ReviewChoice | null) {
  const parts = message?.role === 'assistant' ? message.parts : [];
  const pending = parts.flatMap((part) => part.type === 'tool-generate_image' && part.state === 'approval-requested' ? [part] : []);
  const target = choice?.messageId === message?.id ? choice?.approvalId : undefined;
  const question = parts.some((part) => part.type === 'tool-ask_user' && part.state === 'input-available');
  const selected = pending.find((part) => part.approval.id === target);
  const newMessage = target === null;
  const proposal = selected ?? (!newMessage && !question && pending.length === 1 ? pending[0] : null);
  return {
    pending, proposal, newMessage,
    awaitingAnswer: question && !proposal,
    canReviseWithImages: !question && pending.length === 1 && !parts.some((part) =>
      part.type === 'tool-generate_image' && part.state === 'approval-responded' && part.approval.approved),
    needsTarget: !question && !proposal && !newMessage && pending.length > 1,
  };
}
