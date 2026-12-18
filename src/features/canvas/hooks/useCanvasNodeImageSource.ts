import { useEffect, useMemo, useState } from 'react';

import { createCanvasImageDecodeQueue } from '@/features/canvas/application/canvasImageDecodeQueue';
import { useCanvasImageQualityStore } from '@/features/canvas/application/canvasImageQualityStore';
import {
  resolveCanvasImageTierLadder,
  waitingForNativePreview,
  type CanvasImageTierSourceInput,
} from '@/features/canvas/application/canvasImageRenderPolicy';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';

interface CanvasNodeImageSourceInput extends CanvasImageTierSourceInput {
  nodeId: string;
}

function preloadImage(source: string): Promise<void> {
  const image = new Image();
  image.decoding = 'async';
  const loaded = new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Image failed to load'));
  });

  image.src = source;
  return typeof image.decode === 'function'
    ? image.decode().catch(() => loaded)
    : loaded;
}

const imageDecodeQueue = createCanvasImageDecodeQueue(preloadImage);

export function useCanvasNodeImageSource({
  nodeId,
  imagePreviewBlockedFor,
  imageUrl,
  previewImageUrl,
  referenceImageUrl,
  displayTiers,
}: CanvasNodeImageSourceInput): string | null {
  const assignedUrl = useCanvasImageQualityStore(
    (state) => state.displayUrlByNodeId[nodeId] ?? null
  );
  const tiers = useMemo(
    () => {
      const source = {
        imageUrl, imagePreviewBlockedFor, previewImageUrl, referenceImageUrl, displayTiers,
      };
      return waitingForNativePreview(source) ? [] : resolveCanvasImageTierLadder(source);
    },
    [displayTiers, imagePreviewBlockedFor, imageUrl, previewImageUrl, referenceImageUrl]
  );
  const lowestTierUrl = tiers[0]?.url ?? null;
  const targetUrl = useMemo(() => {
    if (assignedUrl && tiers.some((tier) => tier.url === assignedUrl)) {
      return assignedUrl;
    }
    return lowestTierUrl;
  }, [assignedUrl, lowestTierUrl, tiers]);

  const lowestDisplaySource = useMemo(
    () => (lowestTierUrl ? resolveImageDisplayUrl(lowestTierUrl) : null),
    [lowestTierUrl]
  );
  const targetDisplaySource = useMemo(
    () => (targetUrl ? resolveImageDisplayUrl(targetUrl) : null),
    [targetUrl]
  );

  // Nodes start on their lowest tier and predecode any tier change before
  // swapping src so large decodes stay off the render path.
  const [displaySource, setDisplaySource] = useState<string | null>(
    () => lowestDisplaySource
  );

  useEffect(() => {
    if (!targetDisplaySource) {
      setDisplaySource(null);
      return;
    }

    if (!displaySource) {
      setDisplaySource(lowestDisplaySource ?? targetDisplaySource);
      return;
    }

    if (displaySource === targetDisplaySource) {
      return;
    }

    let cancelled = false;
    const task = imageDecodeQueue.enqueue(targetDisplaySource);
    void task.promise
      .then(() => {
        if (!cancelled) {
          setDisplaySource(targetDisplaySource);
        }
      })
      .catch(() => {
        // Keep the currently displayed tier when predecoding the target fails.
      });

    return () => {
      cancelled = true;
      task.cancel();
    };
  }, [displaySource, lowestDisplaySource, targetDisplaySource]);

  return targetDisplaySource ? displaySource : null;
}
