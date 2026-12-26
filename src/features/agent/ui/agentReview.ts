import { extractAgentManagedError } from '@/features/agent/infrastructure/agentModelFactory';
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
  const transcript = message?.role === 'assistant' ? message.parts : [];
  const parts = transcript.slice(transcript.map(part => part.type).lastIndexOf('step-start') + 1);
  const pending = parts.filter((part) => (part.type === 'tool-generate_image' || part.type === 'tool-run_workflow')
    && part.state === 'approval-requested');
  const target = choice?.messageId === message?.id ? choice?.approvalId : undefined;
  const question = parts.some((part) => part.type === 'tool-ask_user' && part.state === 'input-available');
  const selected = pending.find((part) => part.approval.id === target);
  const newMessage = target === null;
  const proposal = selected ?? (!newMessage && !question && pending.length === 1 ? pending[0] : null);
  return {
    pending, proposal, newMessage,
    // The SDK resumes every approved call after the final card is resolved, even if that card is declined.
    workflowConflict: pending.length > 1 && pending.some(part => part.type === 'tool-run_workflow'),
    awaitingAnswer: question && !proposal,
    canReviseWithImages: !question && pending.length === 1 && !parts.some((part) =>
      (part.type === 'tool-generate_image' || part.type === 'tool-run_workflow')
      && part.state === 'approval-responded' && part.approval.approved),
    needsTarget: !question && !proposal && !newMessage && pending.length > 1,
  };
}

export function workflowErrorKey(errorText: string) {
  const code = errorText.match(/\b(?:(?:invalid_|unsupported_)?workflow_[a-z_]+|invalid_workflow|project_changed)\b/)?.[0];
  switch (code) {
    case 'workflow_changed':
    case 'workflow_account_changed':
    case 'project_changed':
    case 'workflow_approval_required': return 'agent.workflow.stale';
    case 'workflow_budget_exhausted': return 'agent.workflow.limit';
    case 'workflow_request_not_found': return 'agent.workflow.unavailable';
    case 'workflow_candidate_required': return 'node.videoGen.validation.workflow_candidate_required';
    case 'workflow_candidate_unavailable':
    case 'workflow_candidate_connection_invalid': return 'nodeToolbar.pickFailed';
    case 'workflow_already_running': return 'agent.workflow.inProgress';
    case 'workflow_model_unavailable': return 'agent.workflow.noModel';
    case 'workflow_reference_unavailable': return 'agent.confirm.missingRef';
    case 'workflow_model_and_prompt_required': return 'agent.workflow.incomplete';
    case 'workflow_account_required': return 'agent.workflow.signIn';
    case 'unsupported_workflow_node':
    case 'invalid_workflow':
    case 'invalid_workflow_nodes':
    case 'invalid_workflow_video_inputs': return 'agent.workflow.invalid';
    default: {
      const managed = extractAgentManagedError(errorText);
      return managed ? 'managed.error.' + managed.code : 'agent.workflow.error';
    }
  }
}
