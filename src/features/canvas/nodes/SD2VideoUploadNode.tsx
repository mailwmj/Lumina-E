import { canCreateVideo, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { isDesktop } from '@/platform/runtime';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import {
  memo,
  useCallback,
  useEffect,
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
import { Video } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import { type VideoUploadRefNodeData } from '@/features/canvas/domain/canvasNodes';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { useCanvasStore } from '@/stores/canvasStore';
import { useProjectStore } from '@/stores/projectStore';
import { resolveVideoDisplayUrl } from '@/features/canvas/application/imageData';
import { useSettingsStore } from '@/stores/settingsStore';
import {
  canImportIntoNode,
  canvasMediaInputAccept,
  formatCanvasMediaImportFailures,
  prepareCanvasMediaImportBatch,
} from '../application/canvasMediaImport';
import { showErrorDialog } from '../application/errorDialog';

type VideoUploadNodeProps = NodeProps & {
  id: string;
  data: VideoUploadRefNodeData;
  selected?: boolean;
  width?: number;
  height?: number;
};

const DEFAULT_WIDTH = 220;
const DEFAULT_HEIGHT = 160;
const MIN_WIDTH = 180;
const MIN_HEIGHT = 120;
const MAX_WIDTH = 400;
const MAX_HEIGHT = 300;

function resolveDroppedVideoFile(event: DragEvent<HTMLElement>): File | null {
  const directFile = event.dataTransfer.files?.[0];
  if (directFile) {
    return directFile;
  }

  const item = Array.from(event.dataTransfer.items || []).find(
    (candidate) => candidate.kind === 'file' && candidate.type.startsWith('video/')
  );
  return item?.getAsFile() ?? null;
}

export const VideoUploadNode = memo(({ id, data, selected, width, height }: VideoUploadNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const getCurrentProject = useProjectStore((state) => state.getCurrentProject);
  const useUploadFilenameAsNodeTitle = useSettingsStore((state) => state.useUploadFilenameAsNodeTitle);
  const canUpload = useManagedCatalogStore(canCreateVideo);
  const inputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const resolvedWidth = Math.max(MIN_WIDTH, Math.round(width ?? DEFAULT_WIDTH));
  const resolvedHeight = Math.max(MIN_HEIGHT, Math.round(height ?? DEFAULT_HEIGHT));

  const processFile = useCallback(
    async (file: File) => {
      const projectId = getCurrentProject()?.id;
      const { items, failures } = await prepareCanvasMediaImportBatch(
        [file], projectId, useUploadFilenameAsNodeTitle, 1, 'video',
      );
      if (projectId !== getCurrentProject()?.id) return;
      if (failures.length) {
        void showErrorDialog(formatCanvasMediaImportFailures(t, failures), t('common.error'));
        return;
      }
      updateNodeData(id, items[0].data);
    },
    [getCurrentProject, id, t, updateNodeData, useUploadFilenameAsNodeTitle]
  );

  const handleDrop = useCallback(
    async (event: DragEvent<HTMLElement>) => {
      setIsDragOver(false);
      if (!isDesktop() && event.dataTransfer.files.length > 1) return;
      event.preventDefault();
      event.stopPropagation();
      const file = resolveDroppedVideoFile(event);
      if (!canImportIntoNode(file, 'video')) {
        return;
      }

      await processFile(file);
    },
    [processFile]
  );

  // Update node internals when dimensions change
  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedHeight, resolvedWidth, updateNodeInternals]);

  const handleDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!canImportIntoNode(file, 'video')) {
        return;
      }

      await processFile(file);
      event.target.value = '';
    },
    [processFile]
  );

  const handleNodeClick = useCallback(() => {
    setSelectedNode(id);
    if (!data.videoUrl) {
      inputRef.current?.click();
    }
  }, [data.videoUrl, id, setSelectedNode]);

  return (
    <div
      className={`
        group relative overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/85 p-0 transition-colors duration-150
        ${resolveNodeSurfaceStateClass(selected)}
        ${isDragOver ? 'border-accent bg-accent/5' : ''}
      `}
      style={{ width: resolvedWidth, height: resolvedHeight }}
      onClick={handleNodeClick}
      onDrop={canUpload ? handleDrop : undefined}
      onDragOver={canUpload ? handleDragOver : undefined}
      onDragLeave={handleDragLeave}
    >
      {data.videoUrl ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-3 py-2">
          <div className="relative h-full w-full overflow-hidden rounded bg-bg-dark">
            <video
              src={resolveVideoDisplayUrl(data.videoUrl)}
              controls
              className={`${selected ? 'nodrag' : 'pointer-events-none'} h-full w-full object-contain`}
              playsInline
            />
          </div>
        </div>
      ) : canUpload && (
        <label
          className="block h-full w-full overflow-hidden rounded-[var(--node-radius)] bg-bg-dark"
        >
          <div className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-2 text-text-muted/85">
            <Video className="h-7 w-7 opacity-60" />
            <span className="px-3 text-center text-[12px] leading-6">{t('node.videoUploadRef.hint')}</span>
          </div>
        </label>
      )}
      {canUpload && <input
        ref={inputRef}
        type="file"
        accept={canvasMediaInputAccept('video')}
        className="hidden"
        onChange={handleFileChange}
      />}
      <Handle
        type="source"
        id="source"
        position={Position.Right}
      />

      {/* 拖动改变大小 */}
      <NodeResizeHandle
        minWidth={MIN_WIDTH}
        minHeight={MIN_HEIGHT}
        maxWidth={MAX_WIDTH}
        maxHeight={MAX_HEIGHT}
      />
    </div>
  );
});

VideoUploadNode.displayName = 'VideoUploadNode';
