import { isTauri } from '@tauri-apps/api/core';
import type { Viewport } from '@xyflow/react';

import {
  CANVAS_NODE_TYPES,
  DEFAULT_NODE_WIDTH,
  type CanvasImageDisplayTiers,
  type CanvasNode,
} from '@/features/canvas/domain/canvasNodes';

export const CANVAS_IMAGE_QUALITY_SETTLE_DELAY_MS = 180;
export const CANVAS_IMAGE_DECODE_BUDGET_PIXELS = 32_000_000;

const FALLBACK_PREVIEW_TIER_EDGE = 1024;
const FALLBACK_PREVIEW_TIER_COST_PIXELS =
  FALLBACK_PREVIEW_TIER_EDGE * FALLBACK_PREVIEW_TIER_EDGE;
const FALLBACK_TOP_TIER_COST_PIXELS = 16_000_000;

export interface CanvasImageTierSourceInput {
  imagePreviewBlockedFor?: string | null;
  imageUrl?: string | null;
  previewImageUrl?: string | null;
  referenceImageUrl?: string | null;
  displayTiers?: CanvasImageDisplayTiers | null;
}

export interface CanvasImageResolvedTier {
  url: string;
  /** Long side in pixels; null means the fallback top tier (satisfies any demand). */
  edge: number | null;
  costPixels: number;
}

export interface CanvasImageDisplayAssignmentInput {
  nodes: readonly CanvasNode[];
  viewport: Viewport;
  viewportSize: { width: number; height: number };
  /** Kept explicit so the policy is deterministic and testable. */
  devicePixelRatio?: number;
  /** Canvas-container-relative point where the user zoomed. */
  focusPoint?: { x: number; y: number } | null;
  /** Node directly resized by the user; takes top upgrade priority. */
  preferredNodeId?: string | null;
  loadedImagePixels?: (url: string) => number | undefined;
  /** Returns true while a legacy top size is pending, false if the estimate should be used. */
  requestLegacyTopSize?: (url: string) => boolean;
  budgetPixels?: number;
}

interface VisibleImageCandidate {
  node: CanvasNode;
  tiers: CanvasImageResolvedTier[];
  idealIndex: number;
  assignedIndex: number;
  distanceFromFocus: number;
  screenArea: number;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function isCanvasImageRenderNode(node: CanvasNode): boolean {
  return node.type === CANVAS_NODE_TYPES.upload
    || node.type === CANVAS_NODE_TYPES.imageEdit
    || node.type === CANVAS_NODE_TYPES.exportImage;
}

// Legacy projects may have only an original. Let native backfill validate
// and derive it before any WebView image element can request it.
export function needsNativePreview(source: CanvasImageTierSourceInput): boolean {
  if (!source.imageUrl || source.displayTiers?.source === source.imageUrl) return false;
  return !source.previewImageUrl || (
    source.previewImageUrl === source.imageUrl && !source.referenceImageUrl
  );
}

export function waitingForNativePreview(source: CanvasImageTierSourceInput): boolean {
  return needsNativePreview(source) && isTauri();
}

export function resolveCanvasImageTierLadder(
  source: CanvasImageTierSourceInput
): CanvasImageResolvedTier[] {
  const imageUrl = nonEmptyString(source.imageUrl);
  if (imageUrl && source.imagePreviewBlockedFor === imageUrl) return [];
  const previewUrl = nonEmptyString(source.previewImageUrl);
  const referenceUrl = nonEmptyString(source.referenceImageUrl);
  const topUrl = referenceUrl ?? imageUrl;

  if (
    imageUrl
    && source.displayTiers
    && nonEmptyString(source.displayTiers.source) === imageUrl
    && Array.isArray(source.displayTiers.tiers)
  ) {
    const validTiers: CanvasImageResolvedTier[] = [];
    for (const tier of source.displayTiers.tiers) {
      const url = nonEmptyString(tier?.url);
      if (!url || !Number.isFinite(tier.edge) || tier.edge <= 0) {
        continue;
      }
      const hasDimensions =
        Number.isFinite(tier.width)
        && tier.width > 0
        && Number.isFinite(tier.height)
        && tier.height > 0;
      validTiers.push({
        url,
        edge: tier.edge,
        costPixels: hasDimensions ? tier.width * tier.height : tier.edge * tier.edge,
      });
    }
    if (validTiers.length > 0) {
      validTiers.sort((left, right) => (left.edge ?? 0) - (right.edge ?? 0));
      return validTiers;
    }
  }

  if (topUrl) {
    const topTier: CanvasImageResolvedTier = {
      url: topUrl,
      edge: null,
      costPixels: FALLBACK_TOP_TIER_COST_PIXELS,
    };
    if (previewUrl && previewUrl !== topUrl) {
      return [
        {
          url: previewUrl,
          edge: FALLBACK_PREVIEW_TIER_EDGE,
          costPixels: FALLBACK_PREVIEW_TIER_COST_PIXELS,
        },
        topTier,
      ];
    }
    return [topTier];
  }

  if (previewUrl) {
    return [
      {
        url: previewUrl,
        edge: FALLBACK_PREVIEW_TIER_EDGE,
        costPixels: FALLBACK_PREVIEW_TIER_COST_PIXELS,
      },
    ];
  }

  return [];
}

export function resolveCanvasImageLowestDisplayUrl(
  source: CanvasImageTierSourceInput
): string | null {
  return resolveCanvasImageTierLadder(source)[0]?.url ?? null;
}

function getNodeSize(node: CanvasNode): { width: number; height: number } {
  const styleWidth = typeof node.style?.width === 'number' ? node.style.width : null;
  const styleHeight = typeof node.style?.height === 'number' ? node.style.height : null;
  const declaredWidth = typeof node.width === 'number' ? node.width : null;
  const declaredHeight = typeof node.height === 'number' ? node.height : null;

  return {
    width: node.measured?.width ?? declaredWidth ?? styleWidth ?? DEFAULT_NODE_WIDTH,
    height: node.measured?.height ?? declaredHeight ?? styleHeight ?? 200,
  };
}

function getNodeImageAspectRatio(node: CanvasNode): number {
  const value = (node.data as { aspectRatio?: unknown }).aspectRatio;
  if (typeof value !== 'string') {
    return 1;
  }

  const [width, height] = value.split(':').map((part) => Number(part));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 1;
  }
  return width / height;
}

