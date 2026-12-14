import { v4 as uuidv4 } from 'uuid';
import { useShallow } from 'zustand/react/shallow';

import { AGENT_MAX_DRAFT_REFS, type AgentDraftRef, type AgentRef } from '@/features/agent/domain/types';
import { getAgentDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { canAddNodeToAgentChat } from '@/features/canvas/application/agentCanvasIndex';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import type { CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { resolveNodeDisplayName } from '@/features/canvas/domain/nodeDisplay';
import { useCanvasStore } from '@/stores/canvasStore';

// Moving an unrelated canvas node should not re-render every image in the transcript.
export function useAgentImageNodes(refs: readonly AgentRef[]): CanvasNode[] {
  return useCanvasStore(useShallow((state) => refs.flatMap(({ nodeId }) =>
    state.nodes.find((node) => node.id === nodeId) ?? [],
  )));
}

export function nodeThumbnail(node: CanvasNode | undefined): string | null {
  const data = node?.data as { previewImageUrl?: string | null; imageUrl?: string | null } | undefined;
  const source = data?.previewImageUrl || data?.imageUrl;
  return source ? resolveImageDisplayUrl(source) : null;
}

export function draftRefFromNode(node: CanvasNode, name?: string): AgentDraftRef | null {
  if (!canAddNodeToAgentChat(node)) return null;
  const thumbnail = nodeThumbnail(node);
  if (!thumbnail) return null;
  return { id: node.id, nodeId: node.id, name: name ?? resolveNodeDisplayName(node.type, node.data), thumbnail };
}

/** Uploads stay in the draft as data URLs and become canvas nodes when the message is sent. */
function readImageFile(file: File, fallbackName: string): Promise<AgentDraftRef> {
  return new Promise((resolve, reject) => {
    if (!file.size) {
      reject(new DOMException('Empty image file', 'NotReadableError'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const source = String(reader.result);
      resolve({ id: `upload-${uuidv4()}`, nodeId: null, name: file.name || fallbackName, thumbnail: source, source });
    };
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new DOMException('Reading image aborted', 'AbortError'));
    reader.readAsDataURL(file);
  });
}

/** Paste, drop and the file picker share a single bounded read per draft. */
export async function addDraftFiles(threadId: string, files: Iterable<File>, replaceId: string | null, fallbackName: string) {
  const store = useAgentUiStore.getState();
  const draft = getAgentDraft(store, threadId);
  const remaining = replaceId ? 1 : AGENT_MAX_DRAFT_REFS - draft.refs.length;
  if (!remaining || draft.fileStatus === 'reading') return;

  const images = [...files].filter((file) => file.type.startsWith('image/')).slice(0, remaining);
  store.setDraftFileStatus(threadId, 'reading');
  const pending = () => getAgentDraft(useAgentUiStore.getState(), threadId).fileStatus === 'reading';
  try {
    const refs = await Promise.all(images.map((file) => readImageFile(file, fallbackName)));
    if (!pending()) return;
    if (!refs.length) {
      store.setDraftFileStatus(threadId, 'failed');
      return;
    }
    if (replaceId) store.replaceDraftRef(threadId, replaceId, refs[0]);
    else store.addDraftRefs(threadId, refs);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    if (pending()) store.setDraftFileStatus(threadId, 'failed');
  } finally {
    if (pending()) store.setDraftFileStatus(threadId, undefined);
  }
}
