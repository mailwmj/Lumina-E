import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Model3dResultNodeData } from '@/features/canvas/domain/canvasNodes';
import { useSettingsStore } from '@/stores/settingsStore';
import {
  downloadModel3dFile,
  downloadModel3dPartsZip,
  formatModel3dDownloadLabel,
  listModel3dDownloadOptions,
  resolveModel3dDefaultFormat,
  resolveModel3dDownloadFileName,
  resolveModel3dFileStem,
  resolveModel3dPartFileName,
  resolveModel3dPartsZipFileName,
} from './model3dDownload';

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  saveDialog: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauriMocks.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: tauriMocks.saveDialog }));

vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: async () => '/home/downloads',
  join: async (...parts: string[]) => parts.join('/'),
  dirname: async (value: string) => value.split('/').slice(0, -1).join('/') || '/',
}));

function resultData(overrides: Partial<Model3dResultNodeData> = {}): Model3dResultNodeData {
  return {
    displayName: '3D 结果',
    resultKind: 'model',
    previewImageUrl: null,
    modelUrl: '/projects/p1/outputs/models/model-a7f2c1.glb',
    extraFiles: [],
    parts: null,
    requestedModelFormat: 'glb',
    faceCount: 500000,
    relayJobId: 'relay-1',
    completedAt: 1,
    isGenerating: false,
    generationStartedAt: null,
    generationError: null,
    generationErrorCode: null,
    generationErrorRetryable: null,
    generationRecoveryState: null,
    ...overrides,
  };
}

