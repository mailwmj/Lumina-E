import { invoke } from '@tauri-apps/api/core';

export async function splitImage(
  imageBase64: string,
  rows: number,
  cols: number,
  lineThickness = 0
): Promise<string[]> {
  return await invoke('split_image', {
    imageBase64,
    rows,
    cols,
    lineThickness,
  });
}

export async function splitImageSource(
  source: string,
  rows: number,
  cols: number,
  lineThickness = 0,
  projectId?: string
): Promise<string[]> {
  return await invoke('split_image_source', {
    source,
    rows,
    cols,
    lineThickness,
    projectId,
  });
}

export interface MergeStoryboardImagesPayload {
  frameSources: string[];
  rows: number;
  cols: number;
  cellGap: number;
  outerPadding: number;
  noteHeight: number;
  fontSize: number;
  backgroundColor: string;
  maxDimension: number;
  showFrameIndex?: boolean;
  showFrameNote?: boolean;
  notePlacement?: 'overlay' | 'bottom';
  imageFit?: 'cover' | 'contain';
  frameIndexPrefix?: string;
  textColor?: string;
  frameNotes?: string[];
  projectId?: string;
}

export interface StoryboardImageMetadata {
  gridRows: number;
  gridCols: number;
  frameNotes: string[];
}

export interface PrepareNodeImageSourceResult {
  imagePath: string;
  previewImagePath: string;
  referenceImagePath: string;
  aspectRatio: string;
}

export interface CreateImagePreviewResult {
  previewImagePath: string;
  referenceImagePath: string;
  aspectRatio: string;
  sourceHasAlpha: boolean;
}

export interface ImageDisplayTierResult {
  edge: number;
  path: string;
  width: number;
  height: number;
}

export interface CreateImageDisplayTiersResult {
  tiers: ImageDisplayTierResult[];
  topWidth: number;
  topHeight: number;
}

export interface CropImageSourcePayload {
  source: string;
  aspectRatio?: string;
  cropX?: number;
  cropY?: number;
  cropWidth?: number;
  cropHeight?: number;
  projectId?: string;
}

export interface MergeStoryboardImagesResult {
  imagePath: string;
  canvasWidth: number;
  canvasHeight: number;
  cellWidth: number;
  cellHeight: number;
  gap: number;
  padding: number;
  noteHeight: number;
  fontSize: number;
  textOverlayApplied: boolean;
}

export async function mergeStoryboardImages(
  payload: MergeStoryboardImagesPayload
): Promise<MergeStoryboardImagesResult> {
  return await invoke('merge_storyboard_images', { payload });
}

export async function readStoryboardImageMetadata(
  source: string
): Promise<StoryboardImageMetadata | null> {
  return await invoke('read_storyboard_image_metadata', { source });
}

export async function embedStoryboardImageMetadata(
  source: string,
  metadata: StoryboardImageMetadata,
  projectId?: string
): Promise<string> {
  return await invoke('embed_storyboard_image_metadata', { source, metadata, projectId });
}

export async function prepareNodeImageSource(
  source: string,
  maxPreviewDimension = 1024,
  projectId?: string
): Promise<PrepareNodeImageSourceResult> {
  return await invoke('prepare_node_image_source', {
    source,
    maxPreviewDimension,
    projectId,
  });
}

export async function prepareNodeImageBinary(
  bytes: Uint8Array,
  maxPreviewDimension: number,
  projectId: string | undefined
): Promise<PrepareNodeImageSourceResult> {
  // A JSON number array would expand every byte into a JS number before IPC.
  const headers: Record<string, string> = { 'x-max-preview-dimension': String(maxPreviewDimension) };
  if (projectId !== undefined) headers['x-project-id'] = projectId;
  return await invoke('prepare_node_image_binary', bytes, { headers });
}

export async function createImagePreview(
  source: string,
  maxPreviewDimension = 1024,
  projectId?: string
): Promise<CreateImagePreviewResult> {
  return await invoke('create_image_preview', {
    source,
    maxPreviewDimension,
    projectId,
  });
}

export async function createImageDisplayTiers(
  source: string,
  reusePreview?: string,
  projectId?: string
): Promise<CreateImageDisplayTiersResult> {
  return await invoke('create_image_display_tiers', {
    source,
    reusePreview,
    projectId,
  });
}

export async function cropImageSource(
  payload: CropImageSourcePayload
): Promise<string> {
  return await invoke('crop_image_source', { payload });
}

export async function loadImage(filePath: string): Promise<string> {
  return await invoke('load_image', {
    filePath,
  });
}

export async function persistImageSource(source: string, projectId?: string): Promise<string> {
  return await invoke('persist_image_source', { source, projectId });
}

export async function persistImageBinary(
  bytes: Uint8Array,
  extension = 'png',
  projectId?: string
): Promise<string> {
  return await invoke('persist_image_binary', {
    bytes: Array.from(bytes),
    extension,
    ...(projectId ? { projectId } : {}),
  });
}

export async function saveImageSourceToDownloads(
  source: string,
  suggestedFileName?: string
): Promise<string> {
  return await invoke('save_image_source_to_downloads', {
    source,
    suggestedFileName,
  });
}

export async function saveImageSourceToPath(
  source: string,
  targetPath: string
): Promise<string> {
  return await invoke('save_image_source_to_path', {
    source,
    targetPath,
  });
}

export async function saveVideoSourceToPath(
  videoUrl: string,
  targetPath: string
): Promise<string> {
  return await invoke('save_video_source_to_path', {
    videoUrl,
    targetPath,
  });
}

export async function saveImageSourceToDirectory(
  source: string,
  targetDir: string,
  suggestedFileName?: string
): Promise<string> {
  return await invoke('save_image_source_to_directory', {
    source,
    targetDir,
    suggestedFileName,
  });
}

export async function copyImageSourceToClipboard(source: string): Promise<void> {
  await invoke('copy_image_source_to_clipboard', { source });
}

export async function autoSaveVideoToProject(
  videoUrl: string,
  projectId: string
): Promise<string> {
  return await invoke('auto_save_video_to_project', {
    videoUrl,
    projectId,
  });
}

export async function autoSaveImageToProject(
  imageUrl: string,
  projectId: string,
  providerName?: string,
  modelName?: string
): Promise<string> {
  return await invoke('auto_save_image_to_project', {
    imageUrl,
    projectId,
    providerName,
    modelName,
  });
}

export async function deleteProjectUploadFile(
  projectId: string,
  filename: string
): Promise<void> {
  return await invoke('delete_project_upload_file', {
    projectId,
    filename,
  });
}
