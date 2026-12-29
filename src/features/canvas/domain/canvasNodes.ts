import type { Edge, Node, XYPosition } from '@xyflow/react';
import type { LiveImageStatus } from '@/commands/ai';
import type { View3d } from '@/commands/relay';
import type { TextReasoningEffort } from '@/features/canvas/models/types';

export type { View3d };

export const CANVAS_NODE_TYPES = {
  upload: 'uploadNode',
  imageEdit: 'imageNode',
  exportImage: 'exportImageNode',
  textGeneration: 'textGenerationNode',
  textAnnotation: 'textAnnotationNode',
  group: 'groupNode',
  storyboardSplit: 'storyboardNode',
  storyboardGen: 'storyboardGenNode',
  model3dGen: 'model3dGenNode',
  model3dResult: 'model3dResultNode',
  model3dSplit: 'model3dSplitNode',
  videoFrame: 'videoFrameNode',
  videoSingle: 'videoSingleNode',
  autoVideo: 'autoVideoNode',
  exportVideo: 'exportVideoNode',
  // SD 2.0 参考节点
  audioUpload: 'audioUploadNode',
  videoUpload: 'videoUploadNode',
  audioUploadRef: 'audioUploadRefNode',
  videoUploadRef: 'videoUploadRefNode',
  sd2VideoGen: 'sd2VideoGenNode',
} as const;

export type CanvasNodeType = (typeof CANVAS_NODE_TYPES)[keyof typeof CANVAS_NODE_TYPES];

export const DEFAULT_ASPECT_RATIO = '1:1';
export const AUTO_REQUEST_ASPECT_RATIO = 'auto';
export const DEFAULT_NODE_WIDTH = 220;
export const EXPORT_RESULT_NODE_DEFAULT_WIDTH = 384;
export const EXPORT_RESULT_NODE_LAYOUT_HEIGHT = 288;
export const EXPORT_RESULT_NODE_MIN_WIDTH = 168;
export const EXPORT_RESULT_NODE_MIN_HEIGHT = 168;
export const VIDEO_RESULT_NODE_DEFAULT_WIDTH = 560;
export const VIDEO_RESULT_NODE_DEFAULT_HEIGHT = 400;
export const VIDEO_RESULT_NODE_MIN_WIDTH = 320;
export const VIDEO_RESULT_NODE_MIN_HEIGHT = 240;
export const MODEL3D_RESULT_NODE_DEFAULT_WIDTH = 264;
export const MODEL3D_RESULT_NODE_DEFAULT_HEIGHT = 264;
export const MODEL3D_RESULT_NODE_MIN_WIDTH = 168;
export const MODEL3D_RESULT_NODE_MIN_HEIGHT = 168;
export const MODEL3D_OUTPUT_COUNTS = [1, 2, 3] as const;
export type Model3dOutputCount = (typeof MODEL3D_OUTPUT_COUNTS)[number];
export const DEFAULT_MODEL3D_OUTPUT_COUNT: Model3dOutputCount = 1;

export const IMAGE_SIZES = ['0.5K', '1K', '2K', '4K'] as const;
export const IMAGE_OUTPUT_COUNTS = [1, 2, 4] as const;
export type ImageOutputCount = (typeof IMAGE_OUTPUT_COUNTS)[number];
export const DEFAULT_IMAGE_OUTPUT_COUNT: ImageOutputCount = 1;
export const IMAGE_ASPECT_RATIOS = [
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '21:9',
] as const;

export type ImageSize = (typeof IMAGE_SIZES)[number];

export interface NodeDisplayData {
  displayName?: string;
  [key: string]: unknown;
}

export interface TextModelSelectionData {
  textApiId?: string;
  textModelId?: string;
  textReasoningEffort?: TextReasoningEffort;
}

/** One display resolution of a node image; `edge` is the long side in pixels. */
export interface CanvasImageDisplayTier {
  edge: number;
  url: string;
  width: number;
  height: number;
}

/**
 * Display resolutions derived from `source`, ascending by `edge`. The last
 * entry is the full-detail image (`referenceImageUrl || imageUrl`). Ignored
 * when `source` no longer equals the node's `imageUrl`.
 */
export interface CanvasImageDisplayTiers {
  source: string;
  tiers: CanvasImageDisplayTier[];
}

