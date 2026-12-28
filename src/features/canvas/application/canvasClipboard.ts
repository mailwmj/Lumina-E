import type { CanvasWorkflowNode } from '../domain/canvasNodes';
import { CanvasImageClipboardSession, isCanvasTypingTarget } from './imageClipboard';
import { shouldSuppressKeyboardCommand } from './compositionInputState';

export function copyCanvasSelection(event: KeyboardEvent, nodes: readonly CanvasWorkflowNode[], session: CanvasImageClipboardSession,
  copyNodes: () => void): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'c' || event.shiftKey
    || shouldSuppressKeyboardCommand(event) || isCanvasTypingTarget(event.target) || nodes.length === 0) return false;
  event.preventDefault();
  copyNodes();
  void session.copySelection(nodes, event.target);
  return true;
}

export async function routeCanvasImagePaste(file: File, session: CanvasImageClipboardSession, ports: {
  hasCopiedNodes: () => boolean; pasteNodes: () => void; pasteImage: (file: File) => void;
}): Promise<void> {
  if (await session.ownsPaste() && ports.hasCopiedNodes()) ports.pasteNodes();
  else ports.pasteImage(file);
}

interface CanvasPastePorts {
  imageHandled: { current: boolean };
  hasCopiedNodes: () => boolean;
  pasteNodes: () => void;
}

export function handleCanvasPasteShortcut(event: KeyboardEvent, ports: CanvasPastePorts): void {
  if (event.defaultPrevented || !ports.hasCopiedNodes()) return;
  // Allow the WebView to deliver an external image before falling back to the canvas snapshot.
  ports.imageHandled.current = false;
  window.setTimeout(() => {
    if (!ports.imageHandled.current && ports.hasCopiedNodes()) ports.pasteNodes();
  }, 0);
}

export function resolveClipboardImageFile(event: ClipboardEvent): File | null {
  for (const item of Array.from(event.clipboardData?.items ?? [])) {
    if (!item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (!file) continue;
    if (file.name.trim()) return file;
    const subtype = item.type.split('/')[1]?.split('+')[0] || 'png';
    return new File([file], `pasted-image.${subtype}`, { type: file.type || item.type, lastModified: Date.now() });
  }
  return Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/')) ?? null;
}

export function handleCanvasImagePaste(event: ClipboardEvent, session: CanvasImageClipboardSession, ports: CanvasPastePorts & {
  pasteImage: (file: File) => void;
  pasteFiles?: (files: File[]) => void;
}): void {
  if (event.defaultPrevented || isCanvasTypingTarget(event.target)) return;
  const image = resolveClipboardImageFile(event);
  const files = event.clipboardData?.files;
  if (ports.pasteFiles && files?.length && (files.length > 1 || !image)) {
    event.preventDefault();
    ports.imageHandled.current = true;
    ports.pasteFiles(Array.from(files));
    return;
  }
  if (!image) return;
  event.preventDefault();
  // Claim synchronously before checking ownership, so the keydown timer cannot duplicate again.
  ports.imageHandled.current = true;
  void routeCanvasImagePaste(image, session, ports);
}
