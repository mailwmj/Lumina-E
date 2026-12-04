import { loadImage } from '@/commands/image';

const GLB_MAGIC = 0x46546c67; // "glTF"
const JSON_CHUNK_TYPE = 0x4e4f534a; // "JSON"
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

function parseGlbJson(bytes: Uint8Array): GltfJson {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Model3dExternalAssetError();
  }
  const chunkLength = view.getUint32(12, true);
  const chunkType = view.getUint32(16, true);
  if (chunkType !== JSON_CHUNK_TYPE || chunkLength === 0 || 20 + chunkLength > bytes.byteLength) {
    throw new Model3dExternalAssetError();
  }
  const jsonBytes = bytes.subarray(20, 20 + chunkLength);
  return JSON.parse(decodeUtf8(jsonBytes)) as GltfJson;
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

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Reads model bytes from the local file via the existing local image/file read command. */
export async function readModel3dBytes(path: string): Promise<ArrayBuffer> {
  const dataUrl = await loadImage(path);
  const separator = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || separator < 0) {
    throw new Model3dExternalAssetError();
  }
  const bytes = decodeBase64(dataUrl.slice(separator + 1));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
