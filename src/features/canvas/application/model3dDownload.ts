import { dirname, downloadDir, join } from '@tauri-apps/api/path';
import { save } from '@tauri-apps/plugin-dialog';
import { exportModelFile, exportModelPartsZip, type ExportDestination } from '@/commands/relay';
import type { Model3dExtraFile, Model3dPartFile, Model3dResultNodeData } from '@/features/canvas/domain/canvasNodes';
import { logger } from '@/lib/logger';
import { useSettingsStore } from '@/stores/settingsStore';

export interface Model3dDownloadOption {
  format: string;
  path: string;
}

export type Model3dDownloadResult = 'saved' | 'cancelled' | 'failed';

const EXTRA_FILE_FORMATS: ReadonlySet<string> = new Set<Model3dExtraFile['format']>(['obj_zip', 'fbx', 'stl', 'usdz']);
const FORMAT_EXTENSION: Record<string, string> = {
  glb: 'glb',
  obj: 'zip',
  obj_zip: 'zip',
  fbx: 'fbx',
  stl: 'stl',
  usdz: 'usdz',
};

const trimPath = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Short, white-label file stem derived from the node id (never from upstream names). */
export function resolveModel3dFileStem(nodeId: string): string {
  const shortId = nodeId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'model';
  return `model-${shortId}`;
}

export function resolveModel3dFormatExtension(format: string): string {
  return FORMAT_EXTENSION[format] ?? (format || 'glb');
}

const EXTENSION_FORMAT: Record<string, string> = {
  glb: 'glb',
  obj: 'obj_zip',
  zip: 'obj_zip',
  fbx: 'fbx',
  stl: 'stl',
  usdz: 'usdz',
};

/** Format derived from the real file name, never from the requested format. */
function resolveModel3dPathFormat(path: string, fallback = 'glb'): string {
  const extension = trimPath(path).split('?')[0].split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_FORMAT[extension] ?? fallback;
}

/** Formats that this result actually produced, derived from the stored file names. */
export function listModel3dDownloadOptions(
  data: Pick<Model3dResultNodeData, 'modelUrl' | 'extraFiles' | 'requestedModelFormat'>
): Model3dDownloadOption[] {
  const options: Model3dDownloadOption[] = [];
  const seen = new Set<string>();
  const modelUrl = trimPath(data.modelUrl);
  if (modelUrl) {
    // The merged model may be GLB or, when only FBX came back, an FBX file.
    const format = resolveModel3dPathFormat(modelUrl, trimPath(data.requestedModelFormat) || 'glb');
    options.push({ format, path: modelUrl });
    seen.add(format);
  }
  for (const file of data.extraFiles ?? []) {
    const path = trimPath(file?.path);
    if (!path || !EXTRA_FILE_FORMATS.has(file.format) || seen.has(file.format)) continue;
    seen.add(file.format);
    options.push({ format: file.format, path });
  }
  return options;
}

export function resolveModel3dDefaultFormat(
  data: Pick<Model3dResultNodeData, 'modelUrl' | 'extraFiles' | 'requestedModelFormat'>
): string | null {
  const options = listModel3dDownloadOptions(data);
  if (options.length === 0) return null;
  const requested = trimPath(data.requestedModelFormat);
  const normalized = requested === 'obj' ? 'obj_zip' : requested;
  return options.find((option) => option.format === normalized)?.format ?? options[0].format;
}

export function resolveModel3dDownloadFileName(nodeId: string, format: string): string {
  return `${resolveModel3dFileStem(nodeId)}.${resolveModel3dFormatExtension(format)}`;
}

export function resolveModel3dPartsZipFileName(nodeId: string): string {
  return `${resolveModel3dFileStem(nodeId)}-parts.zip`;
}

export function resolveModel3dPartFileName(nodeId: string, part: Model3dPartFile): string {
  return `${resolveModel3dFileStem(nodeId)}-part-${part.index + 1}.glb`;
}

function resolveExtensionLabel(format: string): string {
  return format === 'obj_zip' ? 'OBJ' : format.toUpperCase();
}

function resolveFilterLabel(format: string): string {
  if (format === 'obj_zip') return 'ZIP';
  return resolveExtensionLabel(format);
}

export function formatModel3dDownloadLabel(format: string): string {
  return resolveExtensionLabel(format);
}

interface PromptedDestination {
  destination: ExportDestination;
  /** Remembered only once the copy actually succeeded. */
  rememberDirectory?: string;
}

async function promptSavePath(fileName: string, format: string, presetTarget?: string): Promise<PromptedDestination | null> {
  if (presetTarget) {
    return { destination: { kind: 'directory', path: presetTarget, file_name: fileName }, rememberDirectory: presetTarget };
  }
  const settings = useSettingsStore.getState();
  const selectedPath = await save({
    defaultPath: await join(settings.lastDownloadDirectory || await downloadDir(), fileName),
    filters: [{ name: resolveFilterLabel(format), extensions: [resolveModel3dFormatExtension(format)] }],
  });
  if (!selectedPath || Array.isArray(selectedPath)) return null;
  return { destination: { kind: 'path', path: selectedPath }, rememberDirectory: await dirname(selectedPath) };
}

/** Copies one local model file to the user's chosen destination (no network). */
export async function downloadModel3dFile(options: {
  nodeId: string;
  path: string;
  format: string;
  /** Overrides the default `model-<id>.<ext>` name (used for single part downloads). */
  fileName?: string;
  targetDir?: string;
}): Promise<Model3dDownloadResult> {
  const sourcePath = trimPath(options.path);
  if (!sourcePath) return 'failed';
  const fileName = options.fileName ?? resolveModel3dDownloadFileName(options.nodeId, options.format);
  try {
    const prompted = await promptSavePath(fileName, options.format, options.targetDir);
    if (!prompted) return 'cancelled';
    await exportModelFile({ source_path: sourcePath, destination: prompted.destination });
    if (prompted.rememberDirectory) useSettingsStore.getState().setLastDownloadDirectory(prompted.rememberDirectory);
    return 'saved';
  } catch (error) {
    logger.error('[Model3dDownload] export failed', { format: options.format, error });
    return 'failed';
  }
}

/** Zips every split part into `model-<id>-parts.zip` on the user's chosen destination. */
export async function downloadModel3dPartsZip(options: {
  nodeId: string;
  partPaths: readonly string[];
  targetDir?: string;
}): Promise<Model3dDownloadResult> {
  const partPaths = options.partPaths.map(trimPath).filter(Boolean);
  if (partPaths.length === 0) return 'failed';
  const fileName = resolveModel3dPartsZipFileName(options.nodeId);
  try {
    const prompted = await promptSavePath(fileName, 'obj_zip', options.targetDir);
    if (!prompted) return 'cancelled';
    await exportModelPartsZip({ part_paths: partPaths, destination: prompted.destination });
    if (prompted.rememberDirectory) useSettingsStore.getState().setLastDownloadDirectory(prompted.rememberDirectory);
    return 'saved';
  } catch (error) {
    logger.error('[Model3dDownload] parts zip failed', { error });
    return 'failed';
  }
}