function getContainedImageSize(node: CanvasNode): { width: number; height: number } {
  const nodeSize = getNodeSize(node);
  const imageAspectRatio = getNodeImageAspectRatio(node);
  const nodeAspectRatio = nodeSize.width / Math.max(1, nodeSize.height);

  if (imageAspectRatio >= nodeAspectRatio) {
    return {
      width: nodeSize.width,
      height: nodeSize.width / imageAspectRatio,
    };
  }

  return {
    width: nodeSize.height * imageAspectRatio,
    height: nodeSize.height,
  };
}

function getNodeAbsolutePosition(
  node: CanvasNode,
  nodesById: ReadonlyMap<string, CanvasNode>
): { x: number; y: number } {
  let x = node.position.x;
  let y = node.position.y;
  let parentId = node.parentId;
  const visited = new Set<string>();

  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = nodesById.get(parentId);
    if (!parent) {
      break;
    }
    x += parent.position.x;
    y += parent.position.y;
    parentId = parent.parentId;
  }

  return { x, y };
}

function getNodeZIndex(node: CanvasNode): number {
  if (typeof node.zIndex === 'number') {
    return node.zIndex;
  }
  return typeof node.style?.zIndex === 'number' ? node.style.zIndex : 0;
}

function findPointTopmostNodeId(
  candidates: readonly VisibleImageCandidate[],
  flowPoint: { x: number; y: number },
  nodesById: ReadonlyMap<string, CanvasNode>
): string | null {
  const underPoint = candidates.filter(({ node }) => {
    const size = getNodeSize(node);
    const position = getNodeAbsolutePosition(node, nodesById);
    return flowPoint.x >= position.x
      && flowPoint.x <= position.x + size.width
      && flowPoint.y >= position.y
      && flowPoint.y <= position.y + size.height;
  });
  if (underPoint.length === 0) {
    return null;
  }

  return underPoint.reduce((topmost, candidate) => {
    const topmostZIndex = getNodeZIndex(topmost.node);
    const candidateZIndex = getNodeZIndex(candidate.node);
    if (candidateZIndex !== topmostZIndex) {
      return candidateZIndex > topmostZIndex ? candidate : topmost;
    }
    return candidate.distanceFromFocus < topmost.distanceFromFocus ? candidate : topmost;
  }).node.id;
}

function resolveIdealTierIndex(
  node: CanvasNode,
  tiers: readonly CanvasImageResolvedTier[],
  zoom: number,
  devicePixelRatio: number
): number {
  const contained = getContainedImageSize(node);
  const rawDemand = Math.max(contained.width, contained.height) * zoom * devicePixelRatio;
  const topTier = tiers[tiers.length - 1];
  const demand = topTier.edge !== null ? Math.min(rawDemand, topTier.edge) : rawDemand;
  const matchedIndex = tiers.findIndex(
    (tier) => tier.edge === null || tier.edge >= demand
  );
  return matchedIndex >= 0 ? matchedIndex : tiers.length - 1;
}

