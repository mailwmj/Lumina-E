import { NodeTextField } from '../ui/NodeTextField';
import { imageSale } from '@/features/managed/generationCredits';
import { GenerationPrice, generationLabel } from '@/features/managed/GenerationPrice';
import { resolveTextGenerationInputs } from '../application/textGenerationInputs';
import { isDesktop, supportsCommand } from '@/platform/runtime';
import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  memo,
  useMemo,
  useState,
  useCallback,
  useEffect,
  useRef,
} from 'react';
import { createPortal } from 'react-dom';
import { Position, useUpdateNodeInternals } from '@xyflow/react';
import { Loader2, Sparkles, Wand2 } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import {
  AUTO_REQUEST_ASPECT_RATIO,
  CANVAS_NODE_TYPES,
  DEFAULT_ASPECT_RATIO,
  EXPORT_RESULT_NODE_DEFAULT_WIDTH,
  EXPORT_RESULT_NODE_LAYOUT_HEIGHT,
  type ImageSize,
  type StoryboardRatioControlMode,
  type StoryboardGenNodeData,
} from '@/features/canvas/domain/canvasNodes';
import { EXPORT_RESULT_DISPLAY_NAME } from '@/features/canvas/domain/nodeDisplay';
import { useCanvasStore } from '@/stores/canvasStore';
import { currentCanvas, liveOutputs, liveSubmissionFailure, ownsSubmission, saveLiveRequests, useLiveOutputs } from '../application/liveImageSubmission';
import { useProjectStore } from '@/stores/projectStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import {
  canvasAiGateway,
  graphImageResolver,
} from '@/features/canvas/application/canvasServices';
import { polishText } from '@/features/canvas/infrastructure/textPolishService';
import { resolveErrorContent, showErrorDialog } from '@/features/canvas/application/errorDialog';
import {
  detectAspectRatio,
  parseAspectRatio,
  resolveImageDisplayUrl,
} from '@/features/canvas/application/imageData';
import {
  buildGenerationErrorReport,
  CURRENT_RUNTIME_SESSION_ID,
  createReferenceImagePlaceholders,
  getRuntimeDiagnostics,
  type GenerationDebugContext,
} from '@/features/canvas/application/generationErrorReport';
import {
  sanitizeStoryboardPromptText,
  sanitizeStoryboardText,
} from '@/features/canvas/application/storyboardText';
import { findReferenceTokens, type ReferenceTokenMatch } from '@/features/canvas/application/referenceTokenEditing';
import {
  buildImageModelAspectRatioOptions,
  listConfiguredImageModels,
  pricedResolutions,
  resolveConfiguredImageModel,
  resolveImageModelAspectRatio,
  resolveImageModelResolution,
  UNCONFIGURED_IMAGE_MODEL,
} from '@/features/canvas/models';
import { StoryboardGridStepper } from '@/features/canvas/ui/StoryboardGridStepper';
import { ModelParamsControls } from '@/features/canvas/ui/ModelParamsControls';
import { buildGenerationRecord } from '@/features/canvas/application/generationRecordSnapshot';
import { extractManagedError } from '@/commands/managed';
import { getManagedErrorMessage } from '@/features/managed/managedErrorMessage';
import { resolveTextModelSelection } from '@/features/canvas/application/textModelSelection';
import { createNodeInputGraphSelector } from '@/features/canvas/application/canvasNodeSelectors';
import { CanvasNodeImage } from '@/features/canvas/ui/CanvasNodeImage';
import { UiButton, UiTooltip } from '@/components/ui';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import {
  NODE_CONTROL_CHIP_CLASS,
  NODE_CONTROL_FOOTER_CLASS,
  NODE_CONTROL_ICON_CLASS,
  NODE_CONTROL_MODEL_CHIP_CLASS,
  NODE_CONTROL_PARAMS_CHIP_CLASS,
  NODE_CONTROL_PRIMARY_BUTTON_CLASS,
} from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { useReferencePicker } from '@/features/canvas/hooks/useReferencePicker';

type StoryboardGenNodeProps = {
  id: string;
  data: StoryboardGenNodeData;
  selected?: boolean;
  width?: number;
  height?: number;
};

interface AspectRatioChoice {
  value: string;
  label: string;
}

const STORYBOARD_NODE_HORIZONTAL_PADDING_PX = 24;
const STORYBOARD_GRID_GAP_PX = 2;
const STORYBOARD_GRID_BASE_CELL_HEIGHT_PX = 78;
const STORYBOARD_GRID_MAX_WIDTH_PX = 320;
const STORYBOARD_CONTROL_ROW_WIDTH_PX = 274;
const STORYBOARD_PARAMS_ROW_WIDTH_PX = 350; // Must fit ModelParamsControls min-width (300px) + some margin
const STORYBOARD_GEN_NODE_MIN_WIDTH_PX = 380; // Must fit ModelParamsControls minimum width
const STORYBOARD_GEN_NODE_MIN_HEIGHT_PX = 380; // Increased to fit all components including 3-row global prompt
const STORYBOARD_GLOBAL_PROMPT_HEIGHT_PX = 54; // 3 rows * ~13px line height + padding
const STORYBOARD_GLOBAL_PROMPT_MARGIN_PX = 8; // mb-2 = 0.5rem = 8px
const GRID_SUMMARY_CLASS = 'flex h-5 items-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-1.5 font-mono text-[9px] text-text-muted';
const FRAME_GRID_GAP_PX = 2;
const CONTROL_ROW_HEIGHT_PX = 20;
const CONTROL_ROW_MARGIN_BOTTOM_PX = 10;
const FRAME_GRID_MARGIN_BOTTOM_PX = 8;
const PARAM_ROW_HEIGHT_PX = 20;
const NODE_VERTICAL_PADDING_PX = 24;
// The p-3 storyboard card leaves 9px more below its centered 24px buttons
// than the p-2 generation cards. Pull the shared footer into that padding so
// every model row keeps the same measured 8px button-to-border inset.
const STORYBOARD_FOOTER_BOTTOM_OFFSET_PX = 9;
const FRAME_CELL_MIN_WIDTH_PX = 24;
const FRAME_CELL_MIN_HEIGHT_PX = 16;
const GRID_LINE_THICKNESS_PERCENT = 0.4;
const RATIO_CONTROL_MODE_BUTTON_CLASS =
  'flex h-5 items-center rounded-full border px-1.5 text-[9px] transition-colors';
const FRIENDLY_ASPECT_RATIO_CANDIDATES = [
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '21:9',
  '9:21',
  '3:2',
  '2:3',
  '5:4',
  '4:5',
];

function resolveReferenceIndexFromDescription(
  description: string,
  maxImageCount: number
): number | null {
  const firstReference = findReferenceTokens(description, maxImageCount)[0];
  if (!firstReference) {
    return null;
  }

  return firstReference.value - 1;
}

interface FrameDescriptionHighlightSpanProps {
  token: ReferenceTokenMatch;
  imageUrl?: string;
}

function FrameDescriptionHighlightSpan({ token, imageUrl }: FrameDescriptionHighlightSpanProps) {
  return (
    <span
      data-highlight-ref="true"
      data-image-url={imageUrl || ''}
      data-index={token.value}
      className="pointer-events-auto relative z-0 cursor-default text-[var(--accent-foreground)] before:absolute before:-inset-x-[4px] before:-inset-y-[1px] before:-z-10 before:rounded-[7px] before:bg-accent/85 before:content-['']"
    >
      {token.token}
    </span>
  );
}

function renderFrameDescriptionWithHighlights(
  description: string,
  maxImageCount: number,
  imageUrls?: string[]
): ReactNode {
  if (!description) {
    return ' ';
  }

  const segments: ReactNode[] = [];
  let lastIndex = 0;
  const referenceTokens = findReferenceTokens(description, maxImageCount);
  for (const token of referenceTokens) {
    const matchStart = token.start;
    const matchText = token.token;

    if (matchStart > lastIndex) {
      segments.push(
        <span key={`plain-${lastIndex}`}>{description.slice(lastIndex, matchStart)}</span>
      );
    }

    const imageUrl = imageUrls && imageUrls[token.value - 1] ? imageUrls[token.value - 1] : undefined;
    segments.push(
      <FrameDescriptionHighlightSpan
        key={`ref-${matchStart}`}
        token={token}
        imageUrl={imageUrl}
      />
    );

    lastIndex = matchStart + matchText.length;
  }

  if (lastIndex < description.length) {
    segments.push(<span key={`plain-${lastIndex}`}>{description.slice(lastIndex)}</span>);
  }

  return segments;
}

