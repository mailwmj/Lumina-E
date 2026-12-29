import type { XYPosition } from '@xyflow/react';

import type {
  ImageJobOutputScope,
  LiveImageSubmission,
  PublicJob,
} from '@/commands/ai';

import type {
  CanvasEdge,
  CanvasNode,
  CanvasNodeData,
  CanvasNodeType,
  CanvasWorkflowNode,
  NodeToolType,
  StoryboardFrameItem,
} from '../domain/canvasNodes';
import type { CanvasNodeDefinition } from '../domain/nodeRegistry';
import type { TextReasoningEffort } from '../models/types';

export interface IdGenerator {
  next: () => string;
}

export interface NodeCatalog {
  getDefinition: (type: CanvasNodeType) => CanvasNodeDefinition;
  getMenuDefinitions: () => CanvasNodeDefinition[];
}

export interface NodeFactory {
  createNode: (
    type: CanvasNodeType,
    position: XYPosition,
    data?: Partial<CanvasNodeData>
  ) => CanvasNode;
}

export interface GraphImageResolver {
  collectInputImages: (
    nodeId: string,
    nodes: readonly CanvasWorkflowNode[],
    edges: readonly CanvasEdge[]
  ) => string[];
}

export interface GenerateImagePayload {
  live?: LiveImageSubmission[];
  publicModelId: string;
  prompt: string;
  aspectRatio: string;
  resolution: string;
  referenceImages?: string[];
  outputScope: ImageJobOutputScope;
  transparentBackground?: boolean;
  extraParams?: Record<string, unknown> | null;
}

export type GenerationJobSubmissionResult =
  | { status: 'fulfilled'; jobId: string }
  | { status: 'rejected'; error: unknown };

export type GenerationJobSubmissionListener = (
  result: GenerationJobSubmissionResult,
  outputIndex: number
) => void;

export interface AiGateway {
  submitGenerateImageJob: (payload: GenerateImagePayload) => Promise<string>;
  submitGenerateImageJobs: (
    payload: GenerateImagePayload,
    outputCount: number,
    onSettled: GenerationJobSubmissionListener,
    beforeSubmit: () => void
  ) => Promise<GenerationJobSubmissionResult[]>;
  getGenerateImageJob: (jobId: string) => Promise<PublicJob>;
  retryGenerateImageJob: (jobId: string) => Promise<PublicJob>;
  cancelGenerateImageJob: (jobId: string) => Promise<void>;
}

export interface GenerateTextPayload {
  publicModelId: string;
  text: string;
  imagePaths?: string[];
  reasoningEffort?: TextReasoningEffort;
}

export interface TextGenerationGateway {
  generate: (payload: GenerateTextPayload) => Promise<string>;
}

export interface ImageSplitGateway {
  split: (
    imageSource: string,
    rows: number,
    cols: number,
    lineThickness: number,
    projectId?: string
  ) => Promise<string[]>;
}

export interface ToolProcessorResult {
  outputImageUrl?: string;
  storyboardFrames?: StoryboardFrameItem[];
  rows?: number;
  cols?: number;
  frameAspectRatio?: string;
}

export interface ToolProcessor {
  process: (
    toolType: NodeToolType,
    sourceImageUrl: string,
    options: Record<string, unknown>
  ) => Promise<ToolProcessorResult>;
}

export interface CanvasEventMap {
  'agent/add-references': { nodeIds: string[] };
  'agent/open-origin': { nodeId: string };
  'generation-record/open': { nodeId: string };
  'model3d-viewer/open': { nodeId: string };
  'tool-dialog/open': {
    nodeId: string;
    toolType: NodeToolType;
  };
  'tool-dialog/close': undefined;
  'upload-node/reupload': {
    nodeId: string;
  };
  'upload-node/paste-image': {
    nodeId: string;
    file: File;
  };
}

export interface CanvasEventBus {
  publish: <TType extends keyof CanvasEventMap>(
    type: TType,
    payload: CanvasEventMap[TType]
  ) => void;
  subscribe: <TType extends keyof CanvasEventMap>(
    type: TType,
    handler: (payload: CanvasEventMap[TType]) => void
  ) => () => void;
}
