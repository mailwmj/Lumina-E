import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import type { AskUserAnswers } from '@/features/agent/domain/agentTools';
import {
  AGENT_MAX_DRAFT_REFS,
  type AgentDraft,
  type AgentDraftRef,
  type AgentNodeOrigin,
} from '@/features/agent/domain/types';

export const AGENT_PANEL_MIN_WIDTH = 340;
export const AGENT_PANEL_MAX_WIDTH = 640;
export const AGENT_PANEL_DEFAULT_WIDTH = 400;
const EMPTY_DRAFT: AgentDraft = { text: '', refs: [] };

/** Answers to an ask_user card that were not submitted yet. */
export interface AgentQuestionDraft {
  answers: AskUserAnswers;
  step: number;
}

interface AgentUiState {
  panelOpen: boolean;
  panelWidth: number;
  projectId: string | null;
  /** Threads of the open project, newest first. Unsaved ones exist only until their first send. */
  threads: AgentThreadRecord[];
  unsavedThreadIds: string[];
  activeThreadId: string | null;
  /** Unsent drafts survive thread switches. */
  drafts: Record<string, AgentDraft>;
  /** Keyed by message ID and tool call ID, so half-answered questions survive thread switches. */
  questionDrafts: Record<string, AgentQuestionDraft>;
  nodeOrigins: Record<string, AgentNodeOrigin>;
  focusRequest: (AgentNodeOrigin & { at: number }) | null;
  setPanelOpen: (open: boolean) => void;
  setPanelWidth: (width: number) => void;
  resetProject: (projectId: string | null, threads: AgentThreadRecord[], nodeOrigins: Record<string, AgentNodeOrigin>) => void;
  upsertThread: (thread: AgentThreadRecord, options?: { unsaved?: boolean }) => void;
  removeThread: (threadId: string) => void;
  setActiveThreadId: (threadId: string | null) => void;
  setDraftText: (threadId: string, text: string) => void;
  setDraftFileStatus: (threadId: string, status: AgentDraft['fileStatus']) => void;
  addDraftRefs: (threadId: string, refs: AgentDraftRef[]) => void;
  removeDraftRef: (threadId: string, refId: string) => void;
  moveDraftRef: (threadId: string, refId: string, direction: -1 | 1) => void;
  replaceDraftRef: (threadId: string, refId: string, replacement: AgentDraftRef) => void;
  clearDraft: (threadId: string) => void;
  setQuestionDraft: (key: string, draft: AgentQuestionDraft) => void;
  clearQuestionDraft: (key: string) => void;
  addNodeOrigins: (origins: Record<string, AgentNodeOrigin>) => void;
  requestFocus: (origin: AgentNodeOrigin) => void;
}

export function getAgentDraft(state: Pick<AgentUiState, 'drafts'>, threadId: string | null): AgentDraft {
  return (threadId && state.drafts[threadId]) || EMPTY_DRAFT;
}

// Drafts and sent messages may outlive a language change. Only bracketed mentions
// track position, so rearranging an attachment never rewrites ordinary prose.
export function splitAgentMentions(text: string) {
  return text.split(/(【图片[1-9]\d*】|\[Image [1-9]\d*\])/g).map((part, index) => ({
    text: part,
    refIndex: index % 2 ? Number(part.match(/\d+/)![0]) - 1 : null,
  }));
}

function reorderDraft(draft: AgentDraft, refs: AgentDraftRef[]): AgentDraft {
  const text = splitAgentMentions(draft.text).map(({ text, refIndex }) => {
    if (refIndex === null || !draft.refs[refIndex]) return text;
    const next = refs.indexOf(draft.refs[refIndex]);
    return next < 0 ? '' : text.replace(/\d+/, String(next + 1));
  }).join('');
  return { ...draft, text, refs };
}

function clampPanelWidth(width: number): number {
  return Math.round(Math.min(AGENT_PANEL_MAX_WIDTH, Math.max(AGENT_PANEL_MIN_WIDTH, width)));
}

