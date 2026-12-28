import i18n from 'i18next';
import type { MergeStoryboardImagesPayload } from '@/commands/image';
import { clamp, drawStoryboardText } from '@/features/canvas/application/storyboardPresentation';
import { decode, encode, saveImage, surface } from './pixels';

function color(value: string) {
  const hex = value.trim().replace(/^#+/, '');
  return /^[\da-f]{6}([\da-f]{2})?$/i.test(hex) ? '#' + hex : '#0f1115';
}

function layoutFor(p: MergeStoryboardImagesPayload, width: number, height: number, rows: number, cols: number) {
  const space = Math.min(240, p.cellGap);
  const margin = Math.min(360, p.outerPadding);
  const note = Math.min(360, p.noteHeight);
  const longest = 2 * margin + Math.max(
    cols * width + (cols - 1) * space,
    rows * (height + note) + (rows - 1) * space
  );
  const scale = Math.min(1, clamp(p.maxDimension, 1024, 8192) / longest);
  const cellWidth = Math.max(8, Math.round(width * scale));
  const cellHeight = Math.max(8, Math.round(height * scale));
  const gap = Math.round(space * scale);
  const padding = Math.round(margin * scale);
  const noteHeight = Math.round(note * scale);
  return {
    cellWidth, cellHeight, gap, padding, noteHeight,
    fontSize: Math.max(9, Math.round(clamp(p.fontSize, 10, 240) * scale)),
    canvasWidth: 2 * padding + cols * cellWidth + (cols - 1) * gap,
    canvasHeight: 2 * padding + rows * (cellHeight + noteHeight) + (rows - 1) * gap,
  };
}

export async function merge(p: MergeStoryboardImagesPayload) {
  const rows = Math.max(1, p.rows);
  const cols = Math.max(1, p.cols);
  const sources = p.frameSources.slice(0, rows * cols).map(source => source.trim());
  const first = sources.findIndex(Boolean);
  if (first < 0) throw new Error(i18n.t('toolDialog.noProcessableImage'));
  const reference = await decode(sources[first]);
  const layout = layoutFor(p, reference.width, reference.height, rows, cols);
  const { cellWidth, cellHeight, gap, padding, noteHeight, canvasWidth, canvasHeight } = layout;
  const ctx = surface(canvasWidth, canvasHeight);
  ctx.fillStyle = color(p.backgroundColor);
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  for (let index = 0; index < rows * cols; index++) {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x = padding + col * (cellWidth + gap);
    const y = padding + row * (cellHeight + gap + noteHeight);
    if (sources[index]) {
      // Release each full-resolution frame before decoding the next one.
      const frame = index === first ? reference : await decode(sources[index]);
      try {
        const fit = p.imageFit === 'contain' ? Math.min : Math.max;
        const ratio = fit(cellWidth / frame.width, cellHeight / frame.height);
        const w = Math.max(1, Math.round(frame.width * ratio));
        const h = Math.max(1, Math.round(frame.height * ratio));
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, cellWidth, cellHeight);
        ctx.clip();
        ctx.drawImage(frame, x + Math.trunc((cellWidth - w) / 2), y + Math.trunc((cellHeight - h) / 2), w, h);
        ctx.restore();
      } finally {
        frame.close();
      }
    } else {
      ctx.fillStyle = '#0000005a';
      ctx.fillRect(x, y, cellWidth, cellHeight);
    }
    ctx.fillStyle = '#ffffff38';
    if (col < cols - 1) ctx.fillRect(x + cellWidth - 1, y, 1, cellHeight);
    if (row < rows - 1) ctx.fillRect(x, y + cellHeight - 1, cellWidth, 1);
  }

  if (p.showFrameIndex || p.showFrameNote) {
    drawStoryboardText(ctx, p.frameNotes ?? [], {
      showFrameIndex: !!p.showFrameIndex,
      showFrameNote: !!p.showFrameNote,
      notePlacement: p.notePlacement ?? 'overlay',
      frameIndexPrefix: p.frameIndexPrefix?.trim() ? p.frameIndexPrefix : 'S',
      textColor: color(p.textColor ?? '#f8fafc'),
    }, rows, cols, layout);
  }
  const imagePath = await saveImage(p.projectId!, await encode(ctx.canvas));
  return { ...layout, imagePath, textOverlayApplied: true };
}