export function assignCanvasImageDisplayUrls({
  nodes,
  viewport,
  viewportSize,
  devicePixelRatio = 1,
  focusPoint = null,
  preferredNodeId = null,
  loadedImagePixels,
  requestLegacyTopSize,
  budgetPixels = CANVAS_IMAGE_DECODE_BUDGET_PIXELS,
}: CanvasImageDisplayAssignmentInput): Record<string, string> {
  if (viewportSize.width <= 0 || viewportSize.height <= 0) {
    return {};
  }

  const zoom = Math.max(0.01, viewport.zoom);
  const normalizedDpr = Number.isFinite(devicePixelRatio) ? Math.max(1, devicePixelRatio) : 1;
  const normalizedBudget = Number.isFinite(budgetPixels)
    ? Math.max(0, budgetPixels)
    : CANVAS_IMAGE_DECODE_BUDGET_PIXELS;

  const minX = -viewport.x / zoom;
  const minY = -viewport.y / zoom;
  const maxX = minX + viewportSize.width / zoom;
  const maxY = minY + viewportSize.height / zoom;
  const flowFocus = focusPoint
    ? {
      x: (focusPoint.x - viewport.x) / zoom,
      y: (focusPoint.y - viewport.y) / zoom,
    }
    : {
      x: (minX + maxX) / 2,
      y: (minY + maxY) / 2,
    };

  const nodesById = new Map(nodes.map((node) => [node.id, node] as const));
  const candidates: VisibleImageCandidate[] = [];

  for (const node of nodes) {
    if (!isCanvasImageRenderNode(node)) {
      continue;
    }
    const tiers = resolveCanvasImageTierLadder(node.data as CanvasImageTierSourceInput);
    if (tiers.length === 0) {
      continue;
    }

    const position = getNodeAbsolutePosition(node, nodesById);
    const size = getNodeSize(node);
    const visibleWidth = Math.max(
      0,
      Math.min(position.x + size.width, maxX) - Math.max(position.x, minX)
    );
    const visibleHeight = Math.max(
      0,
      Math.min(position.y + size.height, maxY) - Math.max(position.y, minY)
    );
    const visibleArea = visibleWidth * visibleHeight;
    if (visibleArea <= 0) {
      continue;
    }

    const centerX = position.x + size.width / 2;
    const centerY = position.y + size.height / 2;
    candidates.push({
      node,
      tiers,
      idealIndex: resolveIdealTierIndex(node, tiers, zoom, normalizedDpr),
      assignedIndex: 0,
      distanceFromFocus: Math.hypot(centerX - flowFocus.x, centerY - flowFocus.y),
      screenArea: visibleArea * zoom * zoom,
    });
  }

  if (candidates.length === 0) {
    return {};
  }

  const pointTopmostId = focusPoint
    ? findPointTopmostNodeId(candidates, flowFocus, nodesById)
    : null;

  const prioritized = [...candidates].sort((left, right) => {
    const leftPreferred = left.node.id === preferredNodeId ? 1 : 0;
    const rightPreferred = right.node.id === preferredNodeId ? 1 : 0;
    if (leftPreferred !== rightPreferred) {
      return rightPreferred - leftPreferred;
    }

    const leftPoint = left.node.id === pointTopmostId ? 1 : 0;
    const rightPoint = right.node.id === pointTopmostId ? 1 : 0;
    if (leftPoint !== rightPoint) {
      return rightPoint - leftPoint;
    }

    return left.distanceFromFocus - right.distanceFromFocus
      || right.screenArea - left.screenArea;
  });

  const measuredCost = (tier: CanvasImageResolvedTier) =>
    tier.edge === null ? loadedImagePixels?.(tier.url) : undefined;
  const baseCost = (tier: CanvasImageResolvedTier) => measuredCost(tier) ?? tier.costPixels;
  let usedPixels = candidates.reduce((sum, { tiers }) => sum + baseCost(tiers[0]), 0);

  for (const candidate of prioritized) {
    if (candidate.idealIndex === 0) {
      continue;
    }
    const base = baseCost(candidate.tiers[0]);
    for (let tierIndex = candidate.idealIndex; tierIndex >= 1; tierIndex -= 1) {
      const tier = candidate.tiers[tierIndex];
      const measured = measuredCost(tier);
      if (measured === undefined && tier.edge === null
        && usedPixels - base < normalizedBudget && requestLegacyTopSize?.(tier.url)) {
        continue;
      }
      const delta = (measured ?? tier.costPixels) - base;
      if (usedPixels + delta <= normalizedBudget) {
        candidate.assignedIndex = tierIndex;
        usedPixels += delta;
        break;
      }
    }
  }

  const result: Record<string, string> = {};
  for (const candidate of candidates) {
    result[candidate.node.id] = candidate.tiers[candidate.assignedIndex].url;
  }
  return result;
}