export const useAgentUiStore = create<AgentUiState>()(
  persist(
    (set) => ({
      panelOpen: true,
      panelWidth: AGENT_PANEL_DEFAULT_WIDTH,
      projectId: null,
      threads: [],
      unsavedThreadIds: [],
      activeThreadId: null,
      drafts: {},
      questionDrafts: {},
      nodeOrigins: {},
      focusRequest: null,
      setPanelOpen: (panelOpen) => set({ panelOpen }),
      setPanelWidth: (width) => set({ panelWidth: clampPanelWidth(width) }),
      resetProject: (projectId, threads, nodeOrigins) => set({
        projectId,
        threads,
        nodeOrigins,
        unsavedThreadIds: [],
        activeThreadId: threads[0]?.id ?? null,
        drafts: {},
        questionDrafts: {},
        focusRequest: null,
      }),
      upsertThread: (thread, options) => set((state) => ({
        threads: [thread, ...state.threads.filter((item) => item.id !== thread.id)]
          .sort((a, b) => b.updatedAt - a.updatedAt),
        unsavedThreadIds: options?.unsaved
          ? [...new Set([...state.unsavedThreadIds, thread.id])]
          : state.unsavedThreadIds.filter((id) => id !== thread.id),
      })),
      removeThread: (threadId) => set((state) => {
        const threads = state.threads.filter((thread) => thread.id !== threadId);
        const { [threadId]: _removed, ...drafts } = state.drafts;
        return {
          threads,
          drafts,
          unsavedThreadIds: state.unsavedThreadIds.filter((id) => id !== threadId),
          nodeOrigins: Object.fromEntries(Object.entries(state.nodeOrigins).filter(([, origin]) => origin.threadId !== threadId)),
          activeThreadId: state.activeThreadId === threadId ? threads[0]?.id ?? null : state.activeThreadId,
        };
      }),
      setActiveThreadId: (activeThreadId) => set({ activeThreadId }),
      setDraftText: (threadId, text) => set((state) => ({
        drafts: { ...state.drafts, [threadId]: { ...getAgentDraft(state, threadId), text } },
      })),
      setDraftFileStatus: (threadId, fileStatus) => set((state) => ({
        drafts: { ...state.drafts, [threadId]: { ...getAgentDraft(state, threadId), fileStatus } },
      })),
      addDraftRefs: (threadId, refs) => set((state) => {
        const draft = getAgentDraft(state, threadId);
        const known = new Set(draft.refs.map((ref) => ref.nodeId ?? ref.id));
        const next = [...draft.refs];
        for (const ref of refs) {
          if (next.length >= AGENT_MAX_DRAFT_REFS) break;
          const id = ref.nodeId ?? ref.id;
          if (known.has(id)) continue;
          known.add(id);
          next.push(ref);
        }
        if (next.length === draft.refs.length) return state;
        return { drafts: { ...state.drafts, [threadId]: { ...draft, refs: next } } };
      }),
      removeDraftRef: (threadId, refId) => set((state) => {
        const draft = getAgentDraft(state, threadId);
        const refs = draft.refs.filter((ref) => ref.id !== refId);
        return { drafts: { ...state.drafts, [threadId]: reorderDraft(draft, refs) } };
      }),
      moveDraftRef: (threadId, refId, direction) => set((state) => {
        const draft = getAgentDraft(state, threadId);
        const refs = [...draft.refs];
        const from = refs.findIndex((ref) => ref.id === refId);
        const to = from + direction;
        if (from < 0 || !refs[to]) return state;
        [refs[from], refs[to]] = [refs[to], refs[from]];
        return { drafts: { ...state.drafts, [threadId]: reorderDraft(draft, refs) } };
      }),
      replaceDraftRef: (threadId, refId, replacement) => set((state) => {
        const draft = getAgentDraft(state, threadId);
        if (draft.refs.some((ref) => (ref.nodeId ?? ref.id) === (replacement.nodeId ?? replacement.id))) return state;
        const refs = draft.refs.map((ref) => ref.id === refId ? replacement : ref);
        return { drafts: { ...state.drafts, [threadId]: { ...draft, refs } } };
      }),
      clearDraft: (threadId) => set((state) => ({ drafts: { ...state.drafts, [threadId]: EMPTY_DRAFT } })),
      setQuestionDraft: (key, draft) => set((state) => ({ questionDrafts: { ...state.questionDrafts, [key]: draft } })),
      clearQuestionDraft: (key) => set((state) => {
        const { [key]: _removed, ...questionDrafts } = state.questionDrafts;
        return { questionDrafts };
      }),
      addNodeOrigins: (origins) => set((state) => ({ nodeOrigins: { ...state.nodeOrigins, ...origins } })),
      requestFocus: (origin) => set({
        panelOpen: true,
        activeThreadId: origin.threadId,
        focusRequest: { ...origin, at: Date.now() },
      }),
    }),
    {
      name: 'agent-ui-storage',
      version: 1,
      // Only layout is remembered across restarts; threads and origins come from SQLite.
      partialize: (state) => ({ panelOpen: state.panelOpen, panelWidth: state.panelWidth }),
    }
  )
);
