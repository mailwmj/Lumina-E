import { createContext } from 'react';
import type { WorkflowRuns } from '../application/workflowRun';

export const WorkflowContext = createContext<WorkflowRuns | null>(null);
