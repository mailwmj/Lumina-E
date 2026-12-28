import { supportsCommand } from '@/platform/runtime';
import { copyImageSourceToClipboard } from '@/commands/image';
import { logger } from '@/lib/logger';
import { isExportImageNode, isImageEditNode, isUploadNode, type CanvasWorkflowNode } from '../domain/canvasNodes';
import { resolveImageCommandSource } from './imageCommandSource';

export type ImageCopyResult = { ok: true } | { ok: false; error: string };
let clipboardRevision = 0;
export function getClipboardRevision() { return clipboardRevision; }

export function getNodeClipboardImage(node: CanvasWorkflowNode): string | null {
  return (isUploadNode(node) || isExportImageNode(node) || isImageEditNode(node)) && node.data.imageUrl
    ? resolveImageCommandSource(node.data.imageUrl) : null;
}

export async function copyImageToSystemClipboard(source: string): Promise<ImageCopyResult> {
  clipboardRevision += 1;
  const resolved = resolveImageCommandSource(source);
  if (!resolved) return { ok: false, error: 'IMAGE_SOURCE_UNAVAILABLE' };
  try { await copyImageSourceToClipboard(resolved); return { ok: true }; }
  catch (error) {
    logger.error('Failed to copy image to system clipboard', error);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function isCanvasTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])'));
}

/**
 * A fresh canvas copy takes precedence over an older system image, including
 * when a group or text node has no image to write to the system clipboard.
 */
export class CanvasImageClipboardSession {
  private owner?: { revision: number; copy?: Promise<ImageCopyResult> };
  constructor(private readonly ports = { copy: copyImageToSystemClipboard }) {}
  clear = () => { this.owner = undefined; };
  claimNodes() { this.owner = { revision: clipboardRevision }; }
  copySelection(nodes: readonly CanvasWorkflowNode[], target: EventTarget | null): Promise<ImageCopyResult> | null {
    this.clear();
    if (!nodes.length || isCanvasTypingTarget(target)) return null;
    this.claimNodes();
    if (!supportsCommand('copy_image_source_to_clipboard') || nodes.length !== 1) return null;
    const source = getNodeClipboardImage(nodes[0]);
    if (!source) return null;
    const copy = this.ports.copy(source);
    this.owner = { revision: clipboardRevision, copy };
    return copy;
  }
  async ownsPaste(): Promise<boolean> {
    const owner = this.owner;
    if (!owner || owner.revision !== clipboardRevision || (owner.copy && !(await owner.copy).ok)) return false;
    return owner === this.owner && owner.revision === clipboardRevision;
  }
}