export interface NodeImageData extends NodeDisplayData {
  imagePreviewBlockedFor?: string | null;
  imageUrl: string | null;
  previewImageUrl?: string | null;
  referenceImageUrl?: string | null;
  displayTiers?: CanvasImageDisplayTiers | null;
  aspectRatio: string;
  isSizeManuallyAdjusted?: boolean;
  [key: string]: unknown;
}

export interface UploadImageNodeData extends NodeImageData {
  sourceFileName?: string | null;
}

export type ExportImageNodeResultKind =
  | 'generic'
  | 'storyboardGenOutput'
  | 'storyboardSplitExport'
  | 'storyboardFrameEdit';

export type GenerationRecoveryState =
  | 'retrying'
  | 'attention_required'
  | 'retry_requested';

/** Durable generation parameters; contains no reference-image assets or media URL fields. */
export interface ImageGenerationRecord {
  prompt: string;
  displayPrompt: string;
  modelId: string;
  modelName: string;
  providerName: string;
  size: ImageSize;
  requestAspectRatio: string;
  resolvedAspectRatio: string;
  outputCount: ImageOutputCount;
  extraParams: Record<string, unknown>;
  referenceImageCount: number;
  createdAt: number;
}

export interface ExportImageNodeData extends NodeImageData {
  generationJobId?: string | null;
  generationSubmitting?: boolean;
  liveBilling?: LiveImageStatus['billing'];
  liveAmountMicros?: string | null;
  livePhase?: LiveImageStatus['phase'];
  liveJobId?: string;
  liveCancelled?: boolean;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationError?: string | null;
  generatedImageHasAlpha?: boolean;
  generationRecord?: ImageGenerationRecord;
  resultKind?: ExportImageNodeResultKind;
  /** Stable identity shared by all result nodes from one image generation run. */
  generationBatchId?: string;
  generationBatchIndex?: number;
  generationBatchSize?: ImageOutputCount;
  /** Provider display name snapshot used while persisting a generated image. */
  generationProviderName?: string | null;
  /** Model display name snapshot used while persisting a generated image. */
  generationModelName?: string | null;
  /** Runtime state for a resumable task whose result query hit a transient network failure. */
  generationRecoveryState?: GenerationRecoveryState | null;
  generationRetryCount?: number;
  generationNextRetryAt?: number | null;
  generationRetryError?: string | null;
  generationErrorCode?: string | null;
  generationErrorRetryable?: boolean | null;
}

export interface GroupNodeData extends NodeDisplayData {
  label: string;
  [key: string]: unknown;
}

export interface TextAnnotationNodeData extends NodeDisplayData {
  content: string;
  [key: string]: unknown;
}

export interface TextGenerationNodeData extends NodeDisplayData, TextModelSelectionData {
  /** User-authored local text. It is never overwritten by generation. */
  inputText: string;
  /** Latest non-empty generated result. Null means the composite input is effective. */
  generatedText: string | null;
  /** Locks context-driven default dimensions after the user resizes this node. */
  isSizeManuallyAdjusted?: boolean;
  /** Runtime-only state; restored projects always start idle. */
  isGenerating?: boolean;
  generationError?: string | null;
  generationErrorDetails?: string | null;
  [key: string]: unknown;
}

export interface ImageEditNodeData extends NodeImageData {
  workflowStrictModel?: boolean;
  prompt: string;
  transparentBackground?: boolean;
  model: string;
  size: ImageSize;
  outputCount?: ImageOutputCount;
  requestAspectRatio?: string;
  extraParams?: Record<string, unknown>;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationDurationMs?: number;
}

export interface StoryboardFrameItem {
  id: string;
  imagePreviewBlockedFor?: string | null;
  imageUrl: string | null;
  previewImageUrl?: string | null;
  referenceImageUrl?: string | null;
  aspectRatio?: string;
  note: string;
  order: number;
}

export interface StoryboardExportOptions {
  showFrameIndex: boolean;
  showFrameNote: boolean;
  notePlacement: 'overlay' | 'bottom';
  imageFit: 'cover' | 'contain';
  frameIndexPrefix: string;
  cellGap: number;
  outerPadding: number;
  fontSize: number;
  backgroundColor: string;
  textColor: string;
}

export interface StoryboardSplitNodeData {
  displayName?: string;
  aspectRatio: string;
  frameAspectRatio?: string;
  gridRows: number;
  gridCols: number;
  frames: StoryboardFrameItem[];
  exportOptions?: StoryboardExportOptions;
  [key: string]: unknown;
}

export interface StoryboardGenFrameItem {
  id: string;
  description: string;
  referenceIndex: number | null;
}

