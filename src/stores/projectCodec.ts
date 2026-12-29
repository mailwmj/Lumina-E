import type { Viewport } from '@xyflow/react';
import type { ProjectRecord, ProjectSummaryRecord } from '@/commands/projectState';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { selectProjectThumbnail } from '@/features/project/application/projectThumbnail';
import { logger } from '@/lib/logger';
import { isDesktop } from '@/platform/runtime';
import type { CanvasEdge, CanvasHistoryState, CanvasNode, CanvasNodeData } from './canvasStore';
import type { Project, ProjectSummary } from './projectStore';

export const DEFAULT_VIEWPORT: Viewport = {
  x: 0,
  y: 0,
  zoom: 1,
};

export function createEmptyHistory(): CanvasHistoryState {
  return {
    past: [],
    future: [],
  };
}

const IMAGE_REF_PREFIX = '__img_ref__:';
const MAX_PERSISTED_HISTORY_STEPS = 12;
const MAX_HISTORY_RESTORE_JSON_CHARS = 1_500_000;

type PersistedProject = Project & {
  imagePool?: string[];
};

function encodeImageReference(
  imageUrl: string | null | undefined,
  imagePool: string[],
  imageIndexMap: Map<string, number>
): string | null | undefined {
  if (typeof imageUrl !== 'string' || imageUrl.length === 0) {
    return imageUrl;
  }

  const existingIndex = imageIndexMap.get(imageUrl);
  if (typeof existingIndex === 'number') {
    return `${IMAGE_REF_PREFIX}${existingIndex}`;
  }

  const nextIndex = imagePool.length;
  imagePool.push(imageUrl);
  imageIndexMap.set(imageUrl, nextIndex);
  return `${IMAGE_REF_PREFIX}${nextIndex}`;
}

function decodeImageReference(
  imageUrl: string | null | undefined,
  imagePool: string[] | undefined
): string | null | undefined {
  if (typeof imageUrl !== 'string' || !imagePool || !imageUrl.startsWith(IMAGE_REF_PREFIX)) {
    return imageUrl;
  }

  const index = Number.parseInt(imageUrl.slice(IMAGE_REF_PREFIX.length), 10);
  if (!Number.isFinite(index) || index < 0) {
    return imageUrl;
  }

  return imagePool[index] ?? null;
}

function mapNodeImageReferences(
  nodes: CanvasNode[],
  mapImageUrl: (imageUrl: string | null | undefined) => string | null | undefined
): CanvasNode[] {
  const imageFields = ['imageUrl', 'previewImageUrl', 'referenceImageUrl', 'imagePreviewBlockedFor'];
  function mapFields(data: Record<string, unknown>) {
    const mapped = { ...data };
    for (const field of imageFields) {
      if (field in data) mapped[field] = mapImageUrl(data[field] as string | null | undefined) ?? null;
    }
    return mapped;
  }

  return nodes.map(node => {
    const data = mapFields(node.data);
    if (Array.isArray(data.frames)) {
      data.frames = data.frames.map(frame =>
        frame && typeof frame === 'object' ? mapFields(frame) : frame
      );
    }
    return { ...node, data: data as CanvasNodeData };
  });
}

function mapHistoryImageReferences(
  history: CanvasHistoryState,
  mapImageUrl: (imageUrl: string | null | undefined) => string | null | undefined
): CanvasHistoryState {
  return {
    past: history.past.map((snapshot) => ({
      ...snapshot,
      nodes: mapNodeImageReferences(snapshot.nodes, mapImageUrl),
    })),
    future: history.future.map((snapshot) => ({
      ...snapshot,
      nodes: mapNodeImageReferences(snapshot.nodes, mapImageUrl),
    })),
  };
}

export function sanitizeProjectNodesForPersistence(nodes: CanvasNode[], history = false): CanvasNode[] {
  return nodes.map((node) => {
    if (history && node.data.liveBilling && node.data.generationJobId) {
      return { ...node, data: {
        ...node.data, generationJobId: null, isGenerating: false, generationSubmitting: false,
        liveBilling: undefined, generationError: null, generationErrorRetryable: null,
      } };
    }
    if (node.type !== CANVAS_NODE_TYPES.textGeneration) {
      return node;
    }
    const data = { ...node.data } as Record<string, unknown>;
    delete data.isGenerating;
    delete data.generationError;
    delete data.generationErrorDetails;
    return { ...node, data: data as CanvasNodeData };
  });
}

function sanitizeProjectHistoryForPersistence(history: CanvasHistoryState): CanvasHistoryState {
  return {
    past: history.past.map((snapshot) => ({
      ...snapshot,
      nodes: sanitizeProjectNodesForPersistence(snapshot.nodes, true),
    })),
    future: history.future.map((snapshot) => ({
      ...snapshot,
      nodes: sanitizeProjectNodesForPersistence(snapshot.nodes, true),
    })),
  };
}

function trimHistoryForPersistence(history: CanvasHistoryState): CanvasHistoryState {
  return {
    past: history.past.slice(-MAX_PERSISTED_HISTORY_STEPS),
    future: history.future.slice(-MAX_PERSISTED_HISTORY_STEPS),
  };
}

interface EncodedHistory {
  source: CanvasHistoryState;
  pastJson: string;
  futureJson: string;
  imagePool: string[];
  imageIndexMap: Map<string, number>;
}

