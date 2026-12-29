import { recordRuntimeAction } from '@/lib/logger/runtimeEvents';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export const MANAGED_SESSION_CHANGED_EVENT = 'managed://session-changed';

export const MANAGED_ERROR_CODES = [
  'auth_expired',
  'account_disabled',
  'password_change_required',
  'control_plane_unavailable',
  'model_unavailable',
  'route_changed',
  'rate_limited',
  'quota_exceeded',
  'content_filtered',
  'invalid_input',
  'upstream_timeout',
  'upstream_error',
  'download_failed',
  'cancelled',
  'invalid_credentials',
  'enterprise_suspended',
  'enterprise_expired',
  'weak_password',
  'wrong_password',
  'input_too_large',
  'queue_full',
  'source_expired',
  'source_not_found',
  'input_unavailable',
  'unknown_timeout',
  'charged_failure',
  'result_unavailable',
  'upstream_rejected',
  'generation_failed',
  'upstream_failed',
  'upstream_unavailable',
  'job_not_found',
] as const;

export type ManagedErrorCode = (typeof MANAGED_ERROR_CODES)[number];

const MANAGED_ERROR_CODE_SET = new Set<string>(MANAGED_ERROR_CODES);

export interface ManagedError {
  code: ManagedErrorCode;
  retryable: boolean;
}

export type ModelCapability = 'image' | 'text' | 'model3d' | 'model3d_split' | 'image_matting' | 'video';

export type VideoInputMode = 'text' | 'reference' | 'frames';

export interface VideoRules {
  prompt_max?: number;
  short_seconds_max_images?: number;
  video_min_ms?: number;
  video_max_ms?: number;
  audio_min_ms?: number;
  audio_max_ms?: number;
  video_total_ms?: number;
  audio_total_ms?: number;
  media_total_ms?: number;
  video_total_lte_output?: boolean;
  audio_max_bytes?: number;
  reference_cost_warning?: boolean;
}

export interface PublicVideoOptions {
  rules?: VideoRules;
  modes: VideoInputMode[];
  aspect_ratios: string[];
  resolutions: string[];
  durations: number[];
  default_aspect_ratio: string;
  default_resolution: string;
  default_duration: number;
  max_images: number;
  max_videos: number;
  max_audios: number;
  max_total: number;
  min_images: number;
  reference_landscape_only: boolean;
  billing_unit: 'second' | 'video';
  sale_prices: Record<string, number>;
}

export type ImagePrices = Record<'generate' | 'edit', Record<string, number>>;

export interface PublicImageModelOptions {
  image_prices?: ImagePrices;
  aspect_ratios: string[];
  resolutions: string[];
  default_aspect_ratio?: string | null;
  default_resolution?: string | null;
  supports_transparent_background?: boolean;
}

/** Model3d parameters an upstream may not support; absent means all are supported. */
export type Model3dExtraParam = 'face_strict' | 'pbr' | 'seamless' | 'keep_lighting' | 'ao_strength';

export interface PublicModel3dFaceCount {
  min: number;
  max: number;
  default: number;
  /** Explicit face count tiers; absent means a free-range slider. */
  choices?: number[];
}

export interface PublicModel3dOptions {
  inputs: ('text' | 'image' | 'multiview')[];
  generate_types: ('textured' | 'geometry')[];
  face_count: PublicModel3dFaceCount;
  styles: string[];
  tex_resolutions: string[];
  tex_formats: string[];
  model_formats: string[];
  max_outputs: number;
  extra_params?: Model3dExtraParam[];
}

type NoImageOptions = Partial<Record<keyof PublicImageModelOptions, never>>;

export type PublicModelOptions =
  | (PublicVideoOptions & Partial<Record<'supports_transparent_background' | 'image_prices', never>>)
  | PublicImageModelOptions
  | (PublicModel3dOptions & NoImageOptions)
  | (Record<string, never> & NoImageOptions);

export interface LiveCatalog {
  mode: 'live';
  expiresAt: string;
  items: PublicModel[];
}

export interface PublicModel {
  quote_version?: string;
  public_model_id: string;
  display_name: string;
  capability: ModelCapability;
  sort_order: number;
  supports_edit?: boolean | null;
  max_reference_images?: number | null;
  supports_vision?: boolean | null;
  supports_tools?: boolean | null;
  reasoning_efforts?: string[] | null;
  options?: PublicModelOptions | null;
}

export interface PublicAccount {
  user_id: string;
  username: string;
  display_name: string;
  enterprise_name: string;
  must_change_password: boolean;
}

export interface PublicSession {
  account: PublicAccount;
}

export type SessionChangedReason =
  | 'logout'
  | 'expired'
  | 'disabled'
  | 'password_changed'
  | 'password_change_required';

export interface SessionChangedEvent {
  reason: SessionChangedReason;
}

export type AgentStreamEvent =
  | { type: 'head'; status: number; content_type: string }
  | { type: 'chunk'; text: string }
  | { type: 'end' }
  | { type: 'failed'; error: ManagedError };

export function extractManagedError(error: unknown): ManagedError | null {
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; retryable?: unknown };
    if (typeof candidate.code === 'string' && MANAGED_ERROR_CODE_SET.has(candidate.code)) {
      return {
        code: candidate.code as ManagedErrorCode,
        retryable: Boolean(candidate.retryable),
      };
    }
  }
  if (typeof error === 'string') {
    try {
      return extractManagedError(JSON.parse(error));
    } catch {
      return null;
    }
  }
  return null;
}

export async function managedLogin(username: string, password: string): Promise<PublicSession> {
  return await invoke<PublicSession>('managed_login', { username, password });
}

export async function managedRestore(): Promise<PublicSession | null> {
  return await invoke<PublicSession | null>('managed_restore');
}

export async function managedSession(): Promise<PublicSession | null> {
  return await invoke<PublicSession | null>('managed_session');
}

export async function managedLogout(): Promise<void> {
  await invoke<void>('managed_logout');
}

export async function managedChangePassword(
  currentPassword: string,
  newPassword: string
): Promise<PublicSession> {
  return await invoke<PublicSession>('managed_change_password', {
    currentPassword,
    newPassword,
  });
}

export async function managedCatalog(forceRefresh?: boolean): Promise<PublicModel[] | LiveCatalog> {
  return await invoke<PublicModel[] | LiveCatalog>('managed_catalog', { forceRefresh });
}

export async function agentChatStream(
  requestId: string,
  publicModelId: string,
  bodyJson: string,
  onEvent: Channel<AgentStreamEvent>
): Promise<void> {
  recordRuntimeAction('agent');
  await invoke<void>('agent_chat_stream', {
    requestId,
    publicModelId,
    bodyJson,
    onEvent,
  });
}

export async function agentChatCancel(requestId: string): Promise<void> {
  await invoke<void>('agent_chat_cancel', { requestId });
}

export async function listenManagedSessionChanged(
  cb: (event: SessionChangedEvent) => void
): Promise<() => void> {
  if (!isTauri()) {
    return () => undefined;
  }
  return await listen<SessionChangedEvent>(MANAGED_SESSION_CHANGED_EVENT, (event) => {
    cb(event.payload);
  });
}