export type StoryboardRatioControlMode = 'overall' | 'cell';

export interface StoryboardGenNodeData {
  transparentBackground?: boolean;
  displayName?: string;
  gridRows: number;
  gridCols: number;
  frames: StoryboardGenFrameItem[];
  ratioControlMode?: StoryboardRatioControlMode;
  model: string;
  size: ImageSize;
  requestAspectRatio: string;
  /** 全局提示词：分镜描述的整体控制（如画风、情节等） */
  globalPrompt?: string;
  extraParams?: Record<string, unknown>;
  imageUrl: string | null;
  previewImageUrl?: string | null;
  referenceImageUrl?: string | null;
  aspectRatio: string;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationDurationMs?: number;
  [key: string]: unknown;
}

export type VideoResolution = '480p' | '720p' | '1080p' | '4k';
export type AutoVideoInputMode = 'automatic' | 'first-last';

export interface VideoGenNodeData extends NodeDisplayData {
  workflowImageNodeId?: string;
  workflowImageOrder?: number;
  workflowSelectedImageId?: string;
  videoUrl: string | null;
  previewImageUrl?: string | null;
  aspectRatio: string;
  prompt: string;
  model: string;
  resolution?: string;
  duration?: number;
  /** Determines whether connected media is passed as general references or as strict first/last frames. */
  inputMode?: AutoVideoInputMode;
  referenceImagePrompt?: boolean;
  referenceImages?: string[];
  hasAudio?: boolean;
  returnLastFrame?: boolean;
  seed?: number;
  camerafixed?: boolean;  // 相机固定
  watermark?: boolean;    // 水印
  /** Locks context-driven default dimensions after the user resizes this node. */
  isSizeManuallyAdjusted?: boolean;
  // 视频元信息（用于润色提示词）
  shotType?: string;       // 镜头类型
  shotSize?: string;       // 景别
  angle?: string;         // 角度
  cameraMovement?: string; // 运镜
  cameraSpeed?: string;   // 运镜速度
  // SD 2.0 新参数
  generateAudio?: boolean; // 是否生成音频 (SD 2.0 & 1.5 pro)
  draft?: boolean;         // 样片模式 (SD 1.5 pro only)
  enableWebSearch?: boolean; // 联网搜索 (SD 2.0 only)
  extraParams?: Record<string, unknown>;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationDurationMs?: number;
  generationJobId?: string | null;
  generationProviderId?: string | null;
  /** Stable settings entry used for submit/poll/cancel of this task. */
  videoApiId?: string | null;
  generationError?: string | null;
  /** Draft task ID - when set, generates final video from this draft */
  draftTaskId?: string;
  [key: string]: unknown;
}

export interface ExportVideoNodeData extends NodeDisplayData {
  relayJobId?: string | null;
  generationModelName?: string;
  videoRequestId?: string | null;
  videoMode?: 'text' | 'reference' | 'frames';
  videoUrl: string | null;
  previewImageUrl?: string | null;
  aspectRatio: string;
  model: string;
  resolution?: string;
  duration?: number;
  hasAudio?: boolean;
  returnLastFrame?: boolean;
  seed?: number;
  prompt?: string;
  resultKind?: 'videoGen';
  // SD 2.0 新参数
  generateAudio?: boolean;
  draft?: boolean;
  /** Draft task ID - stored when this node contains a draft video, used to generate final video */
  draftTaskId?: string;
  enableWebSearch?: boolean;
  isGenerating?: boolean;
  generationStartedAt?: number | null;
  generationDurationMs?: number;
  generationJobId?: string | null;
  generationProviderId?: string | null;
  /** Stable settings entry used for submit/poll/cancel of this task. */
  videoApiId?: string | null;
  generationError?: string | null;
  generationRecoveryState?: GenerationRecoveryState | null;
  generationRetryCount?: number;
  generationNextRetryAt?: number | null;
  generationRetryError?: string | null;
  [key: string]: unknown;
}

// SD 2.0 参考上传节点数据类型

export interface AudioUploadRefNodeData extends NodeDisplayData {
  audioUrl: string | null;
  sourceFileName: string;
}

export interface VideoUploadRefNodeData extends NodeDisplayData {
  videoUrl: string | null;
  sourceFileName: string;
  previewVideoUrl?: string | null;
}

// SD 2.0 视频生成节点模式
export type SD2GenerationMode = 'multimodal' | 'edit' | 'extend';

