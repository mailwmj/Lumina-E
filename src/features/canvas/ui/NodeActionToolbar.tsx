import { resolveNodeDisplayName } from '../domain/nodeDisplay';
import { showErrorDialog } from '../application/errorDialog';
import { isDesktop, supportsCommand } from '@/platform/runtime';
import { useImageCopy } from './ImageCopyButton';
import { downloadImage } from '../application/imageDownload';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { NodeToolbar as ReactFlowNodeToolbar } from '@xyflow/react';
import { createPortal } from 'react-dom';
import { usePopoverDismiss } from '@/components/ui/usePopoverDismiss';
import {
  Blocks,
  Copy,
  Crop,
  Download,
  Eraser,
  Eye,
  FolderOpen,
  Info,
  Loader2,
  PenLine,
  RefreshCw,
  Scissors,
  Sparkles,
  Unlink2,
} from '@/components/ui/icons';
import { arrangeWorkflow } from '@/features/canvas-agent/application/workflowLayout';
import { Rows3, Columns3, Check, MessageSquarePlus, MessageSquareText } from 'lucide-react';
import { save } from '@tauri-apps/plugin-dialog';
import { dirname, downloadDir, join } from '@tauri-apps/api/path';
import { useTranslation } from 'react-i18next';

import {
  NODE_TOOL_TYPES,
  isExportImageNode,
  isExportVideoNode,
  isGroupNode,
  isImageEditNode,
  isModel3dResultNode,
  isStoryboardGenNode,
  isStoryboardSplitNode,
  isUploadNode,
  type CanvasWorkflowNode,
  type NodeToolType,
} from '@/features/canvas/domain/canvasNodes';
import { canContinueFromImage, continueFromImage } from '@/features/canvas/application/continueFromImage';
import { canAddNodeToAgentChat, useAgentCanvasIndex } from '../application/agentCanvasIndex';
import { canvasEventBus } from '@/features/canvas/application/canvasServices';
import { getNodeToolPlugins } from '@/features/canvas/tools';
import type { ToolIconKey } from '@/features/canvas/tools';
import { SelectionPanel } from './SelectionPanel';
import { UiChipButton } from '@/components/ui';
import {
  saveVideoSourceToPath,
} from '@/commands/image';
import { useSettingsStore } from '@/stores/settingsStore';
import { useCanvasStore } from '@/stores/canvasStore';
import { UI_POPOVER_TRANSITION_MS } from '@/components/ui/motion';
import { sanitizeStoryboardText } from '@/features/canvas/application/storyboardText';
import { buildGenerationErrorReport } from '@/features/canvas/application/generationErrorReport';
import {
  downloadModel3dFile,
  downloadModel3dPartsZip,
  listModel3dDownloadOptions,
  resolveModel3dDefaultFormat,
} from '@/features/canvas/application/model3dDownload';
import { Model3DDownloadMenu } from './Model3DDownloadMenu';
import {
  ImageMattingRunError,
  runImageMattingForNode,
  useImageMattingNodeState,
} from '@/features/canvas/application/imageMattingRun';
import { listManagedImageMattingModels, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { createModel3dSplitNodeForResult } from '@/features/canvas/application/model3dSplitRun';

import { logger } from '@/lib/logger';
import {
  NODE_TOOLBAR_ALIGN,
  NODE_TOOLBAR_CLASS,
  NODE_TOOLBAR_OFFSET,
  NODE_TOOLBAR_POSITION,
  partitionNodeToolbarActions,
} from './nodeToolbarConfig';
import { NodeToolbarOverflowMenu, type NodeToolbarAction } from './NodeToolbarOverflowMenu';

interface NodeActionToolbarProps {
  node: CanvasWorkflowNode;
}

const toolIconMap: Record<ToolIconKey, typeof Crop> = {
  crop: Crop,
  annotate: PenLine,
  split: Scissors,
};

const MODEL3D_DOWNLOAD_MENU_WIDTH = 300;
const MODEL3D_DOWNLOAD_MENU_HEIGHT = 220;
const MODEL3D_DOWNLOAD_MENU_MIN_HEIGHT = 160;
const VIEWPORT_MARGIN = 8;

/** Keeps the download menu inside the viewport (portal, so coordinates are viewport-based). */
function resolveModel3dMenuPosition(anchor: { x: number; y: number }): {
  left: string;
  top: string;
  maxHeight: string;
} {
  const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth;
  const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(anchor.x, viewportWidth - MODEL3D_DOWNLOAD_MENU_WIDTH - VIEWPORT_MARGIN));
  const preferredTop = Math.min(anchor.y + 8, viewportHeight - MODEL3D_DOWNLOAD_MENU_HEIGHT - VIEWPORT_MARGIN);
  const top = Math.max(VIEWPORT_MARGIN, preferredTop);
  // Whatever room is left below the trigger; the panel scrolls inside it.
  const maxHeight = Math.max(
    MODEL3D_DOWNLOAD_MENU_MIN_HEIGHT,
    viewportHeight - top - VIEWPORT_MARGIN
  );
  return { left: `${left}px`, top: `${top}px`, maxHeight: `${maxHeight}px` };
}

