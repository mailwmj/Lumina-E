import { invoke } from '@tauri-apps/api/core';
import type { PublicJobRecovery } from './ai';
import type { ManagedError, VideoInputMode } from './managed';

export type View3d = 'front' | 'back' | 'left' | 'right' | 'left_front' | 'right_front' | 'top' | 'bottom';

export interface Model3dParams {
  generate_type: 'textured' | 'geometry';
  face_count: number;
  face_strict: boolean;
  pbr: boolean;
  tex_resolution: string;
  tex_format: string;
  seamless: boolean;
  keep_lighting: boolean;
  ao_strength: number;
  model_format: string;
}

interface RelaySubmission {
  public_model_id: string;
  project_id: string;
  client_request_id: string;
}

export interface SubmitVideoJobRequest extends RelaySubmission {
  prompt: string;
  images: string[];
  videos: string[];
  audios: string[];
  params: {
    mode: VideoInputMode;
    aspect_ratio: string;
    resolution: string;
    seconds: number;
  };
}

export function submitVideoJob(req: SubmitVideoJobRequest): Promise<PublicRelayJob> {
  return invoke('submit_video_job', { req });
}

export interface SubmitModel3dJobRequest extends RelaySubmission {
  prompt?: string;
  style?: string;
  views?: Partial<Record<View3d, string>>;
  params: Model3dParams;
}

export interface SubmitModel3dSplitJobRequest extends RelaySubmission {
  source_job_id: string;
}

export interface SubmitImageMattingJobRequest extends RelaySubmission {
  image_path: string;
}

export interface PublicRelayFile {
  role: 'model' | 'preview' | 'part' | 'image' | 'video';
  format: 'glb' | 'obj_zip' | 'fbx' | 'stl' | 'usdz' | 'png' | 'mp4';
  index: number | null;
  path: string;
}

export interface PublicRelayJob {
  job_id: string;
  task: 'model3d_generate' | 'model3d_split' | 'image_matting' | 'video_generate';
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  error: ManagedError | null;
  recovery: PublicJobRecovery | null;
  result: { files: PublicRelayFile[] } | null;
}

export type ExportDestination =
  | { kind: 'path'; path: string }
  | { kind: 'directory'; path: string; file_name: string };

export interface ExportModelFileRequest {
  source_path: string;
  destination: ExportDestination;
}

export interface ExportModelPartsZipRequest {
  part_paths: string[];
  destination: ExportDestination;
}

export function submitModel3dJob(req: SubmitModel3dJobRequest): Promise<PublicRelayJob> {
  return invoke('submit_model3d_job', { req });
}

export function submitModel3dSplitJob(req: SubmitModel3dSplitJobRequest): Promise<PublicRelayJob> {
  return invoke('submit_model3d_split_job', { req });
}

export function submitImageMattingJob(req: SubmitImageMattingJobRequest): Promise<PublicRelayJob> {
  return invoke('submit_image_matting_job', { req });
}

export function recoverVideoJob(projectId: string, clientRequestId: string): Promise<PublicRelayJob> {
  return invoke('recover_video_job', { projectId, clientRequestId });
}

export function getRelayJob(jobId: string): Promise<PublicRelayJob> {
  return invoke('get_relay_job', { jobId });
}

export function cancelRelayJob(jobId: string): Promise<void> {
  return invoke('cancel_relay_job', { jobId });
}

export function exportModelFile(req: ExportModelFileRequest): Promise<string> {
  return invoke('export_model_file', { req });
}

export function exportModelPartsZip(req: ExportModelPartsZipRequest): Promise<string> {
  return invoke('export_model_parts_zip', { req });
}