export interface SD2VideoGenNodeData extends NodeDisplayData {
  prompt: string;
  model: string;
  aspectRatio: string;
  resolution?: VideoResolution;
  duration?: number;
  hasAudio?: boolean;
  watermark?: boolean;
  returnLastFrame?: boolean;
  generationMode?: SD2GenerationMode;
  // 输入引用（存储连接的节点 ID 列表）
  referenceImageIds?: string[];
  referenceAudioIds?: string[];
  referenceVideoIds?: string[];
  /** Locks context-driven default dimensions after the user resizes this node. */
  isSizeManuallyAdjusted?: boolean;
  isGenerating?: boolean;
  generationJobId?: string | null;
  generationError?: string | null;
}

export interface Model3dParams {
  generateType: 'textured' | 'geometry';
  /** null = unset: render/submit the catalog `face_count.default`; a number means the user chose it. */
  faceCount: number | null;
  faceStrict: boolean;
  pbr: boolean;
  texResolution: string;
  texFormat: string;
  seamless: boolean;
  keepLighting: boolean;
  aoStrength: number;
  modelFormat: string;
}

export const DEFAULT_MODEL3D_PARAMS: Model3dParams = {
  generateType: 'textured',
  faceCount: null,
  faceStrict: false,
  pbr: false,
  texResolution: '4k',
  texFormat: 'png',
  seamless: false,
  keepLighting: false,
  aoStrength: 0,
  modelFormat: 'glb',
};

export interface Model3dGenNodeData extends NodeDisplayData {
  prompt: string;
  style: string | null;
  model: string;
  params: Model3dParams;
  outputCount: Model3dOutputCount;
  paramsCollapsed: boolean;
}

export interface Model3dExtraFile {
  format: 'obj_zip' | 'fbx' | 'stl' | 'usdz';
  path: string;
}

export interface Model3dPartFile {
  index: number;
  path: string;
}

export interface Model3dResultNodeData extends NodeDisplayData {
  resultKind: 'model' | 'parts';
  previewImageUrl: string | null;
  modelUrl: string | null;
  extraFiles: Model3dExtraFile[];
  parts: Model3dPartFile[] | null;
  requestedModelFormat: string | null;
  faceCount: number | null;
  relayJobId: string | null;
  completedAt: number | null;
  isGenerating: boolean;
  generationStartedAt: number | null;
  generationError: string | null;
  generationErrorCode: string | null;
  generationErrorRetryable: boolean | null;
  generationRecoveryState: GenerationRecoveryState | null;
  generationRetryCount?: number;
  generationNextRetryAt?: number | null;
  generationRetryError?: string | null;
  generationDurationMs?: number;
  generationDebugContext?: unknown;
  generationModelName?: string | null;
}

export interface Model3dSplitNodeData extends NodeDisplayData {
  model: string;
}

export type CanvasNodeData =
  | UploadImageNodeData
  | ExportImageNodeData
  | TextGenerationNodeData
  | TextAnnotationNodeData
  | GroupNodeData
  | ImageEditNodeData
  | StoryboardSplitNodeData
  | StoryboardGenNodeData
  | Model3dGenNodeData
  | Model3dResultNodeData
  | Model3dSplitNodeData
  | VideoGenNodeData
  | ExportVideoNodeData
  | AudioUploadRefNodeData
  | VideoUploadRefNodeData
  | SD2VideoGenNodeData;

export type CanvasNode = Node<CanvasNodeData, CanvasNodeType>;
export interface CanvasWorkflowNode {
  readonly id: string;
  readonly type: CanvasNodeType;
  readonly data: CanvasNodeData;
}
export type CanvasDataType = 'text' | 'image' | 'audio' | 'video' | 'model3d';

export interface CanvasEdgeData extends Record<string, unknown> {
  valueType?: CanvasDataType;
  /** Order within the target node's independent value-type list. */
  inputOrder?: number;
  /** 3D view slot bound to an incoming image edge on a model3dGen node. */
  view3d?: View3d;
}

export type CanvasEdge = Edge<CanvasEdgeData>;

export interface NodeCreationDto {
  type: CanvasNodeType;
  position: XYPosition;
  data?: Partial<CanvasNodeData>;
}

export interface StoryboardNodeCreationDto {
  position: XYPosition;
  rows: number;
  cols: number;
  frames: StoryboardFrameItem[];
}

export const NODE_TOOL_TYPES = {
  crop: 'crop',
  annotate: 'annotate',
  splitStoryboard: 'split-storyboard',
} as const;

