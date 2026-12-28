import { trackCanvasImport } from '../application/canvasPersistFlush';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  Position,
  useUpdateNodeInternals,
  type NodeProps,
} from '@xyflow/react';
import { isDesktop } from '@/platform/runtime';
import { Upload } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import {
  CANVAS_NODE_TYPES,
  EXPORT_RESULT_NODE_MIN_HEIGHT,
  EXPORT_RESULT_NODE_MIN_WIDTH,
  type UploadImageNodeData,
} from '@/features/canvas/domain/canvasNodes';
import {
  resolveMinEdgeFittedSize,
  resolveResizeMinConstraintsByAspect,
} from '@/features/canvas/application/imageNodeSizing';
import {
  resolveNodeDisplayName,
} from '@/features/canvas/domain/nodeDisplay';
import {
  canImportIntoNode,
  canvasMediaInputAccept,
  formatCanvasMediaImportFailures,
  prepareUploadNodeImage,
} from '@/features/canvas/application/canvasMediaImport';
import { showErrorDialog } from '@/features/canvas/application/errorDialog';
import { canvasEventBus } from '@/features/canvas/application/canvasServices';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import {
  resolveNodeStatusSurfaceClass,
  resolveNodeSurfaceStateClass,
} from '@/features/canvas/ui/nodeSurfaceStyles';
import { NodeMattingStatusOverlay } from '@/features/canvas/ui/NodeMattingStatusOverlay';
import {
  clearImageMattingNodeError,
  useImageMattingNodeState,
} from '@/features/canvas/application/imageMattingRun';
import {
  resolveImageDisplayUrl,
} from '@/features/canvas/application/imageData';
import { useCanvasNodeImageSource } from '@/features/canvas/hooks/useCanvasNodeImageSource';
import { resolveImageFileName } from '@/features/canvas/application/imageMetadata';
import { CanvasNodeImage } from '@/features/canvas/ui/CanvasNodeImage';
import { SelectedImageMetadata } from '@/features/canvas/ui/SelectedImageMetadata';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { logger } from '@/lib/logger';

type UploadNodeProps = NodeProps & {
  id: string;
  data: UploadImageNodeData;
  selected?: boolean;
};

function resolveNodeDimension(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 1) {
    return Math.round(value);
  }
  return fallback;
}

function resolveDroppedImageFile(event: DragEvent<HTMLElement>): File | null {
  const directFile = event.dataTransfer.files?.[0];
  if (directFile) {
    return directFile;
  }

  const item = Array.from(event.dataTransfer.items || []).find(
    (candidate) => candidate.kind === 'file' && candidate.type.startsWith('image/')
  );
  return item?.getAsFile() ?? null;
}