// Typing and generation progress change nodes without pushing a history step,
// so reuse the encoded history instead of re-serializing every snapshot.
let encodedHistoryCache: EncodedHistory | null = null;

function encodeHistoryForPersistence(history: CanvasHistoryState): EncodedHistory {
  if (encodedHistoryCache?.source === history) {
    return encodedHistoryCache;
  }

  const imagePool: string[] = [];
  const imageIndexMap = new Map<string, number>();
  // Trim before encoding so discarded snapshots do not retain images in the pool.
  const encodedHistory = mapHistoryImageReferences(
    sanitizeProjectHistoryForPersistence(trimHistoryForPersistence(history)),
    (imageUrl) => encodeImageReference(imageUrl, imagePool, imageIndexMap)
  );
  encodedHistoryCache = {
    source: history,
    pastJson: JSON.stringify(encodedHistory.past),
    futureJson: JSON.stringify(encodedHistory.future),
    imagePool,
    imageIndexMap,
  };
  return encodedHistoryCache;
}

function decodeProject(project: PersistedProject): Project {
  const decode = (imageUrl: string | null | undefined) =>
    decodeImageReference(imageUrl, project.imagePool);

  return {
    ...project,
    nodes: mapNodeImageReferences(project.nodes, decode),
    history: mapHistoryImageReferences(project.history, decode),
  };
}

function safeParseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function extractImagePoolFromHistoryJson(historyJson: string): string[] {
  const imagePoolKey = '"imagePool"';
  const keyIndex = historyJson.indexOf(imagePoolKey);
  if (keyIndex < 0) {
    return [];
  }

  const arrayStart = historyJson.indexOf('[', keyIndex + imagePoolKey.length);
  if (arrayStart < 0) {
    return [];
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let arrayEnd = -1;

  for (let index = arrayStart; index < historyJson.length; index += 1) {
    const char = historyJson[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '[') {
      depth += 1;
      continue;
    }

    if (char === ']') {
      depth -= 1;
      if (depth === 0) {
        arrayEnd = index;
        break;
      }
    }
  }

  if (arrayEnd < 0) {
    return [];
  }

  const rawArrayJson = historyJson.slice(arrayStart, arrayEnd + 1);
  const parsed = safeParseJson<unknown>(rawArrayJson, []);
  if (!Array.isArray(parsed)) {
    return [];
  }

  return parsed.filter((item): item is string => typeof item === 'string');
}

export function toProjectSummary(record: ProjectSummaryRecord): ProjectSummary {
  return {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nodeCount: record.nodeCount,
    thumbnailUrl: record.thumbnailUrl ?? null,
  };
}

export function toProjectRecord(project: Project): ProjectRecord {
  const thumbnailUrl = selectProjectThumbnail(project.nodes);
  const encodedHistory = encodeHistoryForPersistence(project.history);
  const imagePool = [...encodedHistory.imagePool];
  const imageIndexMap = new Map(encodedHistory.imageIndexMap);
  const persistedNodes = mapNodeImageReferences(
    sanitizeProjectNodesForPersistence(project.nodes),
    (imageUrl) => encodeImageReference(imageUrl, imagePool, imageIndexMap)
  );

  return {
    id: project.id,
    name: project.name,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    nodeCount: project.nodeCount,
    thumbnailUrl,
    nodesJson: JSON.stringify(persistedNodes),
    edgesJson: JSON.stringify(project.edges),
    viewportJson: JSON.stringify(project.viewport),
    historyJson: `{"past":${encodedHistory.pastJson},"future":${encodedHistory.futureJson},"imagePool":${JSON.stringify(imagePool)}}`,
  };
}

export function fromProjectRecord(record: ProjectRecord): Project {
  const parsedNodes = safeParseJson<CanvasNode[]>(record.nodesJson, []);
  const parsedEdges = safeParseJson<CanvasEdge[]>(record.edgesJson, []);
  const parsedViewport = safeParseJson<Viewport>(record.viewportJson, DEFAULT_VIEWPORT);
  const shouldRestoreHistory = !isDesktop() || record.historyJson.length <= MAX_HISTORY_RESTORE_JSON_CHARS;
  const extractedImagePool = extractImagePoolFromHistoryJson(record.historyJson);
  const parsedHistoryPayload = shouldRestoreHistory
    ? safeParseJson<{
        past?: CanvasHistoryState['past'];
        future?: CanvasHistoryState['future'];
        imagePool?: string[];
      }>(record.historyJson, {})
    : {};

  if (!shouldRestoreHistory) {
    logger.warn(
      `Skip restoring oversized history payload (${record.historyJson.length} chars) for project ${record.id}`
    );
  }

  const parsedHistory = {
    past: parsedHistoryPayload.past ?? [],
    future: parsedHistoryPayload.future ?? [],
  };

  const persistedProject: PersistedProject = {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nodeCount: record.nodeCount,
    thumbnailUrl: record.thumbnailUrl ?? null,
    nodes: parsedNodes,
    edges: parsedEdges,
    viewport: parsedViewport ?? DEFAULT_VIEWPORT,
    history: parsedHistory,
    imagePool: parsedHistoryPayload.imagePool ?? extractedImagePool,
  };

  const decodedProject = decodeProject(persistedProject);
  return {
    ...decodedProject,
    nodeCount: parsedNodes.length,
    viewport: decodedProject.viewport ?? DEFAULT_VIEWPORT,
    history: decodedProject.history ?? createEmptyHistory(),
  };
}