function buildFrameDescriptionDrafts(
  frames: StoryboardGenNodeData['frames']
): Record<string, string> {
  const drafts: Record<string, string> = {};
  for (const frame of frames) {
    drafts[frame.id] = frame.description;
  }
  return drafts;
}

function areFrameDescriptionDraftsEqual(
  left: Record<string, string>,
  right: Record<string, string>
): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  for (const [key, value] of leftEntries) {
    if (right[key] !== value) {
      return false;
    }
  }

  return true;
}

function ratioValueToAspectRatioString(ratioValue: number): string {
  if (!Number.isFinite(ratioValue) || ratioValue <= 0) {
    return DEFAULT_ASPECT_RATIO;
  }

  const scaledWidth = Math.max(1, Math.round(ratioValue * 1000));
  const scaledHeight = 1000;
  const gcd = (left: number, right: number): number => {
    let a = Math.abs(left);
    let b = Math.abs(right);
    while (b !== 0) {
      const temp = b;
      b = a % b;
      a = temp;
    }
    return a || 1;
  };

  const divisor = gcd(scaledWidth, scaledHeight);
  return `${Math.round(scaledWidth / divisor)}:${Math.round(scaledHeight / divisor)}`;
}

function pickClosestAspectRatioFromCandidates(
  targetRatio: number,
  candidates: readonly string[]
): string {
  let closest = candidates[0] ?? DEFAULT_ASPECT_RATIO;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = Math.abs(Math.log(parseAspectRatio(candidate) / targetRatio));
    if (distance < closestDistance) {
      closest = candidate;
      closestDistance = distance;
    }
  }
  return closest;
}

function formatFriendlyAspectRatio(ratioValue: number): string {
  if (!Number.isFinite(ratioValue) || ratioValue <= 0) {
    return DEFAULT_ASPECT_RATIO;
  }

  const snapped = pickClosestAspectRatioFromCandidates(
    ratioValue,
    FRIENDLY_ASPECT_RATIO_CANDIDATES
  );
  const snappedValue = parseAspectRatio(snapped);
  const snapDistance = Math.abs(Math.log(snappedValue / ratioValue));
  if (snapDistance <= Math.log(1.04)) {
    return snapped;
  }

  if (ratioValue >= 1) {
    return `${ratioValue.toFixed(2)}:1`;
  }

  return `1:${(1 / ratioValue).toFixed(2)}`;
}

function resolveStoryboardAspectRatios(
  mode: StoryboardRatioControlMode,
  controlRatioValue: number,
  rows: number,
  cols: number
): {
  cellRatioValue: number;
  overallRatioValue: number;
  cellAspectRatio: string;
  overallAspectRatio: string;
  cellAspectRatioLabel: string;
  overallAspectRatioLabel: string;
} {
  const safeRows = Math.max(1, rows);
  const safeCols = Math.max(1, cols);
  const safeControl = Number.isFinite(controlRatioValue) && controlRatioValue > 0
    ? controlRatioValue
    : 1;

  const cellRatioValue = mode === 'cell'
    ? safeControl
    : safeControl * (safeRows / safeCols);
  const overallRatioValue = mode === 'overall'
    ? safeControl
    : safeControl * (safeCols / safeRows);

  return {
    cellRatioValue,
    overallRatioValue,
    cellAspectRatio: ratioValueToAspectRatioString(cellRatioValue),
    overallAspectRatio: ratioValueToAspectRatioString(overallRatioValue),
    cellAspectRatioLabel: formatFriendlyAspectRatio(cellRatioValue),
    overallAspectRatioLabel: formatFriendlyAspectRatio(overallRatioValue),
  };
}