export const UploadNode = memo(({ id, data, selected, width, height }: UploadNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const useUploadFilenameAsNodeTitle = useSettingsStore((state) => state.useUploadFilenameAsNodeTitle);
  const getCurrentProject = useProjectStore((state) => state.getCurrentProject);
  const inputRef = useRef<HTMLInputElement>(null);
  const uploadSequenceRef = useRef(0);
  const uploadPerfRef = useRef<{
    sequence: number;
    name: string;
    size: number;
    startedAt: number;
    stableLoaded: boolean;
  } | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const mattingState = useImageMattingNodeState(id, data.imageUrl ?? data.referenceImageUrl);
  const isMattingRunning = mattingState?.status === 'running';
  const hasMattingError = mattingState?.status === 'error' && Boolean(mattingState.errorMessage);
  const handleDismissMattingError = useCallback(() => {
    clearImageMattingNodeError(id);
  }, [id]);
  const resolvedAspectRatio = data.aspectRatio || '1:1';
  const compactSize = resolveMinEdgeFittedSize(resolvedAspectRatio, {
    minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
    minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
  });
  const resolvedWidth = resolveNodeDimension(width, compactSize.width);
  const resolvedHeight = resolveNodeDimension(height, compactSize.height);
  const resizeConstraints = resolveResizeMinConstraintsByAspect(resolvedAspectRatio, {
    minWidth: EXPORT_RESULT_NODE_MIN_WIDTH,
    minHeight: EXPORT_RESULT_NODE_MIN_HEIGHT,
  });
  const resizeMinWidth = resizeConstraints.minWidth;
  const resizeMinHeight = resizeConstraints.minHeight;
  const metadataFileName = useMemo(
    () => resolveImageFileName(
      data.sourceFileName || data.imageUrl,
      resolveNodeDisplayName(CANVAS_NODE_TYPES.upload, data)
    ),
    [data]
  );

  const processFile = useCallback(
    async (file: File) => {
      const sequence = uploadSequenceRef.current + 1;
      uploadSequenceRef.current = sequence;
      const started = performance.now();
      clearImageMattingNodeError(id);
      // Do not give the WebView an unvalidated full-resolution object URL.
      setIsImporting(true);
      uploadPerfRef.current = null;
      try {
        const projectId = getCurrentProject()?.id;
        const prepared = await trackCanvasImport(prepareUploadNodeImage(file, projectId));
        if (uploadSequenceRef.current !== sequence) return;
        uploadPerfRef.current = { sequence, name: file.name, size: file.size, startedAt: started, stableLoaded: false };
        const nextData: Partial<UploadImageNodeData> = {
          imagePreviewBlockedFor: null,
          imageUrl: prepared.imageUrl,
          previewImageUrl: prepared.previewImageUrl,
          referenceImageUrl: prepared.referenceImageUrl,
          aspectRatio: prepared.aspectRatio || '1:1',
          sourceFileName: file.name,
        };
        if (useUploadFilenameAsNodeTitle) {
          nextData.displayName = file.name;
        }
        updateNodeData(id, nextData);

        logger.info(
          `[upload-perf][node] processFile success nodeId=${id} name="${file.name}" size=${file.size}B elapsed=${Math.round(performance.now() - started)}ms`
        );
      } catch (error) {
        if (uploadSequenceRef.current !== sequence) return;
        logger.error('[upload-perf][node] processFile failed', error);
        void showErrorDialog(formatCanvasMediaImportFailures(t, [{ path: file.name, mime: file.type, error }]), t('common.error'));
      } finally {
        if (uploadSequenceRef.current === sequence) setIsImporting(false);
      }
    },
    [getCurrentProject, id, t, updateNodeData, useUploadFilenameAsNodeTitle]
  );

  const handleImageLoad = useCallback(() => {
    const perf = uploadPerfRef.current;
    if (perf && !perf.stableLoaded) {
      const now = performance.now();
      perf.stableLoaded = true;
      logger.info(
        `[upload-perf][e2e] stable-visible nodeId=${id} name="${perf.name}" size=${perf.size}B elapsed=${Math.round(now - perf.startedAt)}ms`
      );
      requestAnimationFrame(() => {
        const nextPerf = uploadPerfRef.current;
        if (!nextPerf || nextPerf.sequence !== perf.sequence) {
          return;
        }
        logger.info(
          `[upload-perf][e2e] stable-painted nodeId=${id} name="${nextPerf.name}" elapsed=${Math.round(performance.now() - nextPerf.startedAt)}ms`
        );
      });
    }
  }, [id]);

  const handleDrop = useCallback(
    async (event: DragEvent<HTMLElement>) => {
      if (!isDesktop() && event.dataTransfer.files.length > 1) return;
      event.preventDefault();
      event.stopPropagation();
      const file = resolveDroppedImageFile(event);
      if (!canImportIntoNode(file, 'image')) {
        return;
      }

      await processFile(file);
    },
    [processFile]
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!canImportIntoNode(file, 'image')) {
        return;
      }

      await processFile(file);
      event.target.value = '';
    },
    [processFile]
  );

  useEffect(() => {
    return canvasEventBus.subscribe('upload-node/reupload', ({ nodeId }) => {
      if (nodeId !== id) {
        return;
      }
      inputRef.current?.click();
    });
  }, [id]);

  useEffect(() => {
    return canvasEventBus.subscribe('upload-node/paste-image', ({ nodeId, file }) => {
      if (nodeId !== id || !canImportIntoNode(file, 'image')) {
        return;
      }
      void processFile(file);
    });
  }, [id, processFile]);

  const handleNodeClick = useCallback(() => {
    setSelectedNode(id);
    if (!data.imageUrl && !isImporting) {
      inputRef.current?.click();
    }
  }, [data.imageUrl, id, setSelectedNode, isImporting]);

  useEffect(() => () => {
    uploadPerfRef.current = null;
    uploadSequenceRef.current += 1;
  }, []);

  const viewerSource = data.imageUrl ? resolveImageDisplayUrl(data.imageUrl) : null;
  const previewBlocked = data.imageUrl && data.imagePreviewBlockedFor === data.imageUrl;
  const imageSource = useCanvasNodeImageSource({
    imagePreviewBlockedFor: data.imagePreviewBlockedFor,
    nodeId: id,
    imageUrl: data.imageUrl,
    previewImageUrl: data.previewImageUrl,
    referenceImageUrl: data.referenceImageUrl,
    displayTiers: data.displayTiers,
  });

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);

  return (
    <div
      className={`
        upload-node group relative overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-colors duration-150
        ${hasMattingError
          ? resolveNodeStatusSurfaceClass('danger', selected)
          : resolveNodeSurfaceStateClass(selected)}
      `}
      style={{ width: resolvedWidth, height: resolvedHeight }}
      aria-busy={isMattingRunning || isImporting || undefined}
      onClick={handleNodeClick}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
    >
      {data.imageUrl && !imageSource ? (
        <div className="flex h-full items-center justify-center px-4 text-center text-xs text-text-muted">
          {previewBlocked ? t('node.imageNode.previewBlocked') : t('node.imageNode.previewPending')}
        </div>
      ) : viewerSource ? (
        <div
          className="upload-preview relative h-full w-full overflow-hidden rounded-[var(--node-radius)] bg-bg-dark"
          tabIndex={isDesktop() ? undefined : 0}
          onKeyDown={isDesktop() ? undefined : (event) => {
            if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
            event.stopPropagation();
            useCanvasStore.getState().openImageViewer(viewerSource, [], id);
          }}
        >
          <CanvasNodeImage
            viewerNodeId={id}
            src={imageSource ?? ''}
            viewerSourceUrl={viewerSource}
            alt={t('node.upload.uploadedAlt')}
            className="h-full w-full object-contain"
            onLoad={handleImageLoad}
            showResolutionPreview={false}
          />
          <NodeMattingStatusOverlay
            state={mattingState}
            onDismissError={handleDismissMattingError}
          />
        </div>
      ) : (
        <label
          role={isDesktop() ? undefined : 'button'}
          tabIndex={isDesktop() ? undefined : 0}
          onKeyDown={isDesktop() ? undefined : (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            event.stopPropagation();
            handleNodeClick();
          }}
          className="upload-zone block h-full w-full overflow-hidden rounded-[var(--node-radius)] bg-bg-dark"
        >
          <div className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-2 text-text-muted/85">
            <Upload className="h-7 w-7 opacity-60" />
            <span className="px-3 text-center text-[12px] leading-6">{isImporting ? t('common.loading') : t('node.upload.hint')}</span>
          </div>
        </label>
      )}
      <input
        ref={inputRef}
        type="file"
        accept={canvasMediaInputAccept('image')}
        className="hidden"
        onChange={handleFileChange}
      />

      {selected && data.imageUrl && imageSource && (
        <SelectedImageMetadata
          filename={metadataFileName}
          imageSource={resolveImageDisplayUrl(data.imageUrl)}
        />
      )}

      <Handle
        type="source"
        id="source"
        position={Position.Right}
      />
      <NodeResizeHandle
        minWidth={resizeMinWidth}
        minHeight={resizeMinHeight}
        maxWidth={1400}
        maxHeight={1400}
      />
    </div>
  );
});

UploadNode.displayName = 'UploadNode';
