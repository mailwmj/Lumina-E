import { useContext, useEffect, useMemo, useState } from 'react';
import { WorkflowContext } from '@/features/canvas-agent/hooks/workflowContext';
import type { WorkflowRuns } from '@/features/canvas-agent/application/workflowRun';
import { useManagedSessionStore } from '@/features/managed/managedSessionStore';
import { useAgentUiStore } from '../stores/agentUiStore';

type Receipt = Awaited<ReturnType<WorkflowRuns['status']>>;
const IN_PROGRESS = new Set(['waiting', 'submitting', 'submitted', 'running']);

export function useWorkflowStatus(requestId: string) {
  const runs = useContext(WorkflowContext);
  const projectId = useAgentUiStore(state => state.projectId);
  const user = useManagedSessionStore(state => state.session?.account.user_id);
  const scope = useMemo(() => runs && user && projectId && requestId
    ? { runs, user, projectId, requestId } : null, [runs, user, projectId, requestId]);
  const [attempt, setAttempt] = useState(0);
  const [current, setCurrent] = useState<{
    scope: typeof scope; attempt: number; receipt: Receipt | null; failed: boolean;
  } | null>(null);
  useEffect(() => {
    if (!scope) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      if (!scope || cancelled) return;
      try {
        const receipt = await scope.runs.status({ projectId: scope.projectId, requestId: scope.requestId });
        if (cancelled) return;
        setCurrent({ scope, attempt, receipt, failed: false });
        if (receipt.steps.some(step => IN_PROGRESS.has(step.status))) timer = setTimeout(read, 1500);
      } catch (error) {
        if (cancelled) return;
        if (!(error instanceof Error)) throw error;
        // A failed status read must not restart a paid job. Keep the last receipt until a manual refresh.
        setCurrent(previous => ({
          scope, attempt, failed: true, receipt: previous?.scope === scope ? previous.receipt : null,
        }));
      }
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [scope, attempt]);
  const snapshot = current?.scope === scope ? current : null;
  return {
    receipt: snapshot?.receipt,
    failed: !scope || snapshot?.failed,
    refreshing: !!scope && snapshot?.attempt !== attempt,
    refresh: scope ? () => setAttempt(value => value + 1) : undefined,
  };
}
