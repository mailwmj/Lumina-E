import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';

/** Scan at most once per allocation, and only for legacy images without measured dimensions. */
export function createLoadedImageLookup(
  container: ParentNode,
  metadataPixels: ReadonlyMap<string, number | null>,
  pendingSources: Set<string>
) {
  let pixelsBySrc: Map<string, number> | undefined;
  return (url: string) => {
    const measured = metadataPixels.get(url);
    if (measured != null) return measured;
    if (!pixelsBySrc) {
      pixelsBySrc = new Map();
      for (const image of container.querySelectorAll<HTMLImageElement>('.react-flow__node img[data-viewer-src]')) {
        const src = image.getAttribute('src');
        if (src && image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
          pixelsBySrc.set(src, image.naturalWidth * image.naturalHeight);
        }
      }
    }
    const src = resolveImageDisplayUrl(url);
    const pixels = pixelsBySrc.get(src);
    if (pixels === undefined) pendingSources.add(src);
    return pixels;
  };
}