describe('model3d download', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tauriMocks.invoke.mockReset();
    tauriMocks.saveDialog.mockReset();
    tauriMocks.fetch.mockReset();
    vi.stubGlobal('fetch', tauriMocks.fetch);
    useSettingsStore.setState({ lastDownloadDirectory: null, downloadPresetPaths: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists only the formats that exist and defaults to the requested one', () => {
    const data = resultData({
      requestedModelFormat: 'fbx',
      extraFiles: [
        { format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' },
        { format: 'obj_zip', path: '/projects/p1/outputs/models/model-a7f2c1-obj.zip' },
      ],
    });
    expect(listModel3dDownloadOptions(data)).toEqual([
      { format: 'glb', path: '/projects/p1/outputs/models/model-a7f2c1.glb' },
      { format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' },
      { format: 'obj_zip', path: '/projects/p1/outputs/models/model-a7f2c1-obj.zip' },
    ]);
    expect(resolveModel3dDefaultFormat(data)).toBe('fbx');
    expect(formatModel3dDownloadLabel('obj_zip')).toBe('OBJ');

    expect(listModel3dDownloadOptions(resultData())).toEqual([
      { format: 'glb', path: '/projects/p1/outputs/models/model-a7f2c1.glb' },
    ]);
    expect(resolveModel3dDefaultFormat(resultData())).toBe('glb');
    expect(listModel3dDownloadOptions(resultData({ modelUrl: null, extraFiles: [] }))).toEqual([]);
    expect(resolveModel3dDefaultFormat(resultData({ modelUrl: null, extraFiles: [] }))).toBeNull();
  });

  it('derives white-label file names from the node id only', () => {
    const stem = resolveModel3dFileStem('0f7a4c11-2222-3333-4444-555566667777');
    expect(stem).toBe('model-0f7a4c11');
    expect(resolveModel3dDownloadFileName('0f7a4c11-2222', 'fbx')).toBe('model-0f7a4c11.fbx');
    expect(resolveModel3dDownloadFileName('0f7a4c11-2222', 'obj_zip')).toBe('model-0f7a4c11.zip');
    expect(resolveModel3dPartsZipFileName('0f7a4c11-2222')).toBe('model-0f7a4c11-parts.zip');
    expect(resolveModel3dPartFileName('0f7a4c11', { index: 1, path: '/p2.glb' })).toBe('model-0f7a4c11-part-2.glb');
    for (const name of [stem, resolveModel3dPartsZipFileName('0f7a4c11')]) {
      expect(name).not.toMatch(/hy-3d|hunyuan|tencent|tokenhub|myqcloud/i);
    }
  });

  it('saves a single file through the save dialog without touching the network', async () => {
    tauriMocks.saveDialog.mockResolvedValueOnce('/home/export/model-0f7a4c11.glb');
    tauriMocks.invoke.mockResolvedValueOnce('/home/export/model-0f7a4c11.glb');

    const result = await downloadModel3dFile({
      nodeId: '0f7a4c11-2222',
      path: '/projects/p1/outputs/models/model-a7f2c1.glb',
      format: 'glb',
    });

    expect(result).toBe('saved');
    expect(tauriMocks.saveDialog).toHaveBeenCalledWith(expect.objectContaining({
      defaultPath: '/home/downloads/model-0f7a4c11.glb',
      filters: [{ name: 'GLB', extensions: ['glb'] }],
    }));
    expect(tauriMocks.invoke).toHaveBeenCalledWith('export_model_file', {
      req: {
        source_path: '/projects/p1/outputs/models/model-a7f2c1.glb',
        destination: { kind: 'path', path: '/home/export/model-0f7a4c11.glb' },
      },
    });
    expect(tauriMocks.fetch).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().lastDownloadDirectory).toBe('/home/export');
  });

  it('exports straight into a preset directory, and reports a cancelled dialog', async () => {
    tauriMocks.invoke.mockResolvedValueOnce('/preset/model-0f7a4c11.fbx');
    await expect(downloadModel3dFile({
      nodeId: '0f7a4c11',
      path: '/projects/p1/outputs/models/model-a7f2c1.fbx',
      format: 'fbx',
      targetDir: '/preset',
    })).resolves.toBe('saved');
    expect(tauriMocks.invoke).toHaveBeenCalledWith('export_model_file', {
      req: {
        source_path: '/projects/p1/outputs/models/model-a7f2c1.fbx',
        destination: { kind: 'directory', path: '/preset', file_name: 'model-0f7a4c11.fbx' },
      },
    });
    expect(tauriMocks.saveDialog).not.toHaveBeenCalled();

    tauriMocks.saveDialog.mockResolvedValueOnce(null);
    await expect(downloadModel3dFile({
      nodeId: '0f7a4c11',
      path: '/projects/p1/outputs/models/model-a7f2c1.glb',
      format: 'glb',
    })).resolves.toBe('cancelled');
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('zips every part for split results', async () => {
    tauriMocks.invoke.mockResolvedValueOnce('/preset/model-0f7a4c11-parts.zip');
    const result = await downloadModel3dPartsZip({
      nodeId: '0f7a4c11',
      partPaths: ['/projects/p1/outputs/models/part-1.glb', '/projects/p1/outputs/models/part-2.glb'],
      targetDir: '/preset',
    });

    expect(result).toBe('saved');
    expect(tauriMocks.invoke).toHaveBeenCalledWith('export_model_parts_zip', {
      req: {
        part_paths: ['/projects/p1/outputs/models/part-1.glb', '/projects/p1/outputs/models/part-2.glb'],
        destination: { kind: 'directory', path: '/preset', file_name: 'model-0f7a4c11-parts.zip' },
      },
    });
    expect(tauriMocks.fetch).not.toHaveBeenCalled();

    await expect(downloadModel3dPartsZip({ nodeId: 'x', partPaths: [], targetDir: '/preset' })).resolves.toBe('failed');
  });

  it('derives the format from the stored file when only an FBX came back', () => {
    const onlyFbx = resultData({
      modelUrl: '/projects/p1/outputs/models/model-a7f2c1.fbx',
      extraFiles: [],
      requestedModelFormat: 'glb',
    });
    expect(listModel3dDownloadOptions(onlyFbx)).toEqual([
      { format: 'fbx', path: '/projects/p1/outputs/models/model-a7f2c1.fbx' },
    ]);
    expect(resolveModel3dDefaultFormat(onlyFbx)).toBe('fbx');
    expect(resolveModel3dDownloadFileName('0f7a4c11', 'fbx')).toBe('model-0f7a4c11.fbx');
  });

  it('labels the parts zip as ZIP and leaves the last directory untouched when the copy fails', async () => {
    tauriMocks.invoke.mockRejectedValueOnce(new Error('copy failed'));
    useSettingsStore.setState({ lastDownloadDirectory: '/previous' });
    tauriMocks.saveDialog.mockResolvedValueOnce('/chosen/model-0f7a4c11-parts.zip');

    await expect(downloadModel3dPartsZip({
      nodeId: '0f7a4c11',
      partPaths: ['/projects/p1/outputs/models/part-1.glb'],
    })).resolves.toBe('failed');

    expect(tauriMocks.saveDialog).toHaveBeenCalledWith(expect.objectContaining({
      filters: [{ name: 'ZIP', extensions: ['zip'] }],
    }));
    expect(useSettingsStore.getState().lastDownloadDirectory).toBe('/previous');
  });
});