export type NodeToolType = (typeof NODE_TOOL_TYPES)[keyof typeof NODE_TOOL_TYPES];

export interface ActiveToolDialog {
  nodeId: string;
  toolType: NodeToolType;
}

type CanvasNodeWithData<
  TNode extends CanvasWorkflowNode,
  TData extends CanvasNodeData,
  TType extends CanvasNodeType,
> = TNode & { data: TData; type: TType };

export function isUploadNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, UploadImageNodeData, typeof CANVAS_NODE_TYPES.upload> {
  return node?.type === CANVAS_NODE_TYPES.upload;
}

export function isImageEditNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, ImageEditNodeData, typeof CANVAS_NODE_TYPES.imageEdit> {
  return node?.type === CANVAS_NODE_TYPES.imageEdit;
}

export function isExportImageNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, ExportImageNodeData, typeof CANVAS_NODE_TYPES.exportImage> {
  return node?.type === CANVAS_NODE_TYPES.exportImage;
}

export function clearLiveHistoryRequest(node: CanvasNode): CanvasNode {
  if (!node.data.liveBilling || !node.data.generationJobId) return node;
  return { ...node, data: {
    ...node.data, generationJobId: null, isGenerating: false, generationSubmitting: false,
    liveBilling: undefined, generationError: null, generationErrorRetryable: null,
  } };
}

export function isGroupNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, GroupNodeData, typeof CANVAS_NODE_TYPES.group> {
  return node?.type === CANVAS_NODE_TYPES.group;
}

export function isTextAnnotationNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, TextAnnotationNodeData, typeof CANVAS_NODE_TYPES.textAnnotation> {
  return node?.type === CANVAS_NODE_TYPES.textAnnotation;
}

export function isTextGenerationNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, TextGenerationNodeData, typeof CANVAS_NODE_TYPES.textGeneration> {
  return node?.type === CANVAS_NODE_TYPES.textGeneration;
}

export function isStoryboardSplitNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, StoryboardSplitNodeData, typeof CANVAS_NODE_TYPES.storyboardSplit> {
  return node?.type === CANVAS_NODE_TYPES.storyboardSplit;
}

export function isStoryboardGenNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, StoryboardGenNodeData, typeof CANVAS_NODE_TYPES.storyboardGen> {
  return node?.type === CANVAS_NODE_TYPES.storyboardGen;
}

export function isVideoGenNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<
  TNode,
  VideoGenNodeData,
  | typeof CANVAS_NODE_TYPES.videoFrame
  | typeof CANVAS_NODE_TYPES.videoSingle
  | typeof CANVAS_NODE_TYPES.autoVideo
> {
  return node?.type === CANVAS_NODE_TYPES.videoFrame
    || node?.type === CANVAS_NODE_TYPES.videoSingle
    || node?.type === CANVAS_NODE_TYPES.autoVideo;
}

export function isExportVideoNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, ExportVideoNodeData, typeof CANVAS_NODE_TYPES.exportVideo> {
  return node?.type === CANVAS_NODE_TYPES.exportVideo;
}

export function isModel3dGenNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, Model3dGenNodeData, typeof CANVAS_NODE_TYPES.model3dGen> {
  return node?.type === CANVAS_NODE_TYPES.model3dGen;
}

export function isModel3dResultNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, Model3dResultNodeData, typeof CANVAS_NODE_TYPES.model3dResult> {
  return node?.type === CANVAS_NODE_TYPES.model3dResult;
}

export function isModel3dSplitNode<TNode extends CanvasWorkflowNode>(
  node: TNode | null | undefined
): node is CanvasNodeWithData<TNode, Model3dSplitNodeData, typeof CANVAS_NODE_TYPES.model3dSplit> {
  return node?.type === CANVAS_NODE_TYPES.model3dSplit;
}

export function nodeHasImage(node: CanvasNode | null | undefined): boolean {
  if (!node) {
    return false;
  }

  if (isUploadNode(node) || isImageEditNode(node) || isExportImageNode(node)) {
    return Boolean(node.data.imageUrl);
  }

  if (isStoryboardSplitNode(node)) {
    return node.data.frames.some((frame) => Boolean(frame.imageUrl));
  }

  if (isStoryboardGenNode(node)) {
    return Boolean(node.data.imageUrl);
  }

  if (isVideoGenNode(node) || isExportVideoNode(node)) {
    return Boolean(node.data.videoUrl);
  }

  return false;
}
