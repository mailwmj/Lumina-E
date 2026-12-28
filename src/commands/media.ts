import { invoke, isTauri } from '@tauri-apps/api/core';

export const MEDIA_FILE_MAX_MB = 35;

function ensureTauriRuntime() {
  if (!isTauri()) {
    throw new Error('当前不是 Tauri 环境，请使用 `npm run tauri dev` 启动');
  }
}

export async function convertVideoToMp4(sourcePath: string, projectId: string): Promise<string> {
  ensureTauriRuntime();
  return await invoke('convert_video_to_mp4', { sourcePath, projectId });
}

export async function convertAudioToMp3(sourcePath: string, projectId: string): Promise<string> {
  ensureTauriRuntime();
  return await invoke('convert_audio_to_mp3', { sourcePath, projectId });
}

export async function persistMediaBytesToProject(
  bytes: Uint8Array,
  fileName: string,
  projectId: string,
  kind: 'videos' | 'audios',
): Promise<string> {
  ensureTauriRuntime();
  return await invoke('persist_media_bytes_to_project', {
    bytes: Array.from(bytes),
    fileName,
    projectId,
    kind,
  });
}

export async function importVideoReference(
  source: string | File,
  projectId: string,
  kind: 'videos' | 'audios',
): Promise<string> {
  ensureTauriRuntime();
  if (typeof source === 'string') {
    return invoke('import_video_reference', { sourcePath: source, projectId, kind });
  }
  if (source.size > MEDIA_FILE_MAX_MB * 1024 * 1024) throw new RangeError(`Video reference exceeds ${MEDIA_FILE_MAX_MB} MiB`);
  return invoke('import_video_reference_bytes', new Uint8Array(await source.arrayBuffer()), {
    headers: { 'x-project-id': projectId, 'x-kind': kind },
  });
}
