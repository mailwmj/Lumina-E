import { convertFileSrc } from '@tauri-apps/api/core';

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const JSON_CHUNK_TYPE = 0x4e4f534a; // "JSON"
const BIN_CHUNK_TYPE = 0x004e4942; // "BIN\0"
/** Local asset protocol the app already uses for files (see `resolveImageDisplayUrl`). */
const LOCAL_ASSET_URL_PREFIXES = ['asset://localhost/', 'http://asset.localhost/', 'https://asset.localhost/'];
const REMOTE_MODEL_PATH_PATTERN = /^(?:https?|data|blob|tauri|file):/i;
/** Thrown when a model references a resource that is not embedded in the file. */
export class Model3dExternalAssetError extends Error {
  constructor() {
    super('Model references an external asset');
    this.name = 'Model3dExternalAssetError';
  }
}

interface GltfJson {
  images?: Array<{ uri?: unknown }>;
  buffers?: Array<{ uri?: unknown }>;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * Strict GLB layout: magic, version 2, declared total length, then exactly one JSON
 * chunk followed by at most one BIN chunk. Anything else could hide a second JSON
 * chunk that the loader would read instead of the one validated here.
 */
function parseGlbJson(bytes: Uint8Array): GltfJson {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Model3dExternalAssetError();
  }
  if (view.getUint32(4, true) !== GLB_VERSION) throw new Model3dExternalAssetError();
  if (view.getUint32(8, true) !== bytes.byteLength) throw new Model3dExternalAssetError();

  const jsonChunkLength = view.getUint32(12, true);
  const jsonChunkType = view.getUint32(16, true);
  if (jsonChunkType !== JSON_CHUNK_TYPE || jsonChunkLength === 0 || jsonChunkLength % 4 !== 0) {
    throw new Model3dExternalAssetError();
  }
  const jsonEnd = 20 + jsonChunkLength;
  if (jsonEnd > bytes.byteLength) throw new Model3dExternalAssetError();
  const json = JSON.parse(decodeUtf8(bytes.subarray(20, jsonEnd))) as GltfJson;
  if (jsonEnd === bytes.byteLength) return json;

  // Only an optional BIN chunk may follow, and it must end the file.
  if (bytes.byteLength - jsonEnd < 8) throw new Model3dExternalAssetError();
  const binChunkLength = view.getUint32(jsonEnd, true);
  const binChunkType = view.getUint32(jsonEnd + 4, true);
  if (binChunkType !== BIN_CHUNK_TYPE || binChunkLength % 4 !== 0) throw new Model3dExternalAssetError();
  if (jsonEnd + 8 + binChunkLength !== bytes.byteLength) throw new Model3dExternalAssetError();
  return json;
}

function parseGltfJson(bytes: Uint8Array): GltfJson {
  return JSON.parse(decodeUtf8(bytes)) as GltfJson;
}

function readModelJson(bytes: Uint8Array): GltfJson {
  if (bytes.byteLength >= 4 && new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === GLB_MAGIC) {
    return parseGlbJson(bytes);
  }
  return parseGltfJson(bytes);
}

const isEmbeddedUri = (uri: unknown): boolean =>
  typeof uri !== 'string' || uri.trim().toLowerCase().startsWith('data:');

/**
 * Rejects models that reference external images/buffers. Only `data:` URIs (or
 * GLB-embedded bufferViews, which have no uri at all) may be loaded, so the loader
 * never issues a network request for a model resource.
 */
export function assertEmbeddedModel3dAssets(bytes: Uint8Array): void {
  let json: GltfJson;
  try {
    json = readModelJson(bytes);
  } catch (error) {
    if (error instanceof Model3dExternalAssetError) throw error;
    throw new Model3dExternalAssetError();
  }
  const external = [...(json.images ?? []), ...(json.buffers ?? [])]
    .some((entry) => !isEmbeddedUri(entry?.uri));
  if (external) throw new Model3dExternalAssetError();
}

/** Local asset URL for a model path; only filesystem paths are accepted. */
export function resolveModel3dAssetUrl(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || REMOTE_MODEL_PATH_PATTERN.test(trimmed)) {
    throw new Model3dExternalAssetError();
  }
  const url = convertFileSrc(trimmed);
  if (!LOCAL_ASSET_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    throw new Model3dExternalAssetError();
  }
  return url;
}

/**
 * Reads model bytes from the local asset protocol. The base64 image command is not
 * used: base64 of a large GLB would multiply the memory needed on the Rust side.
 */
export async function readModel3dBytes(path: string): Promise<ArrayBuffer> {
  const response = await fetch(resolveModel3dAssetUrl(path));
  if (!response.ok) {
    throw new Error('model read failed');
  }
  return await response.arrayBuffer();
}