const ICON_CLASS = 'h-3.5 w-3.5';
const TOOLBAR_CHIP_CLASS =
  'h-8 gap-1.5 rounded-full px-2.5 text-xs !border-transparent !bg-transparent text-text-dark hover:!border-transparent hover:!bg-[var(--ui-hover)]';
const COPY_SUCCESS_CLASS = '!border-emerald-400/70 !bg-emerald-500/20 !text-emerald-200 hover:!bg-emerald-500/30';

export const NodeActionToolbar = memo(({ node }: NodeActionToolbarProps) => {
  const { t, i18n } = useTranslation();
  const isReferenced = useAgentCanvasIndex((state) => state.referencedNodeIds.has(node.id));
  const hasOrigin = useAgentCanvasIndex((state) => state.originNodeIds.has(node.id));
  const isImageEdit = isImageEditNode(node);
  const isStoryboardGen = isStoryboardGenNode(node);
  const isStoryboardSplit = isStoryboardSplitNode(node);
  const canCopyStoryboardText = isStoryboardGen || isStoryboardSplit;
  const tools = useMemo(() => supportsCommand('crop_image_source') ? getNodeToolPlugins(node) : [], [node]);
  const ungroupNode = useCanvasStore((state) => state.ungroupNode);
  const canReupload = isUploadNode(node) && Boolean(node.data.imageUrl);
  const downloadPresetPaths = useSettingsStore((state) => state.downloadPresetPaths);
  const lastDownloadDirectory = useSettingsStore((state) => state.lastDownloadDirectory);
  const setLastDownloadDirectory = useSettingsStore((state) => state.setLastDownloadDirectory);
  const ignoreAtTagWhenCopyingAndGenerating = useSettingsStore(
    (state) => state.ignoreAtTagWhenCopyingAndGenerating
  );
  const [downloadMenu, setDownloadMenu] = useState<{ x: number; y: number } | null>(null);
  const [isDownloadMenuVisible, setIsDownloadMenuVisible] = useState(false);
  const [isCopyTextSuccess, setIsCopyTextSuccess] = useState(false);
  const [isCopyErrorSuccess, setIsCopyErrorSuccess] = useState(false);
  const downloadMenuRef = useRef<HTMLDivElement | null>(null);
  const copyTextFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyErrorFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadMenuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageSource = useMemo(() => {
    if (isUploadNode(node) || isImageEditNode(node) || isExportImageNode(node)) {
      return node.data.imageUrl || node.data.previewImageUrl || null;
    }
    return null;
  }, [node]);
  const canHandleImage = Boolean(imageSource);
  // Video source for export video nodes
  const videoSource = useMemo(() => {
    if (isExportVideoNode(node)) {
      return node.data.videoUrl || null;
    }
    return null;
  }, [node]);
  const canHandleVideo = Boolean(videoSource);

  const isErrorReportableNode = isExportImageNode(node) || isModel3dResultNode(node);
  const generationError =
    isErrorReportableNode
    && typeof (node.data as { generationError?: unknown }).generationError === 'string'
      ? ((node.data as { generationError?: string }).generationError ?? '').trim()
      : '';
  const generationErrorCode =
    isErrorReportableNode
    && typeof node.data.generationErrorCode === 'string'
      ? node.data.generationErrorCode.trim()
      : '';
  const generationErrorDetails =
    isErrorReportableNode
    && typeof (node.data as { generationErrorDetails?: unknown }).generationErrorDetails === 'string'
      ? ((node.data as { generationErrorDetails?: string }).generationErrorDetails ?? '').trim()
      : '';
  const canCopyGenerationError = isErrorReportableNode && generationError.length > 0;
  const generationErrorReport = useMemo(
    () =>
      buildGenerationErrorReport({
        errorMessage: generationError || t('ai.error'),
        errorCode: generationErrorCode || undefined,
        errorDetails: generationErrorCode ? undefined : (generationErrorDetails || undefined),
        context: (node.data as { generationDebugContext?: unknown }).generationDebugContext,
      }),
    [generationError, generationErrorCode, generationErrorDetails, node.data, t]
  );

  const closeDownloadMenu = useCallback(() => {
    setIsDownloadMenuVisible(false);
    if (downloadMenuCloseTimerRef.current) {
      clearTimeout(downloadMenuCloseTimerRef.current);
    }
    downloadMenuCloseTimerRef.current = setTimeout(() => {
      setDownloadMenu(null);
      downloadMenuCloseTimerRef.current = null;
    }, UI_POPOVER_TRANSITION_MS);
  }, []);

  const resolveToolLabel = useCallback((toolType: NodeToolType) => {
    if (toolType === NODE_TOOL_TYPES.crop) {
      return t('tool.crop');
    }
    if (toolType === NODE_TOOL_TYPES.annotate) {
      return t('tool.annotate');
    }
    if (toolType === NODE_TOOL_TYPES.splitStoryboard) {
      return t('tool.split');
    }
    return '';
  }, [t]);

  useEffect(() => {
    if (!downloadMenu) {
      return;
    }

    const onPointerDown = (event: PointerEvent) => {
      const menuElement = downloadMenuRef.current;
      if (!menuElement) {
        closeDownloadMenu();
        return;
      }
      if (menuElement.contains(event.target as Node)) {
        return;
      }
      closeDownloadMenu();
    };

    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [closeDownloadMenu, downloadMenu]);

  useEffect(() => {
    if (!downloadMenu) {
      return;
    }
    const frameId = requestAnimationFrame(() => {
      setIsDownloadMenuVisible(true);
    });
    return () => {
      cancelAnimationFrame(frameId);
    };
  }, [downloadMenu]);

  useEffect(() => {
    return () => {
      if (copyTextFeedbackTimerRef.current) {
        clearTimeout(copyTextFeedbackTimerRef.current);
      }
      if (copyErrorFeedbackTimerRef.current) {
        clearTimeout(copyErrorFeedbackTimerRef.current);
      }
      if (downloadMenuCloseTimerRef.current) {
        clearTimeout(downloadMenuCloseTimerRef.current);
      }
    };
  }, []);

  const storyboardText = useMemo(() => {
    if (isStoryboardGen) {
      return node.data.frames
        .map((frame, index) => t('nodeToolbar.storyboardLine', {
          index: String(index + 1).padStart(2, '0'),
          content: sanitizeStoryboardText(
            frame.description ?? '',
            ignoreAtTagWhenCopyingAndGenerating
          ),
        }))
        .join('\n');
    }
    if (isStoryboardSplit) {
      const orderedFrames = [...node.data.frames].sort((a, b) => a.order - b.order);
      return orderedFrames
        .map((frame, index) => t('nodeToolbar.storyboardLine', {
          index: String(index + 1).padStart(2, '0'),
          content: sanitizeStoryboardText(frame.note ?? '', ignoreAtTagWhenCopyingAndGenerating),
        }))
        .join('\n');
    }
    return '';
  }, [ignoreAtTagWhenCopyingAndGenerating, isStoryboardGen, isStoryboardSplit, node, t, i18n.language]);

  const handleCopyStoryboardText = useCallback(async () => {
    if (!storyboardText) {
      return;
    }

    setIsCopyTextSuccess(true);
    if (copyTextFeedbackTimerRef.current) {
      clearTimeout(copyTextFeedbackTimerRef.current);
    }
    copyTextFeedbackTimerRef.current = setTimeout(() => {
      setIsCopyTextSuccess(false);
      copyTextFeedbackTimerRef.current = null;
    }, 1100);

    try {
      await navigator.clipboard.writeText(storyboardText);
    } catch (error) {
      logger.error('Failed to copy storyboard text', error);
    }
  }, [storyboardText]);

  const handleCopyGenerationError = useCallback(async () => {
    if (!canCopyGenerationError) {
      return;
    }

    setIsCopyErrorSuccess(true);
    if (copyErrorFeedbackTimerRef.current) {
      clearTimeout(copyErrorFeedbackTimerRef.current);
    }
    copyErrorFeedbackTimerRef.current = setTimeout(() => {
      setIsCopyErrorSuccess(false);
      copyErrorFeedbackTimerRef.current = null;
    }, 1100);

    try {
      await navigator.clipboard.writeText(generationErrorReport);
    } catch (error) {
      logger.error('Failed to copy generation error report', error);
    }
  }, [canCopyGenerationError, generationErrorReport]);

  const handleDownloadSaveAs = useCallback(async () => {
    if (!imageSource) return;
    const result = await downloadImage(imageSource, { nodeId: node.id });
    if (result === 'saved') closeDownloadMenu();
    if (!isDesktop() && result === 'failed') void showErrorDialog(t('viewer.downloadFailed'), t('common.error'));
  }, [imageSource, node.id, closeDownloadMenu, t]);
  const handleDownloadToPreset = useCallback(async (targetDir: string) => {
    if (imageSource && await downloadImage(imageSource, { nodeId: node.id, targetDir }) === 'saved') closeDownloadMenu();
  }, [imageSource, node.id, closeDownloadMenu]);

  // Video download handlers
  const handleVideoDownloadSaveAs = useCallback(async () => {
    if (!videoSource) {
      return;
    }
    try {
      if (!isDesktop()) {
        await saveVideoSourceToPath(videoSource, resolveNodeDisplayName(node.type, node.data));
        return;
      }
      const downloadPath = lastDownloadDirectory || await downloadDir();
      const defaultFilePath = await join(downloadPath, `node-${node.id}.mp4`);
      const selectedPath = await save({
        defaultPath: defaultFilePath,
        filters: [{ name: 'Video', extensions: ['mp4'] }],
        title: '保存视频',
      });
      logger.info('[VideoDownload] save dialog returned:', selectedPath);
      if (!selectedPath || Array.isArray(selectedPath)) {
        logger.info('[VideoDownload] save cancelled or invalid path');
        return;
      }
      await saveVideoSourceToPath(videoSource, selectedPath);
      setLastDownloadDirectory(await dirname(selectedPath));
      closeDownloadMenu();
    } catch (error) {
      logger.error('Failed to save video with save-as', error);
      if (!isDesktop()) void showErrorDialog(t('viewer.downloadFailed'), t('common.error'));
    }
  }, [
    closeDownloadMenu,
    lastDownloadDirectory,
    node, t,
    setLastDownloadDirectory,
    videoSource,
  ]);

  const handleVideoDownloadToPreset = useCallback(
    async (targetDir: string) => {
      if (!videoSource) {
        return;
      }
      try {
        const targetPath = `${targetDir}/${node.id}.mp4`;
        await saveVideoSourceToPath(videoSource, targetPath);
        setLastDownloadDirectory(targetDir);
        closeDownloadMenu();
      } catch (error) {
        logger.error('Failed to save video to preset dir', error);
      }
    },
    [closeDownloadMenu, node.id, setLastDownloadDirectory, videoSource]
  );

  const isModel3dResultReady = isDesktop() && isModel3dResultNode(node)
    && !node.data.isGenerating
    && !node.data.generationError;
  const model3dDownloadOptions = useMemo(
    () => (isModel3dResultReady ? listModel3dDownloadOptions(node.data) : []),
    [isModel3dResultReady, node]
  );
  const model3dDefaultFormat = useMemo(
    () => (isModel3dResultReady ? resolveModel3dDefaultFormat(node.data) : null),
    [isModel3dResultReady, node]
  );
  const model3dPartPaths = isModel3dResultReady && node.data.parts ? node.data.parts.map((part) => part.path) : null;
  const canViewModel3d = isModel3dResultReady && (Boolean(node.data.modelUrl) || Boolean(node.data.parts?.length));
  const canSplitModel3d = isModel3dResultReady;
  // Split results download as one parts zip even when no merged GLB exists.
  const canDownloadModel3d = isModel3dResultReady
    && (model3dDownloadOptions.length > 0 || Boolean(model3dPartPaths?.length));
  const [model3dDownloadAnchor, setModel3dDownloadAnchor] = useState<{ x: number; y: number } | null>(null);
  const model3dDownloadTriggerRef = useRef<HTMLElement | null>(null);
  const model3dDownloadPanelRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss({
    isOpen: model3dDownloadAnchor !== null,
    onDismiss: () => setModel3dDownloadAnchor(null),
    triggerRef: model3dDownloadTriggerRef,
    panelRef: model3dDownloadPanelRef,
    restoreFocusOnOutsideClick: true,
  });

  const handleModel3dDownload = useCallback(async (targetDir?: string) => {
    if (!isModel3dResultNode(node)) return;
    if (model3dPartPaths) {
      await downloadModel3dPartsZip({ nodeId: node.id, partPaths: model3dPartPaths, targetDir });
      return;
    }
    const format = model3dDefaultFormat ?? model3dDownloadOptions[0]?.format ?? 'glb';
    const path = model3dDownloadOptions.find((option) => option.format === format)?.path ?? model3dDownloadOptions[0]?.path;
    if (!path) return;
    await downloadModel3dFile({ nodeId: node.id, path, format, targetDir });
  }, [model3dDefaultFormat, model3dDownloadOptions, model3dPartPaths, node]);

  const canShowGenerationRecord = isExportImageNode(node)
    && Boolean(node.data.generationRecord)
    && Boolean(node.data.imageUrl)
    && !node.data.isGenerating
    && !node.data.generationError;
  const copyImageSource = (isUploadNode(node) || isExportImageNode(node)) ? node.data.imageUrl || null : null;
  const canCopyImage = supportsCommand('copy_image_source_to_clipboard') && Boolean(copyImageSource);
  const imageCopy = useImageCopy(copyImageSource);
  const isImageNode = isUploadNode(node) || isExportImageNode(node);
  // Without an image_matting model in the catalog the entry point must not exist at all.
  const managedModels = useManagedCatalogStore((state) => state.models);
  const hasImageMattingModel = useMemo(
    () => isDesktop() && listManagedImageMattingModels(managedModels).length > 0,
    [managedModels]
  );
  const canRemoveBackground = hasImageMattingModel
    && isImageNode
    && Boolean(node.data.imageUrl)
    && !node.data.isGenerating
    && !node.data.generationError;
  const mattingState = useImageMattingNodeState(node.id);
  const isRemovingBackground = mattingState?.status === 'running';
  const handleRemoveBackground = useCallback(async () => {
    if (isRemovingBackground) return;
    try {
      await runImageMattingForNode(node.id, { t });
    } catch (error) {
      if (error instanceof ImageMattingRunError && (error.code === 'ALREADY_RUNNING' || error.code === 'PROJECT_CHANGED')) {
        return;
      }
      logger.warn('[NodeActionToolbar] background removal failed', { nodeId: node.id, error });
    }
  }, [isRemovingBackground, node.id, t]);
  const actions: NodeToolbarAction[] = [];
  if (canShowGenerationRecord) {
    actions.push({
      id: 'generationRecord', icon: <Info className={ICON_CLASS} />, label: t('generationRecord.title'),
      onSelect: () => canvasEventBus.publish('generation-record/open', { nodeId: node.id }),
    });
  }
  if (canCopyImage) {
    actions.push({
      id: 'copyImage', icon: <Copy className={ICON_CLASS} />, label: imageCopy.label, disabled: imageCopy.busy,
      keepMenuOpen: true, alert: imageCopy.error, onSelect: () => void imageCopy.copy(),
    });
  }
  if (canViewModel3d) {
    actions.push({
      id: 'model3dView', icon: <Eye className={ICON_CLASS} />, label: t('model3d.toolbar.view'),
      onSelect: () => canvasEventBus.publish('model3d-viewer/open', { nodeId: node.id }),
    });
  }
  if (canSplitModel3d) {
    actions.push({
      id: 'model3dSplit', icon: <Blocks className={ICON_CLASS} />, label: t('model3d.toolbar.split'),
      onSelect: () => createModel3dSplitNodeForResult(node.id),
    });
  }
  if (canDownloadModel3d) {
    actions.push({
      id: 'download', icon: <Download className={ICON_CLASS} />, label: t('nodeToolbar.download'),
      onSelect: (event) => {
        // One artifact (single format, or the parts zip) saves straight away;
        // formats and preset directories need the menu.
        const presetRequired = downloadPresetPaths.length > 0;
        const singleArtifact = model3dPartPaths ? true : model3dDownloadOptions.length === 1;
        if (!presetRequired && singleArtifact) {
          void handleModel3dDownload();
          return;
        }
        model3dDownloadTriggerRef.current = event.currentTarget;
        setModel3dDownloadAnchor({ x: event.clientX, y: event.clientY });
      },
    });
  }
  if (canAddNodeToAgentChat(node)) {
    actions.push({
      id: 'addToChat',
      icon: isReferenced ? <Check className={ICON_CLASS} /> : <MessageSquarePlus className={ICON_CLASS} />,
      label: t(isReferenced ? 'agent.toolbar.addedToChat' : 'agent.toolbar.addToChat'),
      disabled: isReferenced,
      onSelect: () => canvasEventBus.publish('agent/add-references', { nodeIds: [node.id] }),
    });
  }
  if (isDesktop() && hasOrigin) {
    actions.push({
      id: 'openConversation', icon: <MessageSquareText className={ICON_CLASS} />, label: t('agent.toolbar.openConversation'),
      onSelect: () => canvasEventBus.publish('agent/open-origin', { nodeId: node.id }),
    });
  }
  if (canContinueFromImage(node)) {
    actions.push({
      id: 'continueFromImage', icon: <Sparkles className={ICON_CLASS} />, label: t('nodeToolbar.continueFromImageShort'),
      onSelect: () => continueFromImage(node.id),
    });
  }
  if (!isImageEdit) {
    for (const tool of tools) {
      const Icon = toolIconMap[tool.icon] ?? Crop;
      actions.push({
        id: tool.type, icon: <Icon className={ICON_CLASS} />, label: resolveToolLabel(tool.type),
        onSelect: () => canvasEventBus.publish('tool-dialog/open', { nodeId: node.id, toolType: tool.type }),
      });
    }
    if (canReupload) {
      actions.push({
        id: 'reupload', icon: <RefreshCw className={ICON_CLASS} />, label: t('nodeToolbar.reupload'),
        onSelect: () => canvasEventBus.publish('upload-node/reupload', { nodeId: node.id }),
      });
    }
    if (canCopyStoryboardText) {
      actions.push({
        id: 'copyText', icon: <Copy className={ICON_CLASS} />,
        label: isCopyTextSuccess ? t('nodeToolbar.copied') : t('nodeToolbar.copyText'),
        chipClassName: isCopyTextSuccess ? COPY_SUCCESS_CLASS : '', keepMenuOpen: true,
        onSelect: () => void handleCopyStoryboardText(),
      });
    }
    if (canCopyGenerationError) {
      actions.push({
        id: 'copyErrorReport', icon: <Copy className={ICON_CLASS} />,
        label: isCopyErrorSuccess ? t('nodeToolbar.copied') : t('nodeToolbar.copyErrorReport'),
        chipClassName: isCopyErrorSuccess ? COPY_SUCCESS_CLASS : '!border-red-500/45 !bg-red-500/15 !text-red-200 hover:!bg-red-500/25',
        keepMenuOpen: true,
        onSelect: () => void handleCopyGenerationError(),
      });
    }
    if (canRemoveBackground) {
      actions.push({
        id: 'removeBackground',
        icon: isRemovingBackground ? <Loader2 className={`${ICON_CLASS} animate-spin`} /> : <Eraser className={ICON_CLASS} />,
        label: t(isRemovingBackground ? 'nodeToolbar.removeBackgroundRunning' : 'nodeToolbar.removeBackground'),
        disabled: isRemovingBackground,
        onSelect: () => void handleRemoveBackground(),
      });
    }
    if ((canHandleImage && supportsCommand('save_image_source_to_path'))
      || (canHandleVideo && supportsCommand('save_video_source_to_path'))) {
      actions.push({
        id: 'download', icon: <Download className={ICON_CLASS} />, label: t('nodeToolbar.download'),
        onSelect: (event) => {
          if (!isDesktop() || downloadPresetPaths.length === 0) {
            void (canHandleVideo ? handleVideoDownloadSaveAs() : handleDownloadSaveAs());
            return;
          }
          setDownloadMenu({ x: event.clientX, y: event.clientY });
          setIsDownloadMenuVisible(false);
        },
      });
    }
    if (isGroupNode(node) && node.data.workflowGroup) {
      const tidy = (batch: boolean) => {
        const state = useCanvasStore.getState();
        const groupIds = batch ? state.nodes
          .filter(n => n.data.workflowGroup && n.data.workflowBatchId === node.data.workflowBatchId)
          .map(n => n.id) : [node.id];
        state.applyWorkflow(arrangeWorkflow(state.nodes, state.edges, groupIds), state.edges);
      };
      actions.push(
        { id: 'arrangeShot', icon: <Columns3 className={ICON_CLASS} />, label: t('nodeToolbar.arrangeShot'),
          onSelect: () => tidy(false) },
        { id: 'arrangeBatch', icon: <Rows3 className={ICON_CLASS} />, label: t('nodeToolbar.arrangeBatch'),
          onSelect: () => tidy(true) },
      );
    }
    if (isGroupNode(node)) {
      actions.push({
        id: 'ungroup', icon: <Unlink2 className={ICON_CLASS} />, label: t('nodeToolbar.ungroup'), danger: true,
        chipClassName: 'hover:!border-amber-400/60 hover:!bg-amber-500/20 hover:!text-amber-200',
        onSelect: () => {
          closeDownloadMenu();
          ungroupNode(node.id);
        },
      });
    }
  }

  if (actions.length === 0) {
    return null;
  }
  const { inline, overflowSections } = partitionNodeToolbarActions(actions);

  return (
    <ReactFlowNodeToolbar
      nodeId={node.id}
      isVisible
      position={NODE_TOOLBAR_POSITION}
      align={NODE_TOOLBAR_ALIGN}
      offset={NODE_TOOLBAR_OFFSET}
      className={NODE_TOOLBAR_CLASS}
    >
      <SelectionPanel>
        {inline.map((action) => (
          <Fragment key={action.id}>
            <UiChipButton
              className={`${TOOLBAR_CHIP_CLASS} ${action.chipClassName ?? ''}`}
              data-action={action.id}
              data-feedback={action.id === 'copyText' ? isCopyTextSuccess : action.id === 'copyErrorReport' && isCopyErrorSuccess}
              disabled={action.disabled}
              onClick={(event) => {
                event.stopPropagation();
                action.onSelect(event);
              }}
            >
              {action.icon}
              {action.label}
            </UiChipButton>
            {action.alert && <span role="alert" className="max-w-xs text-xs text-red-500">{action.alert}</span>}
          </Fragment>
        ))}
        {overflowSections.length > 0 && (
          <NodeToolbarOverflowMenu sections={overflowSections} triggerClassName={`${TOOLBAR_CHIP_CLASS} w-8 justify-center !px-0`} />
        )}
      </SelectionPanel>

      {model3dDownloadAnchor && isModel3dResultNode(node) && typeof document !== 'undefined' && createPortal(
        <div
          ref={model3dDownloadPanelRef}
          className="fixed z-[120] w-[300px] overflow-y-auto"
          style={resolveModel3dMenuPosition(model3dDownloadAnchor)}
        >
          <Model3DDownloadMenu
            nodeId={node.id}
            options={model3dDownloadOptions}
            defaultFormat={model3dDefaultFormat}
            partPaths={model3dPartPaths}
            onClose={() => setModel3dDownloadAnchor(null)}
          />
        </div>,
        document.body
      )}

      {!isImageEdit && downloadMenu && (
        <div
          ref={downloadMenuRef}
          className={`fixed z-[120] min-w-[280px] rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] p-2 shadow-[var(--ui-shadow-panel)] transition-opacity duration-150 ${isDownloadMenuVisible ? 'opacity-100' : 'opacity-0'}`}
          style={{ left: `${downloadMenu.x}px`, top: `${downloadMenu.y}px` }}
        >
          <button
            type="button"
            className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm text-text-dark transition-colors hover:bg-[var(--ui-hover)]"
            onClick={() => {
              if (canHandleVideo) {
                void handleVideoDownloadSaveAs();
              } else {
                void handleDownloadSaveAs();
              }
            }}
          >
            <Download className="h-4 w-4" />
            {t('nodeToolbar.saveAs')}
          </button>

          {downloadPresetPaths.length > 0 ? (
            <div className="mt-1 space-y-1 border-t border-[var(--ui-border-soft)] pt-2">
              {downloadPresetPaths.map((path) => (
                <button
                  key={path}
                  type="button"
                  className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-text-dark transition-colors hover:bg-[var(--ui-hover)]"
                  onClick={() => {
                    if (canHandleVideo) {
                      void handleVideoDownloadToPreset(path);
                    } else {
                      void handleDownloadToPreset(path);
                    }
                  }}
                  title={path}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                  <span className="truncate">{path}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="mt-1 border-t border-[var(--ui-border-soft)] px-2.5 pt-2 text-xs text-text-muted">
              {t('nodeToolbar.noDownloadPresetPathsHint')}
            </div>
          )}
        </div>
      )}
    </ReactFlowNodeToolbar>
  );
});

NodeActionToolbar.displayName = 'NodeActionToolbar';