function generateFrameId(): string {
  return `frame-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

function toCssAspectRatio(aspectRatio: string): string {
  const [width = '1', height = '1'] = aspectRatio.split(':');
  return `${width} / ${height}`;
}

/**
 * 将 ImageSize 解析为像素宽度
 */
function resolveSizeToPixels(size: string): number {
  const sizeMap: Record<string, number> = {
    '0.5K': 512,
    '1K': 1024,
    '2K': 2048,
    '4K': 4096,
  };
  return sizeMap[size] ?? 1024;
}

/**
 * 生成网格图片的 dataURL
 * 根据用户设置的分辨率、行列数和比例生成白底黑线的网格图
 * 用于帮助 API 更好地生成分镜
 */
function generateGridImageDataUrl(
  aspectRatio: string,
  rows: number,
  cols: number,
  resolution: string,
  lineThicknessPercent: number = GRID_LINE_THICKNESS_PERCENT
): string {
  const [ratioW = '16', ratioH = '9'] = aspectRatio.split(':');
  const ratioWNum = parseFloat(ratioW);
  const ratioHNum = parseFloat(ratioH);

  // 根据分辨率计算画布的总像素尺寸
  const totalPixels = resolveSizeToPixels(resolution);

  // 根据比例计算画布的实际宽高
  // 宽度 = 总像素，高度根据比例计算
  const canvasWidth = totalPixels;
  const canvasHeight = Math.round(totalPixels * (ratioHNum / ratioWNum));
  const thickness = Math.max(
    1,
    Math.round((Math.min(canvasWidth, canvasHeight) * lineThicknessPercent) / 100)
  );

  // 计算单个格子的像素尺寸
  const cellWidth = canvasWidth / cols;
  const cellHeight = canvasHeight / rows;

  // 创建 canvas 并绘制
  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    throw new Error('Failed to create canvas context');
  }

  // 白色背景
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // 黑色线条
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = thickness;

  // 绘制内部垂直线 (不包含最左边和最右边)
  for (let i = 1; i < cols; i++) {
    const x = i * cellWidth;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvasHeight);
    ctx.stroke();
  }

  // 绘制内部水平线 (不包含最上边和最下边)
  for (let i = 1; i < rows; i++) {
    const y = i * cellHeight;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(canvasWidth, y);
    ctx.stroke();
  }

  return canvas.toDataURL('image/png');
}

export const StoryboardGenNode = memo(({ id, data, selected, width, height }: StoryboardGenNodeProps) => {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const setSelectedNode = useCanvasStore((state) => state.setSelectedNode);
  const inputGraphSelector = useMemo(() => createNodeInputGraphSelector(id), [id]);
  const { workflowNodes, edges } = useCanvasStore(inputGraphSelector);
  const updateNodeData = useCanvasStore((state) => state.updateNodeData);
  const updateNodeDataWithoutHistory = useCanvasStore(
    (state) => state.updateNodeDataWithoutHistory
  );
  const addNode = useCanvasStore((state) => state.addNode);
  const addEdge = useCanvasStore((state) => state.addEdge);
  const findNodePosition = useCanvasStore((state) => state.findNodePosition);
  const lastImageModelSelection = useSettingsStore((state) => state.lastImageModelSelection);
  const setLastImageModelSelection = useSettingsStore((state) => state.setLastImageModelSelection);
  const updateLastImageGenerationOptions = useSettingsStore(
    (state) => state.updateLastImageGenerationOptions
  );
  const storyboardGenKeepStyleConsistent = useSettingsStore(
    (state) => state.storyboardGenKeepStyleConsistent
  );
  const storyboardGenDisableTextInImage = useSettingsStore(
    (state) => state.storyboardGenDisableTextInImage
  );
  const storyboardGenAutoInferEmptyFrame = useSettingsStore(
    (state) => state.storyboardGenAutoInferEmptyFrame
  );
  const ignoreAtTagWhenCopyingAndGenerating = useSettingsStore(
    (state) => state.ignoreAtTagWhenCopyingAndGenerating
  );
  const enableStoryboardGenGridPreviewShortcut = useSettingsStore(
    (state) => state.enableStoryboardGenGridPreviewShortcut
  );
  const showStoryboardGenAdvancedRatioControls = useSettingsStore(
    (state) => state.showStoryboardGenAdvancedRatioControls
  );
  const imagePolishConfig = useSettingsStore((state) => state.imagePolishConfig);
  const live = useManagedCatalogStore(state => state.mode === 'live');
  const remaining = useLiveOutputs(id, live);
  const managedModels = useManagedCatalogStore((state) => state.models);

  const [error, setError] = useState<string | null>(null);
  const [polishError, setPolishError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [referenceHover, setReferenceHover] = useState<{
    index: number;
    imageUrl: string;
    anchorRect: DOMRect;
  } | null>(null);
  const globalPromptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const frameTextareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const frameHighlightRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const highlightMouseLeaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [polishingFrameIndex, setPolishingFrameIndex] = useState<number | null>(null);
  const nodeData = data as StoryboardGenNodeData;
  const selectedPolishModel = useMemo(
    () => resolveTextModelSelection(managedModels, imagePolishConfig.publicModelId),
    [imagePolishConfig.publicModelId, managedModels]
  );
  const [frameDescriptionDrafts, setFrameDescriptionDrafts] = useState<Record<string, string>>(() =>
    buildFrameDescriptionDrafts(nodeData.frames)
  );
  const frameDescriptionDraftsRef = useRef(frameDescriptionDrafts);
  const [globalPromptDraft, setGlobalPromptDraft] = useState<string>(() => nodeData.globalPrompt ?? '');
  const globalPromptDraftRef = useRef(globalPromptDraft);
  const storyInputs = useMemo(
    () => live ? resolveTextGenerationInputs(id, workflowNodes, edges) : null,
    [live, id, workflowNodes, edges]
  );
  const incomingImages = useMemo(
    () => storyInputs?.referenceImages ?? graphImageResolver.collectInputImages(id, workflowNodes, edges),
    [storyInputs, id, workflowNodes, edges]
  );
  const incomingImageItems = useMemo(
    () =>
      incomingImages.map((imageUrl, index) => ({
        imageUrl,
        displayUrl: resolveImageDisplayUrl(imageUrl),
        index: index + 1,
        label: `图${index + 1}`,
      })),
    [incomingImages]
  );
  const incomingImageViewerList = useMemo(
    () => incomingImageItems.map((item) => resolveImageDisplayUrl(item.imageUrl)),
    [incomingImageItems]
  );

  const imageModels = useMemo(
    () =>
      listConfiguredImageModels({
        lastImageModelSelection,
        managedModels,
      }),
    [lastImageModelSelection, managedModels]
  );

  const configuredModel = useMemo(
    () =>
      resolveConfiguredImageModel(
        { lastImageModelSelection, managedModels },
        nodeData.model
      ),
    [lastImageModelSelection, managedModels, nodeData.model]
  );
  const hasConfiguredModel = configuredModel !== null;
  const selectedModel = configuredModel ?? (live
    ? { ...UNCONFIGURED_IMAGE_MODEL, displayName: '模型不可用' }
    : UNCONFIGURED_IMAGE_MODEL);
  const effectiveExtraParams = useMemo(
    () => ({ ...(nodeData.extraParams ?? {}) }),
    [nodeData.extraParams]
  );
  const resolutionOptions = pricedResolutions(selectedModel, incomingImages.length + 1);

  const selectedResolution = useMemo((): AspectRatioChoice => {
    return resolveImageModelResolution(selectedModel, nodeData.size);
  }, [nodeData.size, selectedModel]);

  // The generated grid guide is always submitted as the last reference.
  const sale = isDesktop() ? null : imageSale(
    selectedModel.imagePrices, selectedResolution.value, incomingImages.length + 1, 1
  );
  const label = generationLabel(t, t('canvas.generate'), sale);

  const autoAspectRatioLabel = t('modelParams.autoAspectRatio');

  const aspectRatioOptions = useMemo<AspectRatioChoice[]>(
    () => buildImageModelAspectRatioOptions(selectedModel, autoAspectRatioLabel),
    [autoAspectRatioLabel, selectedModel]
  );

  const selectedAspectRatio = useMemo((): AspectRatioChoice => {
    return resolveImageModelAspectRatio(
      selectedModel,
      nodeData.requestAspectRatio,
      autoAspectRatioLabel
    );
  }, [autoAspectRatioLabel, nodeData.requestAspectRatio, selectedModel]);

  const referenceConstraintError = useMemo(() => {
    if (live) {
      if (!configuredModel) return '模型不可用，请重新选择';
      if (storyInputs?.blockingImageNodeIds.length) return '参考图还没准备好，请检查图片';
      if (selectedAspectRatio.value !== 'auto' && !selectedModel.aspectRatios.some(item => item.value === selectedAspectRatio.value)) {
        return '所选比例不可用，请重新选择';
      }
    }
    if (!hasConfiguredModel) {
      return null;
    }
    if (selectedModel.supportsEdit === false) {
      return t('node.storyboardGen.editUnsupported');
    }
    const totalReferenceCount = incomingImages.length + 1;
    if (
      typeof selectedModel.maxReferenceImages === 'number'
      && totalReferenceCount > selectedModel.maxReferenceImages
    ) {
      return t('node.storyboardGen.maxReferenceImagesExceeded', {
        max: selectedModel.maxReferenceImages,
        count: totalReferenceCount,
      });
    }
    if (live && !resolutionOptions.some(item => item.value === selectedResolution.value)) {
      return '所选清晰度不可用，请重新选择';
    }
    return null;
  }, [
    live, configuredModel, storyInputs?.blockingImageNodeIds.length,
    selectedAspectRatio.value, selectedModel.aspectRatios, selectedResolution.value, resolutionOptions,
    hasConfiguredModel,
    incomingImages.length,
    selectedModel.maxReferenceImages,
    selectedModel.supportsEdit,
    t,
  ]);

  const ratioControlMode: StoryboardRatioControlMode = showStoryboardGenAdvancedRatioControls
    ? (nodeData.ratioControlMode === 'overall' ? 'overall' : 'cell')
    : 'cell';
  const controlAspectRatioValue = useMemo(() => {
    if (selectedAspectRatio.value === AUTO_REQUEST_ASPECT_RATIO) {
      return nodeData.aspectRatio || DEFAULT_ASPECT_RATIO;
    }
    return selectedAspectRatio.value || DEFAULT_ASPECT_RATIO;
  }, [nodeData.aspectRatio, selectedAspectRatio.value]);
  const resolvedAspectRatios = useMemo(
    () => resolveStoryboardAspectRatios(
      ratioControlMode,
      parseAspectRatio(controlAspectRatioValue),
      nodeData.gridRows,
      nodeData.gridCols
    ),
    [controlAspectRatioValue, nodeData.gridCols, nodeData.gridRows, ratioControlMode]
  );
  const frameAspectRatioValue = resolvedAspectRatios.cellAspectRatio;

  const baseFrameLayout = useMemo(() => {
    const aspectRatio = Math.max(0.1, parseAspectRatio(frameAspectRatioValue));
    let cellWidth = STORYBOARD_GRID_BASE_CELL_HEIGHT_PX * aspectRatio;
    let gridWidth = nodeData.gridCols * cellWidth + Math.max(0, nodeData.gridCols - 1) * STORYBOARD_GRID_GAP_PX;

    if (gridWidth > STORYBOARD_GRID_MAX_WIDTH_PX) {
      const scale = STORYBOARD_GRID_MAX_WIDTH_PX / gridWidth;
      cellWidth *= scale;
      gridWidth =
        nodeData.gridCols * cellWidth + Math.max(0, nodeData.gridCols - 1) * STORYBOARD_GRID_GAP_PX;
    }

    const roundedCellWidth = Math.max(FRAME_CELL_MIN_WIDTH_PX, Math.round(cellWidth));
    const roundedCellHeight = Math.max(FRAME_CELL_MIN_HEIGHT_PX, Math.round(roundedCellWidth / aspectRatio));
    const roundedGridWidth =
      nodeData.gridCols * roundedCellWidth + Math.max(0, nodeData.gridCols - 1) * STORYBOARD_GRID_GAP_PX;
    const roundedGridHeight =
      nodeData.gridRows * roundedCellHeight + Math.max(0, nodeData.gridRows - 1) * FRAME_GRID_GAP_PX;
    const nodeInnerWidth = Math.max(
      STORYBOARD_CONTROL_ROW_WIDTH_PX,
      STORYBOARD_PARAMS_ROW_WIDTH_PX,
      roundedGridWidth
    );
    const nodeWidth = Math.max(
      STORYBOARD_GEN_NODE_MIN_WIDTH_PX,
      Math.round(nodeInnerWidth + STORYBOARD_NODE_HORIZONTAL_PADDING_PX)
    );
    const nodeHeight = Math.max(
      STORYBOARD_GEN_NODE_MIN_HEIGHT_PX,
      Math.round(
        NODE_VERTICAL_PADDING_PX +
        CONTROL_ROW_HEIGHT_PX +
        CONTROL_ROW_MARGIN_BOTTOM_PX +
        STORYBOARD_GLOBAL_PROMPT_HEIGHT_PX +
        STORYBOARD_GLOBAL_PROMPT_MARGIN_PX +
        FRAME_GRID_MARGIN_BOTTOM_PX +
        roundedGridHeight +
        PARAM_ROW_HEIGHT_PX
      )
    );

    return {
      nodeWidth,
      nodeHeight,
    };
  }, [frameAspectRatioValue, nodeData.gridCols, nodeData.gridRows]);

  const totalFrames = useMemo(
    () => (nodeData.gridRows ?? 1) * (nodeData.gridCols ?? 1),
    [nodeData.gridRows, nodeData.gridCols]
  );
  const resolvedNodeWidth = Math.max(
    baseFrameLayout.nodeWidth,
    Math.round(width ?? baseFrameLayout.nodeWidth)
  );
  const resolvedNodeHeight = Math.max(
    baseFrameLayout.nodeHeight,
    Math.round(height ?? baseFrameLayout.nodeHeight)
  );
  const frameLayout = useMemo(() => {
    const cols = Math.max(1, nodeData.gridCols);
    const rows = Math.max(1, nodeData.gridRows);
    const aspectRatio = Math.max(0.1, parseAspectRatio(frameAspectRatioValue));
    const innerWidth = Math.max(120, resolvedNodeWidth - STORYBOARD_NODE_HORIZONTAL_PADDING_PX);
    const availableGridHeight = Math.max(
      72,
      resolvedNodeHeight
      - NODE_VERTICAL_PADDING_PX
      - CONTROL_ROW_HEIGHT_PX
      - CONTROL_ROW_MARGIN_BOTTOM_PX
      - STORYBOARD_GLOBAL_PROMPT_HEIGHT_PX
      - STORYBOARD_GLOBAL_PROMPT_MARGIN_PX
      - FRAME_GRID_MARGIN_BOTTOM_PX
      - PARAM_ROW_HEIGHT_PX
    );
    const widthLimitedCellWidth =
      (innerWidth - Math.max(0, cols - 1) * STORYBOARD_GRID_GAP_PX) / cols;
    const heightLimitedCellHeight =
      (availableGridHeight - Math.max(0, rows - 1) * FRAME_GRID_GAP_PX) / rows;
    const heightLimitedCellWidth = heightLimitedCellHeight * aspectRatio;
    const resolvedCellWidth = Math.floor(Math.min(widthLimitedCellWidth, heightLimitedCellWidth));
    const cellWidth = Math.max(FRAME_CELL_MIN_WIDTH_PX, resolvedCellWidth);
    const gridWidth = cols * cellWidth + Math.max(0, cols - 1) * STORYBOARD_GRID_GAP_PX;
    const paramsRowWidth = Math.max(
      STORYBOARD_PARAMS_ROW_WIDTH_PX,
      Math.floor(innerWidth)
    );

    return {
      cellWidth,
      gridWidth,
      paramsRowWidth,
      cellAspectRatio: toCssAspectRatio(frameAspectRatioValue),
    };
  }, [frameAspectRatioValue, nodeData.gridCols, nodeData.gridRows, resolvedNodeHeight, resolvedNodeWidth]);

  useEffect(() => {
    frameDescriptionDraftsRef.current = frameDescriptionDrafts;
  }, [frameDescriptionDrafts]);

  useEffect(() => {
    globalPromptDraftRef.current = globalPromptDraft;
  }, [globalPromptDraft]);

  useEffect(() => {
    const nextDrafts = buildFrameDescriptionDrafts(nodeData.frames);
    setFrameDescriptionDrafts((previous) =>
      areFrameDescriptionDraftsEqual(previous, nextDrafts) ? previous : nextDrafts
    );
  }, [nodeData.frames]);

  useEffect(() => {
    if (nodeData.globalPrompt !== undefined && nodeData.globalPrompt !== globalPromptDraft) {
      setGlobalPromptDraft(nodeData.globalPrompt);
    }
  }, [nodeData.globalPrompt]);

  useEffect(() => {
    updateNodeInternals(id);
  }, [id, resolvedNodeHeight, resolvedNodeWidth, updateNodeInternals]);

  // Sync model, size, aspect ratio with node data
  useEffect(() => {
    if (!hasConfiguredModel) {
      return;
    }
    // Normalizing to the configured model is not a user edit. Recording it as
    // history made undo restore the stale value, which this effect rewrote and
    // cleared redo, so the user could never undo past it.
    const patch: Partial<typeof nodeData> = {};
    if (nodeData.model !== selectedModel.id) {
      patch.model = selectedModel.id;
    }

    if (nodeData.size !== selectedResolution.value) {
      patch.size = selectedResolution.value as ImageSize;
    }

    if (nodeData.requestAspectRatio !== selectedAspectRatio.value) {
      patch.requestAspectRatio = selectedAspectRatio.value;
    }

    if (live && !selectedModel.supportsTransparentBackground && nodeData.transparentBackground) {
      patch.transparentBackground = false;
    }
    if (Object.keys(patch).length > 0) {
      updateNodeDataWithoutHistory(id, patch);
    }
  }, [
    id,
    hasConfiguredModel,
    nodeData,
    live, selectedModel.supportsTransparentBackground, nodeData.transparentBackground,
    selectedModel.id,
    selectedResolution.value,
    selectedAspectRatio.value,
    updateNodeDataWithoutHistory,
  ]);

  // Handle @图x hover preview by checking if mouse is over a highlight span
  // We query all spans in this node and check coordinates directly since textarea overlays the highlight div
  useEffect(() => {
    const checkHighlightUnderMouse = (event: MouseEvent) => {
      // Find all highlight spans in this node
      const highlightSpans = rootRef.current?.querySelectorAll('[data-highlight-ref]');
      if (!highlightSpans || highlightSpans.length === 0) return;

      for (const span of highlightSpans) {
        const spanRect = span.getBoundingClientRect();
        const isOverSpan =
          event.clientX >= spanRect.left &&
          event.clientX <= spanRect.right &&
          event.clientY >= spanRect.top &&
          event.clientY <= spanRect.bottom;

        if (isOverSpan) {
          const imageUrl = (span as HTMLElement).dataset.imageUrl;
          const index = (span as HTMLElement).dataset.index;
          if (imageUrl && index) {
            if (highlightMouseLeaveTimeoutRef.current) {
              clearTimeout(highlightMouseLeaveTimeoutRef.current);
              highlightMouseLeaveTimeoutRef.current = null;
            }
            setReferenceHover({
              index: parseInt(index, 10),
              imageUrl,
              anchorRect: spanRect,
            });
            return;
          }
        }
      }

      // Not over any highlight span - set timeout to clear
      if (!highlightMouseLeaveTimeoutRef.current) {
        highlightMouseLeaveTimeoutRef.current = setTimeout(() => {
          setReferenceHover(null);
          highlightMouseLeaveTimeoutRef.current = null;
        }, 100);
      }
    };

    document.addEventListener('mousemove', checkHighlightUnderMouse, true);
    return () => {
      document.removeEventListener('mousemove', checkHighlightUnderMouse, true);
      if (highlightMouseLeaveTimeoutRef.current) {
        clearTimeout(highlightMouseLeaveTimeoutRef.current);
      }
    };
  }, []);

  // Auto-generate frames when grid changes
  useEffect(() => {
    const currentFrames = nodeData.frames;
    const targetCount = totalFrames;

    if (currentFrames.length === targetCount) {
      return;
    }

    const newFrames: StoryboardGenNodeData['frames'] = [];
    for (let i = 0; i < targetCount; i++) {
      if (i < currentFrames.length) {
        newFrames.push(currentFrames[i]);
      } else {
        newFrames.push({
          id: generateFrameId(),
          description: '',
          referenceIndex: null,
        });
      }
    }

    // Derived from the grid edit, which already recorded the undo step.
    updateNodeDataWithoutHistory(id, { frames: newFrames });
  }, [id, nodeData.frames, totalFrames, updateNodeDataWithoutHistory]);

  // Build prompt from frames
  const buildPrompt = useCallback((): string => {
    if (!nodeData) {
      return '';
    }

    const { gridRows, gridCols, frames } = nodeData;
    const parts: string[] = [];

    const promptDirectives: string[] = [
      `生成一张${gridRows}×${gridCols}的${gridRows * gridCols}宫格分镜图`,
    ];
    if (storyboardGenKeepStyleConsistent) {
      promptDirectives.push('图片风格与参考图保持一致');
    }
    if (storyboardGenDisableTextInImage) {
      promptDirectives.push('禁止添加描述文本');
    }
    parts.push(`${promptDirectives.join('，')}。`);

    // 添加全局提示词（用户自定义的整体描述，如画风、情节等）
    const globalPrompt = sanitizeStoryboardPromptText(globalPromptDraftRef.current ?? '');
    if (globalPrompt) {
      parts.push(`${globalPrompt}`);
    }

    frames.forEach((frame, index) => {
      const frameDescription = frameDescriptionDraftsRef.current[frame.id] ?? frame.description;
      const sanitizedDescription = sanitizeStoryboardPromptText(frameDescription);
      if (!sanitizedDescription) {
        if (storyboardGenAutoInferEmptyFrame) {
          parts.push(`分镜${index + 1}：依据之前的内容进行推测`);
        }
        return;
      }

      parts.push(`分镜${index + 1}：${sanitizedDescription}`);
    });

    return parts.join('\n');
  }, [
    nodeData,
    storyboardGenAutoInferEmptyFrame,
    storyboardGenDisableTextInImage,
    storyboardGenKeepStyleConsistent,
  ]);

  const resolveEffectiveRequestAspectRatio = useCallback(async (): Promise<string> => {
    const safeRows = Math.max(1, nodeData.gridRows);
    const safeCols = Math.max(1, nodeData.gridCols);
    if (selectedAspectRatio.value !== AUTO_REQUEST_ASPECT_RATIO) {
      return selectedAspectRatio.value;
    }

    let autoControlRatioValue = 1;
    if (incomingImages.length > 0) {
      try {
        const sourceAspectRatio = await detectAspectRatio(incomingImages[0]);
        autoControlRatioValue = Math.max(0.1, parseAspectRatio(sourceAspectRatio));
      } catch {
        autoControlRatioValue = 1;
      }
    }

    const autoResolvedRatios = resolveStoryboardAspectRatios(
      ratioControlMode,
      autoControlRatioValue,
      safeRows,
      safeCols
    );
    const modelAspectRatios = selectedModel.aspectRatios.map((item) => item.value);
    return pickClosestAspectRatioFromCandidates(
      autoResolvedRatios.overallRatioValue,
      modelAspectRatios.length > 0 ? modelAspectRatios : [selectedModel.defaultAspectRatio || DEFAULT_ASPECT_RATIO]
    );
  }, [
    incomingImages,
    nodeData.gridCols,
    nodeData.gridRows,
    ratioControlMode,
    selectedAspectRatio.value,
    selectedModel.aspectRatios,
    selectedModel.defaultAspectRatio,
  ]);

  useEffect(() => {
    setPolishError(null);
  }, [frameDescriptionDrafts]);

  const handlePolishFrame = useCallback(async (frameIndex: number) => {
    if (!selectedPolishModel) {
      void showErrorDialog(t('node.textModel.required'), t('settings.polishPrompt'));
      return;
    }
    const frame = nodeData.frames[frameIndex];
    if (!frame) return;
    const frameDescription = frameDescriptionDraftsRef.current[frame.id] ?? frame.description;

    if (!frameDescription.trim()) {
      setPolishError(t('node.storyboardGen.polishInputRequired'));
      return;
    }
    setPolishError(null);
    setPolishingFrameIndex(frameIndex);
    try {
      const result = await polishText({
        text: frameDescription,
        customPrompt: imagePolishConfig.prompt,
        promptType: 'image',
        reasoningEffort: imagePolishConfig.reasoningEffort ?? undefined,
      }, selectedPolishModel.publicModelId);
      const newFrames = nodeData.frames.map((f, i) =>
        i === frameIndex ? { ...f, description: result.polished } : f
      );
      setFrameDescriptionDrafts((prev) => ({
        ...prev,
        [frame.id]: result.polished,
      }));
      updateNodeData(id, { frames: newFrames });
    } catch (err) {
      const managed = extractManagedError(err);
      const message = managed
        ? getManagedErrorMessage(t, managed)
        : (err instanceof Error ? err.message : t('node.imageEdit.polishFailed'));
      void showErrorDialog(message, t('node.imageEdit.polishFailed'));
    } finally {
      setPolishingFrameIndex(null);
    }
  }, [imagePolishConfig, nodeData.frames, selectedPolishModel, t, updateNodeData, id]);

  const handleGenerate = useCallback(async (previewGridOnly = false) => {
    if (!nodeData) {
      return;
    }

    const safeRows = Math.max(1, nodeData.gridRows);
    const safeCols = Math.max(1, nodeData.gridCols);
    const { currentProjectId, canvasVersion } = useProjectStore.getState();
    const resolvedRequestAspectRatio = await resolveEffectiveRequestAspectRatio();

    if (previewGridOnly) {
      const gridImageDataUrl = generateGridImageDataUrl(
        resolvedRequestAspectRatio,
        safeRows,
        safeCols,
        selectedResolution.value
      );
      const newNodePosition = findNodePosition(
        id,
        EXPORT_RESULT_NODE_DEFAULT_WIDTH,
        EXPORT_RESULT_NODE_LAYOUT_HEIGHT
      );
      const previewNodeId = addNode(
        CANVAS_NODE_TYPES.exportImage,
        newNodePosition,
        {
          displayName: t('node.storyboardGen.gridPreviewTitle'),
          resultKind: 'storyboardGenOutput',
          imageUrl: gridImageDataUrl,
          previewImageUrl: gridImageDataUrl,
          aspectRatio: resolvedRequestAspectRatio,
          isGenerating: false,
          generationStartedAt: null,
          requestAspectRatio: resolvedRequestAspectRatio,
        }
      );
      addEdge(id, previewNodeId);
      setSelectedNode(null);
      setError(null);
      return;
    }

    if (!hasConfiguredModel) {
      const errorMessage = t('node.storyboardGen.modelRequired');
      setError(errorMessage);
      void showErrorDialog(errorMessage, t('common.error'));
      return;
    }

    if (referenceConstraintError) {
      return;
    }

    const prompt = buildPrompt();
    if (!prompt) {
      const errorMessage = '请填写至少一个分镜内容描述';
      setError(errorMessage);
      void showErrorDialog(errorMessage, '错误');
      return;
    }

    const generationDurationMs = selectedModel.expectedDurationMs ?? 60000;
    const generationStartedAt = Date.now();
    const runtimeDiagnostics = await getRuntimeDiagnostics();

    if (live && (!currentCanvas(currentProjectId!, canvasVersion) || !liveOutputs(id, useCanvasStore.getState()))) return;
    // Create new image node with generating state immediately
    // Use auto-positioning to avoid collisions with existing nodes
    const newNodePosition = findNodePosition(
      id,
      EXPORT_RESULT_NODE_DEFAULT_WIDTH,
      EXPORT_RESULT_NODE_LAYOUT_HEIGHT
    );
    const generationRecord = buildGenerationRecord({
      prompt,
      displayPrompt: prompt,
      modelId: selectedModel.id,
      modelName: selectedModel.displayName,
      providerName: '',
      size: selectedResolution.value as ImageSize,
      requestAspectRatio: nodeData.requestAspectRatio ?? AUTO_REQUEST_ASPECT_RATIO,
      resolvedAspectRatio: resolvedRequestAspectRatio,
      outputCount: 1,
      extraParams: effectiveExtraParams,
      referenceImageCount: incomingImages.length + 1,
      createdAt: generationStartedAt,
    });
    const resultData = {
        isGenerating: true,
        generationStartedAt,
        generationDurationMs,
        displayName: EXPORT_RESULT_DISPLAY_NAME.storyboardGenOutput,
        resultKind: 'storyboardGenOutput',
        prompt: '',
        model: selectedModel.id,
        size: selectedResolution.value as ImageSize,
        requestAspectRatio: resolvedRequestAspectRatio,
        generationRecord,
      } as const;
    const newNodeId = remaining?.[0] ?? addNode(CANVAS_NODE_TYPES.exportImage, newNodePosition, resultData);
    if (remaining?.length) {
      updateNodeDataWithoutHistory(newNodeId, { ...resultData, generationError: null, generationErrorRetryable: null });
    } else {
      addEdge(id, newNodeId);
    }

    setSelectedNode(null);
    setError(null);

    try {
      // 生成网格图片作为最后一张参考图片
      const gridImageDataUrl = generateGridImageDataUrl(
        resolvedRequestAspectRatio,
        safeRows,
        safeCols,
        selectedResolution.value
      );

      // 将网格图片作为最后一张参考图片
      const allReferenceImages = [...incomingImages, gridImageDataUrl];

      const metadataFrameNotes = nodeData.frames
        .slice(0, safeRows * safeCols)
        .map((frame) => {
          const description = frameDescriptionDraftsRef.current[frame.id] ?? frame.description;
          return sanitizeStoryboardText(description, ignoreAtTagWhenCopyingAndGenerating);
        });

      const projectState = useProjectStore.getState();
      const projectId = projectState.getCurrentProject()?.id ?? projectState.currentProjectId ?? '';
      const metadata = { gridRows: safeRows, gridCols: safeCols, frameNotes: metadataFrameNotes };
      if (live) {
        updateNodeDataWithoutHistory(newNodeId, {
          generationSourceType: 'storyboardGen', generationStoryboardMetadata: metadata,
        });
      }
      const liveInputs = live ? await saveLiveRequests(projectId, canvasVersion, id, [newNodeId],
        selectedModel.imagePrices!.edit[selectedResolution.value]) : undefined;
      const jobId = await canvasAiGateway.submitGenerateImageJob({
        live: liveInputs,
        publicModelId: selectedModel.id,
        prompt,
        resolution: selectedResolution.value,
        aspectRatio: resolvedRequestAspectRatio,
        referenceImages: allReferenceImages,
        ...(live ? { transparentBackground: selectedModel.supportsTransparentBackground && nodeData.transparentBackground === true } : {}),
        outputScope: { type: 'project', project_id: projectId },
        extraParams: Object.keys(effectiveExtraParams).length > 0 ? effectiveExtraParams : undefined,
      });
      const generationDebugContext: GenerationDebugContext = {
        sourceType: 'storyboardGen',
        modelName: selectedModel.displayName,
        requestModel: selectedModel.id,
        requestSize: selectedResolution.value,
        requestAspectRatio: resolvedRequestAspectRatio,
        prompt,
        extraParams: effectiveExtraParams,
        referenceImageCount: allReferenceImages.length,
        referenceImagePlaceholders: createReferenceImagePlaceholders(allReferenceImages.length),
        appVersion: runtimeDiagnostics.appVersion,
        osName: runtimeDiagnostics.osName,
        osVersion: runtimeDiagnostics.osVersion,
        osBuild: runtimeDiagnostics.osBuild,
        userAgent: runtimeDiagnostics.userAgent,
      };
      if (liveInputs && !ownsSubmission(projectId, liveInputs[0])) return;
      updateNodeData(newNodeId, {
        ...(live && { generationSubmitting: false }),
        generationJobId: jobId,
        generationSourceType: 'storyboardGen',
        generationProviderId: null,
        generationProviderName: null,
        generationModelName: selectedModel.displayName,
        generationClientSessionId: CURRENT_RUNTIME_SESSION_ID,
        generationDebugContext,
        generationStoryboardMetadata: metadata,
      });
    } catch (generationError) {
      if (live && !currentCanvas(currentProjectId!, canvasVersion)) return;
      const managedError = extractManagedError(generationError);
      const resolvedError = managedError
        ? { message: getManagedErrorMessage(t, managedError), details: managedError.code }
        : resolveErrorContent(generationError, '生成失败');
      if (live) {
        updateNodeDataWithoutHistory(newNodeId, {
          isGenerating: false, generationStartedAt: null,
          ...liveSubmissionFailure(newNodeId, generationError, resolvedError.message),
        });
        return;
      }
      const generationDebugContext: GenerationDebugContext = {
        sourceType: 'storyboardGen',
        modelName: selectedModel.displayName,
        requestModel: selectedModel.id,
        requestSize: selectedResolution.value,
        requestAspectRatio: resolvedRequestAspectRatio,
        prompt,
        extraParams: effectiveExtraParams,
        referenceImageCount: incomingImages.length + 1,
        referenceImagePlaceholders: createReferenceImagePlaceholders(incomingImages.length + 1),
        appVersion: runtimeDiagnostics.appVersion,
        osName: runtimeDiagnostics.osName,
        osVersion: runtimeDiagnostics.osVersion,
        osBuild: runtimeDiagnostics.osBuild,
        userAgent: runtimeDiagnostics.userAgent,
      };
      const reportText = buildGenerationErrorReport({
        errorMessage: resolvedError.message,
        errorCode: managedError?.code,
        errorDetails: managedError ? undefined : resolvedError.details,
        context: generationDebugContext,
      });
      setError(resolvedError.message);
      void showErrorDialog(resolvedError.message, '错误', resolvedError.details, reportText);
      // Clear generating state and mark as failed
      updateNodeData(newNodeId, {
        isGenerating: false,
        generationStartedAt: null,
        generationJobId: null,
        generationProviderId: null,
        generationProviderName: null,
        generationModelName: null,
        generationClientSessionId: null,
        generationStoryboardMetadata: undefined,
        generationError: resolvedError.message,
        generationErrorCode: managedError?.code ?? null,
        generationErrorRetryable: managedError ? managedError.retryable : null,
        generationErrorDetails: managedError ? managedError.code : (resolvedError.details ?? null),
        generationDebugContext,
      });
    }
  }, [
    remaining, live, updateNodeDataWithoutHistory, selectedModel.imagePrices, selectedModel.supportsTransparentBackground,
    nodeData,
    incomingImages,
    effectiveExtraParams,
    hasConfiguredModel,
    referenceConstraintError,
    selectedModel.displayName,
    selectedModel.expectedDurationMs,
    selectedModel.id,
    setSelectedNode,
    selectedAspectRatio.value,
    selectedResolution.value,
    addNode,
    addEdge,
    buildPrompt,
    findNodePosition,
    updateNodeData,
    resolveEffectiveRequestAspectRatio,
    t,
    ignoreAtTagWhenCopyingAndGenerating,
  ]);

  const handleRowChange = useCallback(
    (delta: number) => {
      if (!nodeData) {
        return;
      }
      const newRows = Math.max(1, Math.min(9, nodeData.gridRows + delta));
      updateNodeData(id, { gridRows: newRows });
      updateLastImageGenerationOptions({ storyboardGridRows: newRows });
    },
    [nodeData, updateLastImageGenerationOptions, updateNodeData]
  );

  const handleColChange = useCallback(
    (delta: number) => {
      if (!nodeData) {
        return;
      }
      const newCols = Math.max(1, Math.min(9, nodeData.gridCols + delta));
      updateNodeData(id, { gridCols: newCols });
      updateLastImageGenerationOptions({ storyboardGridCols: newCols });
    },
    [nodeData, updateLastImageGenerationOptions, updateNodeData]
  );

  const handleFrameDescriptionChange = useCallback(
    (index: number, description: string) => {
      const frame = nodeData.frames[index];
      if (!frame) {
        return;
      }

      setFrameDescriptionDrafts((previous) =>
        previous[frame.id] === description
          ? previous
          : {
            ...previous,
            [frame.id]: description,
          }
      );

      const referenceIndex = resolveReferenceIndexFromDescription(description, incomingImages.length);
      if (frame.description === description && frame.referenceIndex === referenceIndex) {
        return;
      }

      const newFrames = [...nodeData.frames];
      newFrames[index] = { ...frame, description, referenceIndex };
      updateNodeData(id, { frames: newFrames });
    },
    [id, incomingImages.length, nodeData.frames, updateNodeData]
  );

  const syncFrameHighlightScroll = useCallback((frameId: string) => {
    const textarea = frameId === '__globalPrompt__' ? globalPromptTextareaRef.current : frameTextareaRefs.current[frameId];
    const highlight = frameHighlightRefs.current[frameId];
    if (!textarea || !highlight) {
      return;
    }

    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
  }, []);

  const commitGlobalPrompt = (value: string) => {
    setGlobalPromptDraft(value);
    updateNodeData(id, { globalPrompt: value });
  };
  const picker = useReferencePicker({
    rootRef, items: incomingImageItems,
    onSelect: (field: number | 'global', value) => {
      if (field === 'global') commitGlobalPrompt(value);
      else handleFrameDescriptionChange(field, value);
    },
    syncScroll: (field) => syncFrameHighlightScroll(field === 'global' ? '__globalPrompt__' : nodeData.frames[field].id),
  });

  const syncGlobalHighlightScroll = () => syncFrameHighlightScroll('__globalPrompt__');
  const syncAfterLineBreak = (sync: () => void) => requestAnimationFrame(() => requestAnimationFrame(sync));

  if (!nodeData) {
    return null;
  }

  return (
    <div
      ref={rootRef}
      className={`
        generation-composer group relative flex h-full flex-col overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/95 p-3 transition-colors duration-150
        ${resolveNodeSurfaceStateClass(selected)}
      `}
      style={{
        width: `${resolvedNodeWidth}px`,
        height: `${resolvedNodeHeight}px`,
      }}
      onClick={() => setSelectedNode(id)}
    >
      {!isDesktop() && incomingImageItems.length > 0 && (
        <div className="storyboard-references nodrag nowheel">
          {incomingImageItems.map(item => (
            <CanvasNodeImage
              key={item.index}
              src={item.displayUrl}
              alt={item.label}
              viewerSourceUrl={item.displayUrl}
              viewerImageList={incomingImageViewerList}
              showResolutionPreview={false}
              draggable={false}
            />
          ))}
        </div>
      )}

      {/* Frame summary + grid settings */}
      <div className="storyboard-options mb-2.5 flex shrink-0 items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <StoryboardGridStepper
            label={t('node.storyboardGen.rowsShort')}
            value={nodeData.gridRows}
            onDecrease={() => handleRowChange(-1)}
            onIncrease={() => handleRowChange(1)}
          />
          <StoryboardGridStepper
            label={t('node.storyboardGen.colsShort')}
            value={nodeData.gridCols}
            onDecrease={() => handleColChange(-1)}
            onIncrease={() => handleColChange(1)}
          />
        </div>

        {showStoryboardGenAdvancedRatioControls && (
          <div className="min-w-0 flex-1 rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-2 py-0.5 text-center font-mono text-[10px] text-text-muted">
            <span>{t('node.storyboardGen.cellAspectRatio')}: {resolvedAspectRatios.cellAspectRatioLabel}</span>
            <span className="mx-1 text-[var(--ui-border-strong)]">|</span>
            <span>{t('node.storyboardGen.overallAspectRatio')}: {resolvedAspectRatios.overallAspectRatioLabel}</span>
          </div>
        )}

        <div className="flex items-center gap-1">
          {showStoryboardGenAdvancedRatioControls && (
            <div className="flex h-5 items-center rounded-full border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] p-0.5">
              <button
                type="button"
                className={`nodrag ${RATIO_CONTROL_MODE_BUTTON_CLASS} ${ratioControlMode === 'overall'
                  ? 'border-accent/55 bg-accent/18 text-text-dark'
                  : 'border-transparent bg-transparent text-text-muted hover:bg-[var(--ui-hover)]'
                  }`}
                onClick={(event) => {
                  event.stopPropagation();
                  updateNodeData(id, { ratioControlMode: 'overall' });
                  updateLastImageGenerationOptions({ storyboardRatioControlMode: 'overall' });
                }}
              >
                {t('node.storyboardGen.ratioModeOverall')}
              </button>
              <button
                type="button"
                className={`nodrag ${RATIO_CONTROL_MODE_BUTTON_CLASS} ${ratioControlMode === 'cell'
                  ? 'border-accent/55 bg-accent/18 text-text-dark'
                  : 'border-transparent bg-transparent text-text-muted hover:bg-[var(--ui-hover)]'
                  }`}
                onClick={(event) => {
                  event.stopPropagation();
                  updateNodeData(id, { ratioControlMode: 'cell' });
                  updateLastImageGenerationOptions({ storyboardRatioControlMode: 'cell' });
                }}
              >
                {t('node.storyboardGen.ratioModeCell')}
              </button>
            </div>
          )}
          {isDesktop() && (
            <div className={GRID_SUMMARY_CLASS}>
              {t('node.storyboardGen.frameCount', { count: totalFrames })}
            </div>
          )}
        </div>
      </div>

      {/* Global Prompt Input - 整体提示词输入框（在行列选择框下面） */}
      <div
        className="storyboard-prompt mb-2 flex justify-center"
        style={{
          flex: '0 0 18%',
          minHeight: '54px',
        }}
      >
        <NodeTextField
          className="relative overflow-hidden rounded border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]"
          style={{
            width: `${frameLayout.paramsRowWidth}px`,
            height: '100%',
          }}
        >
          <div
            ref={(element) => {
              frameHighlightRefs.current['__globalPrompt__'] = element;
            }}
            aria-hidden="true"
            data-highlight-container="true"
            className="ui-scrollbar pointer-events-none absolute inset-0 overflow-y-auto overflow-x-hidden text-[10px] leading-4 text-text-dark"
            style={{ scrollbarGutter: 'stable', zIndex: 5 }}
          >
            <div className="min-h-full whitespace-pre-wrap break-words px-1.5 py-1 text-left">
              {renderFrameDescriptionWithHighlights(
                globalPromptDraft,
                incomingImages.length,
                incomingImages
              )}
            </div>
          </div>
          <textarea
            ref={globalPromptTextareaRef}
            {...picker.inputProps('global', null)}
            value={globalPromptDraft}
            onChange={(event) => {
              commitGlobalPrompt(event.target.value);
              syncAfterLineBreak(syncGlobalHighlightScroll);
            }}
            onScroll={syncGlobalHighlightScroll}
            onFocus={syncGlobalHighlightScroll}
            placeholder={t('node.storyboardGen.globalPromptPlaceholder') || '整体提示词（可选）：如画风、情节、氛围等描述'}
            wrap="soft"
            className="ui-scrollbar absolute inset-0 z-10 h-full w-full resize-none overflow-y-auto overflow-x-hidden bg-transparent px-1.5 py-1 text-left text-[10px] leading-4 text-transparent caret-text-dark selection:text-transparent placeholder:text-text-muted/50 focus:border-accent/50 focus:outline-none"
            style={{ scrollbarGutter: 'stable' }}
          />
        </NodeTextField>
      </div>

      {/* Frame Grid */}
      <div className="storyboard-grid mb-2 flex min-h-0 flex-1 items-center justify-center">
        <div
          className="grid gap-0.5"
          style={{
            width: `${frameLayout.gridWidth}px`,
            gridTemplateColumns: `repeat(${nodeData.gridCols}, ${isDesktop() ? frameLayout.cellWidth + 'px' : 'minmax(0, 1fr)'})`,
          }}
        >
          {nodeData.frames.map((frame, index) => {
            const frameDescription = frameDescriptionDrafts[frame.id] ?? frame.description;
            return (
              <NodeTextField
                key={frame.id}
                data-frame-cell
                className="relative overflow-hidden rounded border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]"
                style={{ aspectRatio: frameLayout.cellAspectRatio }}
              >
                <div
                  ref={(element) => {
                    frameHighlightRefs.current[frame.id] = element;
                  }}
                  aria-hidden="true"
                  data-highlight-container="true"
                  className="ui-scrollbar pointer-events-none absolute inset-0 overflow-y-auto overflow-x-hidden text-[10px] leading-4 text-text-dark"
                  style={{ scrollbarGutter: 'stable', zIndex: 5 }}
                >
                  <div className="min-h-full whitespace-pre-wrap break-words px-1.5 py-1 text-left">
                    {renderFrameDescriptionWithHighlights(
                      frameDescription,
                      incomingImages.length,
                      incomingImages
                    )}
                  </div>
                </div>
                <textarea
                  ref={(element) => {
                    frameTextareaRefs.current[frame.id] = element;
                  }}
                  {...picker.inputProps(index, incomingImages.length)}
                  value={frameDescription}
                  onChange={(event) => {
                    handleFrameDescriptionChange(index, event.target.value);
                    syncAfterLineBreak(() => syncFrameHighlightScroll(frame.id));
                  }}
                  onScroll={() => syncFrameHighlightScroll(frame.id)}
                  onFocus={() => syncFrameHighlightScroll(frame.id)}
                  placeholder={t('node.storyboardGen.framePlaceholder', {
                    index: String(index + 1).padStart(2, '0'),
                  })}
                  wrap="soft"
                  className="ui-scrollbar relative z-10 h-full w-full resize-none overflow-y-auto overflow-x-hidden bg-transparent px-1.5 py-1 text-left text-[10px] leading-4 text-transparent caret-text-dark selection:text-transparent placeholder:text-text-muted/40 focus:border-accent/50 focus:outline-none whitespace-pre-wrap break-words"
                  style={{ scrollbarGutter: 'stable' }}
                />
                {supportsCommand('polish_text') && (
                  <UiTooltip content={t('node.imageEdit.polishPrompt')}>
                    <button
                      type="button"
                      aria-label={t('node.imageEdit.polishPrompt')}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handlePolishFrame(index);
                      }}
                      disabled={polishingFrameIndex === index}
                      className="nodrag absolute right-0.5 top-0.5 z-20 rounded bg-[var(--ui-surface-elevated)] p-0.5 opacity-0 transition-opacity hover:bg-[var(--ui-hover)] hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
                    >
                      {polishingFrameIndex === index ? (
                        <Loader2 className="h-3 w-3 animate-spin text-accent" />
                      ) : (
                        <Wand2 className="h-3 w-3 text-text-muted" />
                      )}
                    </button>
                  </UiTooltip>
                )}
              </NodeTextField>
            );
          })}
        </div>
      </div>

      {picker.visibleItems.length > 0 && (
        <div
          className="nodrag nowheel absolute z-30 w-[120px] overflow-hidden rounded-[10px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] shadow-[var(--ui-shadow-panel)]"
          ref={picker.menuRef}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div
            className="ui-scrollbar nowheel max-h-[180px] overflow-y-auto"
          >
            {picker.visibleItems.map((item, imageIndex) => (
              <button
                key={`${item.imageUrl}-${item.index}`}
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  picker.select(imageIndex);
                }}
                onMouseEnter={() => picker.setActiveIndex(imageIndex)}
                className={`flex w-full items-center gap-2 border border-transparent bg-transparent px-2 py-2 text-left text-sm text-text-dark transition-colors hover:bg-[var(--ui-hover)] ${picker.activeIndex === imageIndex
                  ? 'border-accent/45 bg-accent/10'
                  : ''
                  }`}
              >
                <CanvasNodeImage
                  src={item.displayUrl}
                  alt={item.label}
                  viewerSourceUrl={resolveImageDisplayUrl(item.imageUrl)}
                  viewerImageList={incomingImageViewerList}
                  className="h-8 w-8 rounded object-cover"
                  showResolutionPreview={false}
                />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {referenceHover && typeof document !== 'undefined' && createPortal(
        <div
          className="pointer-events-none fixed z-[9999] overflow-hidden rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-elevated)] shadow-[var(--ui-shadow-tooltip)]"
          style={{
            left: Math.max(10, referenceHover.anchorRect.left + referenceHover.anchorRect.width / 2 - 75),
            top: referenceHover.anchorRect.bottom + 10,
            width: 150,
            height: 150,
          }}
        >
          <img
            src={resolveImageDisplayUrl(referenceHover.imageUrl)}
            alt={`图${referenceHover.index}`}
            className="h-full w-full object-contain"
            draggable={false}
          />
        </div>,
        document.body
      )}

      {(referenceConstraintError || polishError || error) && (
        <NodeInlineError message={referenceConstraintError || polishError || error || ''} className="mb-1.5" />
      )}

      {/* AI Parameters */}
      <div
        className={`composer-actions ${NODE_CONTROL_FOOTER_CLASS} relative mx-auto justify-between`}
        style={{
          width: `${frameLayout.paramsRowWidth}px`,
          marginBottom: -STORYBOARD_FOOTER_BOTTOM_OFFSET_PX,
        }}
      >
        {hasConfiguredModel || (live && imageModels.length > 0) ? (
          <ModelParamsControls
            imageModels={imageModels}
            selectedModel={selectedModel}
            resolutionOptions={resolutionOptions}
            selectedResolution={selectedResolution}
            selectedAspectRatio={selectedAspectRatio}
            aspectRatioOptions={aspectRatioOptions}
            onModelChange={(modelId) => {
              const model = imageModels.find((item) => item.id === modelId);
              if (!model) {
                return;
              }
              const nextSize = resolveImageModelResolution(model, nodeData.size).value as ImageSize;
              const nextAspectRatio = resolveImageModelAspectRatio(
                model,
                nodeData.requestAspectRatio,
                autoAspectRatioLabel
              ).value;
              updateNodeData(id, {
                model: modelId,
                ...(live && !model.supportsTransparentBackground ? { transparentBackground: false } : {}),
                size: nextSize,
                requestAspectRatio: nextAspectRatio,
              });
              setLastImageModelSelection({ providerId: model.providerId, modelId });
            }}
            onResolutionChange={(resolution) => {
              const size = resolution as ImageSize;
              updateNodeData(id, { size });
              updateLastImageGenerationOptions({ size });
            }}
            onAspectRatioChange={(aspectRatio) => {
              updateNodeData(id, { requestAspectRatio: aspectRatio });
              updateLastImageGenerationOptions({ requestAspectRatio: aspectRatio });
            }}
            transparentBackgroundControl={live ? {
              checked: nodeData.transparentBackground === true,
              onCheckedChange: (checked) => updateNodeData(id, { transparentBackground: checked }),
            } : undefined}
            extraParams={nodeData.extraParams}
            onExtraParamChange={(key, value) => {
              const extraParams = {
                ...(nodeData.extraParams ?? {}),
                [key]: value,
              };
              updateNodeData(id, {
                extraParams: {
                  ...extraParams,
                },
              });
              updateLastImageGenerationOptions({ extraParams });
            }}
            triggerSize="sm"
            chipClassName={NODE_CONTROL_CHIP_CLASS}
            modelChipClassName={NODE_CONTROL_MODEL_CHIP_CLASS}
            paramsChipClassName={NODE_CONTROL_PARAMS_CHIP_CLASS}
            modelPanelAlign="center"
            paramsPanelAlign="center"
            paramsPanelClassName="w-[420px] p-3"
          />
        ) : (
          <UiButton
            variant="muted"
            size="sm"
            className="nodrag"
            disabled
          >
            {t('modelParams.noImageModel')}
          </UiButton>
        )}

        <UiButton
          id={`storyboard-generate-${id}`}
          aria-label={label}
          title={sale === null ? undefined : label}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            const previewGridOnly =
              enableStoryboardGenGridPreviewShortcut && event.ctrlKey && event.altKey && event.shiftKey;
            void handleGenerate(previewGridOnly);
          }}
          variant="primary"
          size="sm"
          className={`nodrag !min-w-0 shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`}
          disabled={!remaining || !hasConfiguredModel || Boolean(referenceConstraintError)}
        >
          <GenerationPrice sale={sale}>
            <Sparkles className={NODE_CONTROL_ICON_CLASS} strokeWidth={2.8} />
            {t('canvas.generate')}
          </GenerationPrice>
        </UiButton>
      </div>

      <Handle
        type="target"
        id="target"
        position={Position.Left}
      />
      <Handle
        type="source"
        id="source"
        position={Position.Right}
      />
      <NodeResizeHandle
        minWidth={baseFrameLayout.nodeWidth}
        minHeight={baseFrameLayout.nodeHeight}
        maxWidth={1800}
        maxHeight={1400}
      />
    </div>
  );
});

StoryboardGenNode.displayName = 'StoryboardGenNode';
