/**
 * Shared helpers for the TokenHub 3D spike (S0).
 *
 * Safety rules enforced here (see ../../AGENTS.md 白标隔离红线):
 *  - The API key is only ever read from `.env.spike` and only sent to TOKENHUB_BASE
 *    under /v1/api/3d/*. It is masked as `sk-****` in every record, log and error.
 *  - Every recorded request body truncates base64 payloads.
 *  - `assertNoKeyLeak()` re-scans the produced records before a script exits.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SPIKE_DIR, '..', '..');
export const ASSETS_DIR = path.join(SPIKE_DIR, 'assets');
export const OUT_DIR = path.join(SPIKE_DIR, 'out');
export const RECORDS_DIR = path.join(OUT_DIR, 'records');

export const MASK = 'sk-****';

// ---------------------------------------------------------------- env / auth

function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function loadEnv() {
  const file = path.join(REPO_ROOT, '.env.spike');
  if (!fs.existsSync(file)) {
    throw new Error(`missing ${path.relative(REPO_ROOT, file)} (TOKENHUB_API_KEY / TOKENHUB_BASE)`);
  }
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

const env = loadEnv();

export const API_KEY = env.TOKENHUB_API_KEY || '';
export const BASE = (env.TOKENHUB_BASE || 'https://tokenhub.tencentmaas.com').replace(/\/+$/, '');

if (!API_KEY) throw new Error('.env.spike has no TOKENHUB_API_KEY');

export const ENDPOINTS = {
  submit: `${BASE}/v1/api/3d/submit`,
  query: `${BASE}/v1/api/3d/query`,
  // 多媒体工具：AI 抠图（异步，GET 轮询）
  cutout: `${BASE}/v1/wand/tool/image-cutout`,
  cutoutTask: (id) => `${BASE}/v1/wand/tool/image-cutout/tasks/${encodeURIComponent(id)}`,
};

export const MODELS = {
  hy36: 'hy-3d-3.6',
  component: 'hy-3d-component',
  format: 'hy-3d-format',
};

// Credit price list, from docs (cloud.tencent.com/document/product/1823/130055).
export const PRICES = {
  'hy-3d-3.6/geometry-single': 25,
  'hy-3d-3.6/geometry-multi': 45,
  'hy-3d-3.6/normal-single': 55,
  'hy-3d-3.6/normal-multi': 75,
  'hy-3d-component/default': 30,
  'hy-3d-component/post-process-extra': 20,
  'hy-3d-format/default': 5,
};

// ------------------------------------------------------------- redaction I/O

export function redact(value) {
  if (typeof value === 'string') return value.split(API_KEY).join(MASK);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v);
    return out;
  }
  return value;
}

const B64_LIKE = /^[A-Za-z0-9+/=\r\n]{200,}$/;

/** Deep-clone a request body, truncating long (base64) fields for the record. */
export function summarizeBody(body, { head = 64 } = {}) {
  const walk = (v, key) => {
    if (typeof v === 'string') {
      if (/base64/i.test(key || '') || B64_LIKE.test(v) || v.length > 512) {
        return `${v.slice(0, head)}…<len=${v.length}>`;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val, k);
      return out;
    }
    return v;
  };
  return redact(walk(body, ''));
}

function ensureDirs() {
  fs.mkdirSync(RECORDS_DIR, { recursive: true });
}

function slug(s) {
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

export function writeJson(file, data) {
  ensureDirs();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(redact(data), null, 2)}\n`);
  return file;
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Persist one step record: out/records/<NN>-<label>.json and echo a 1-line summary. */
export function record(step, label, data) {
  const file = path.join(RECORDS_DIR, `${slug(step)}-${slug(label)}.json`);
  writeJson(file, { step, label, at: new Date().toISOString(), ...data });
  const status = data.http_status ?? data.status;
  console.log(`[record] ${path.relative(REPO_ROOT, file)}` + (status !== undefined ? ` (${status})` : ''));
  return file;
}

// ------------------------------------------------------------- cost tracking

const COST_FILE = () => path.join(OUT_DIR, 'costs.json');

export function charge(step, line, credits, note) {
  ensureDirs();
  const file = COST_FILE();
  const all = fs.existsSync(file) ? readJson(file) : [];
  all.push({ step, line, credits, note, at: new Date().toISOString() });
  writeJson(file, all);
  const total = all.reduce((a, b) => a + (b.credits || 0), 0);
  console.log(`[cost] +${credits} (${line}) → total ${total}`);
  return total;
}

export function costTotal() {
  const file = COST_FILE();
  if (!fs.existsSync(file)) return { total: 0, lines: [] };
  const lines = readJson(file);
  return { total: lines.reduce((a, b) => a + (b.credits || 0), 0), lines };
}

// ------------------------------------------------------------------ HTTP API

async function postJson(url, body, { token = API_KEY, timeoutMs = 180_000, extraHeaders = {} } = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error page */
  }
  return {
    http_status: res.status,
    ok: res.ok,
    headers: {
      'retry-after': res.headers.get('retry-after'),
      'retry-after-ms': res.headers.get('retry-after-ms'),
      'x-request-id': res.headers.get('x-request-id'),
      'x-ratelimit-limit-requests': res.headers.get('x-ratelimit-limit-requests'),
      'x-ratelimit-remaining-requests': res.headers.get('x-ratelimit-remaining-requests'),
      'content-type': res.headers.get('content-type'),
    },
    json,
    body_text: redact(text.length > 8000 ? `${text.slice(0, 8000)}…<truncated len=${text.length}>` : text),
  };
}

/**
 * POST /v1/api/3d/submit and record: request (base64 truncated), HTTP status,
 * full response, elapsed ms.
 */
export async function submit(step, label, body, { token, note, timeoutMs } = {}) {
  const started = Date.now();
  const res = await postJson(ENDPOINTS.submit, body, { token, timeoutMs });
  const elapsed_ms = Date.now() - started;
  record(step, label, {
    note,
    request: summarizeBody(body),
    http_status: res.http_status,
    response_headers: res.headers,
    response: res.json,
    response_text: res.json ? undefined : res.body_text,
    elapsed_ms,
  });
  return { ...res, elapsed_ms };
}

/**
 * Whether a submit response actually created a job.
 * NOTE (measured): parameter validation failures still return HTTP 200 with
 * `{"id":"","status":"failed","error":{...}}` — so HTTP status is not enough.
 */
export function isJobCreated(res) {
  const j = res?.json;
  return Boolean(j && j.id && !j.error && (j.status === 'queued' || j.status === 'in_progress' || j.status === 'completed'));
}

/** GET with Bearer, recorded through the same redaction path. */
async function getJson(url, { timeoutMs = 120_000 } = {}) {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${API_KEY}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return {
    http_status: res.status,
    ok: res.ok,
    headers: { 'retry-after': res.headers.get('retry-after'), 'x-request-id': res.headers.get('x-request-id') },
    json,
    body_text: redact(text.length > 8000 ? `${text.slice(0, 8000)}…<truncated len=${text.length}>` : text),
  };
}

/** Submit an AI cutout task (POST /v1/wand/tool/image-cutout). */
export async function submitCutout(step, label, body, { note } = {}) {
  const started = Date.now();
  const res = await postJson(ENDPOINTS.cutout, body, { timeoutMs: 180_000 });
  const elapsed_ms = Date.now() - started;
  record(step, label, {
    note,
    request: summarizeBody(body),
    http_status: res.http_status,
    response_headers: res.headers,
    response: res.json,
    response_text: res.json ? undefined : res.body_text,
    elapsed_ms,
  });
  return { ...res, elapsed_ms };
}

/** GET /v1/wand/tool/image-cutout/tasks/{id}, recorded. */
export async function queryCutout(step, label, taskId, { note } = {}) {
  const started = Date.now();
  const res = await getJson(ENDPOINTS.cutoutTask(taskId));
  const elapsed_ms = Date.now() - started;
  record(step, label, {
    note,
    request: { method: 'GET', path: `/v1/wand/tool/image-cutout/tasks/${taskId}` },
    http_status: res.http_status,
    response_headers: res.headers,
    response: res.json,
    response_text: res.json ? undefined : res.body_text,
    elapsed_ms,
  });
  return { ...res, elapsed_ms };
}

/** Poll a cutout task until completed/failed. */
export async function pollCutout(step, label, taskId, { intervalMs = 2_500, timeoutMs = 15 * 60_000 } = {}) {
  const started = Date.now();
  const attempts = [];
  let last = null;
  for (;;) {
    const t0 = Date.now();
    const res = await getJson(ENDPOINTS.cutoutTask(taskId));
    const status = res.json?.status ?? null;
    attempts.push({
      n: attempts.length + 1,
      at_ms: Date.now() - started,
      http_status: res.http_status,
      status,
      progress: res.json?.progress,
      duration_ms: Date.now() - t0,
      has_file_url: Boolean(res.json?.output?.file_url),
      error: res.json?.error ? redact(res.json.error) : undefined,
    });
    last = res;
    if (status === 'completed' || status === 'failed') break;
    if (res.http_status >= 400 && res.http_status !== 429) break;
    if (Date.now() - started > timeoutMs) {
      attempts.push({ n: attempts.length + 1, timeout: true, status });
      break;
    }
    await sleep(intervalMs);
  }
  const total_ms = Date.now() - started;
  record(step, `${label}-poll`, {
    note: `polling cutout task ${taskId}`,
    request: { method: 'GET', path: `/v1/wand/tool/image-cutout/tasks/${taskId}` },
    status: last?.json?.status,
    http_status: last?.http_status,
    poll_count: attempts.length,
    total_ms,
    attempts,
    final_response: last?.json,
  });
  return { ...last, attempts, total_ms, poll_count: attempts.length };
}

/** POST /v1/api/3d/query, recorded. */
export async function query(step, label, body, { note, timeoutMs } = {}) {
  const started = Date.now();
  const res = await postJson(ENDPOINTS.query, body, { timeoutMs });
  const elapsed_ms = Date.now() - started;
  record(step, label, {
    note,
    request: body,
    http_status: res.http_status,
    response_headers: res.headers,
    response: res.json,
    response_text: res.json ? undefined : res.body_text,
    elapsed_ms,
  });
  return { ...res, elapsed_ms };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll /v1/api/3d/query until a terminal status. Records every attempt into
 * one file: out/records/<step>-<label>-poll.json
 */
export async function poll(step, label, id, { model, intervalMs = 10_000, timeoutMs = 45 * 60_000 } = {}) {
  const started = Date.now();
  const attempts = [];
  let last = null;
  for (;;) {
    const t0 = Date.now();
    const res = await postJson(ENDPOINTS.query, { model, id });
    const status = res.json?.status ?? null;
    attempts.push({
      n: attempts.length + 1,
      at_ms: Date.now() - started,
      http_status: res.http_status,
      status,
      duration_ms: Date.now() - t0,
      data_files: Array.isArray(res.json?.data) ? res.json.data.length : undefined,
      error: res.json?.error ? redact(res.json.error) : undefined,
      retry_after: res.headers['retry-after'] || undefined,
    });
    last = res;
    if (status === 'completed' || status === 'failed') break;
    if (res.http_status === 429) {
      const ra = Number(res.headers['retry-after'] || 0);
      console.log(`[poll] 429 rate-limited, Retry-After=${ra || 'n/a'}s`);
      await sleep(ra > 0 ? ra * 1000 : intervalMs);
      continue;
    }
    if (res.http_status >= 400 && res.http_status !== 429) break;
    if (Date.now() - started > timeoutMs) {
      attempts.push({ n: attempts.length + 1, at_ms: Date.now() - started, timeout: true, status });
      break;
    }
    if (attempts.length === 1) console.log(`[poll] queued… (interval ${intervalMs / 1000}s)`);
    await sleep(intervalMs);
  }
  const total_ms = Date.now() - started;
  record(step, `${label}-poll`, {
    note: `polling ${id}`,
    request: { model, id },
    status: last?.json?.status,
    http_status: last?.http_status,
    poll_count: attempts.length,
    total_ms,
    attempts,
    final_response: last?.json,
  });
  return { ...last, attempts, total_ms, poll_count: attempts.length };
}

// ------------------------------------------------------------------ download

export function urlParts(url) {
  const u = new URL(url);
  return {
    host: u.host,
    pathname_head: u.pathname.split('/').slice(0, 3).join('/'),
    query_param_names: [...u.searchParams.keys()],
    query_param_count: [...u.searchParams.keys()].length,
    expires_like: [...u.searchParams.entries()]
      .filter(([, v]) => /^\d{9,11}(;\d{9,11})?$/.test(v))
      .map(([k]) => k),
  };
}

export async function download(url, dest, { timeoutMs = 300_000 } = {}) {
  const started = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`download ${res.status} ${res.statusText}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return {
    path: path.relative(REPO_ROOT, dest),
    bytes: buf.length,
    http_status: res.status,
    content_type: res.headers.get('content-type'),
    elapsed_ms: Date.now() - started,
  };
}

/** Sniff real container format from the first bytes (URLs lie). */
export function sniffFormat(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(64);
  fs.readSync(fd, head, 0, 64, 0);
  fs.closeSync(fd);
  if (head.slice(0, 4).toString('latin1') === 'glTF') return 'glb';
  if (head.slice(0, 4).toString('latin1') === 'PK\x03\x04') return 'zip';
  if (head.slice(0, 5).toString('latin1') === 'Kaydara' || head.slice(0, 21).toString('latin1').includes('Kaydara FBX')) return 'fbx(binary?)';
  if (head.slice(0, 8).toString('latin1').startsWith('; FBX') || head.slice(0, 3).toString('latin1') === '; F') return 'fbx(ascii)';
  if (head.slice(0, 4).toString('latin1') === 'ustar' || head.slice(257, 262).toString('latin1') === 'ustar') return 'tar';
  if (head.slice(0, 15).toString('latin1').startsWith('# Blender')) return 'blend';
  const ascii = head.slice(0, 32).toString('latin1');
  if (ascii.startsWith('solid ') || ascii.startsWith('{\\rtf')) return 'ascii?';
  return `unknown(${head.slice(0, 8).toString('hex')})`;
}

/** Extract a zip's central-directory listing without external deps. */
export function zipEntries(file) {
  const buf = fs.readFileSync(file);
  const entries = [];
  // local file headers: PK\x03\x04, name length at 26, extra length at 28
  for (let i = 0; i + 30 < buf.length; i++) {
    if (buf[i] !== 0x50 || buf[i + 1] !== 0x4b || buf[i + 2] !== 0x03 || buf[i + 3] !== 0x04) continue;
    const method = buf.readUInt16LE(i + 8);
    const compSize = buf.readUInt32LE(i + 18);
    const uncompSize = buf.readUInt32LE(i + 22);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nameLen).toString('utf8');
    if (!name || /[\x00-\x1f]/.test(name)) continue;
    entries.push({ name, method, compSize, uncompSize });
    i += 29 + nameLen + extraLen + Math.max(0, compSize) - 1;
  }
  return entries;
}

// -------------------------------------------------------------- GLB inspect

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;

/** Parse a .glb container and summarise its glTF structure. */
export function inspectGlb(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== GLB_MAGIC) {
    throw new Error('not a GLB (bad magic)');
  }
  const version = buf.readUInt32LE(4);
  const totalLength = buf.readUInt32LE(8);
  const chunks = [];
  let gltf = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    chunks.push({ type: type === CHUNK_JSON ? 'JSON' : `0x${type.toString(16)}`, length: len });
    if (type === CHUNK_JSON) {
      gltf = JSON.parse(buf.slice(off + 8, off + 8 + len).toString('utf8').trim());
    }
    off += 8 + len;
  }
  if (!gltf) throw new Error('GLB has no JSON chunk');

  const ext = (o) => Object.keys(o?.extensions ?? {});
  const images = (gltf.images ?? []).map((im) => ({
    mimeType: im.mimeType,
    uri_kind: im.uri ? (im.uri.startsWith('data:') ? `data-uri(${im.uri.slice(5, 30)})` : 'external') : 'bufferView',
    extensions: ext(im),
  }));
  const textures = (gltf.textures ?? []).map((t) => ({
    source: t.source,
    extensions: ext(t),
  }));
  const primitives = [];
  for (const [mi, mesh] of (gltf.meshes ?? []).entries()) {
    for (const [pi, p] of (mesh.primitives ?? []).entries()) {
      const idxCount = p.indices != null ? gltf.accessors?.[p.indices]?.count : undefined;
      const posCount = p.attributes?.POSITION != null ? gltf.accessors?.[p.attributes.POSITION]?.count : undefined;
      primitives.push({
        mesh: mi,
        mesh_name: mesh.name,
        prim: pi,
        mode: p.mode ?? 4,
        attributes: Object.keys(p.attributes ?? {}),
        material: p.material,
        indices: idxCount,
        vertices: posCount,
        triangles: idxCount != null ? Math.round(idxCount / 3) : posCount != null ? Math.round(posCount / 3) : undefined,
        extensions: ext(p),
      });
    }
  }
  const materials = (gltf.materials ?? []).map((m) => ({
    name: m.name,
    pbr: !!m.pbrMetallicRoughness,
    baseColorTexture: m.pbrMetallicRoughness?.baseColorTexture?.index ?? null,
    normalTexture: m.normalTexture?.index ?? null,
    occlusionTexture: m.occlusionTexture?.index ?? null,
    extensions: ext(m),
  }));

  const extensionsUsed = gltf.extensionsUsed ?? [];
  const extensionsRequired = gltf.extensionsRequired ?? [];
  return {
    version,
    declared_length: totalLength,
    actual_length: buf.length,
    chunks,
    generator: gltf.asset?.generator,
    asset_version: gltf.asset?.version,
    extensionsUsed,
    extensionsRequired,
    flags: {
      KHR_draco_mesh_compression: extensionsUsed.includes('KHR_draco_mesh_compression'),
      KHR_texture_basisu: extensionsUsed.includes('KHR_texture_basisu'),
      EXT_meshopt_compression: extensionsUsed.includes('EXT_meshopt_compression'),
      KHR_materials_pbrSpecularGlossiness: extensionsUsed.includes('KHR_materials_pbrSpecularGlossiness'),
      KHR_materials_unlit: extensionsUsed.includes('KHR_materials_unlit'),
    },
    counts: {
      scenes: gltf.scenes?.length ?? 0,
      nodes: gltf.nodes?.length ?? 0,
      meshes: gltf.meshes?.length ?? 0,
      primitives: primitives.length,
      materials: materials.length,
      textures: textures.length,
      images: images.length,
      samplers: gltf.samplers?.length ?? 0,
      skins: gltf.skins?.length ?? 0,
      animations: gltf.animations?.length ?? 0,
      accessors: gltf.accessors?.length ?? 0,
      bufferViews: gltf.bufferViews?.length ?? 0,
    },
    total_vertices: primitives.reduce((a, p) => a + (p.vertices ?? 0), 0),
    total_triangles: primitives.reduce((a, p) => a + (p.triangles ?? 0), 0),
    node_names: (gltf.nodes ?? []).map((n) => n.name).filter(Boolean).slice(0, 50),
    mesh_names: (gltf.meshes ?? []).map((m) => m.name).filter(Boolean),
    materials,
    images,
    textures,
    primitives: primitives.slice(0, 60),
  };
}

export function inspectGlbFile(file) {
  return { file: path.relative(REPO_ROOT, file), ...inspectGlb(fs.readFileSync(file)) };
}

// ------------------------------------------------------------------- assets

export function assetBase64(name = 'front.png') {
  return fs.readFileSync(path.join(ASSETS_DIR, name)).toString('base64');
}

export function assetInfo(name) {
  const file = path.join(ASSETS_DIR, name);
  return { name, bytes: fs.statSync(file).size };
}

/**
 * Public raw URL for a committed asset. Uses the commit SHA (not the branch
 * name) so that raw.githubusercontent.com resolves it unambiguously even
 * though the branch is `card/S0-3d-spike`.
 * Set SPIKE_ASSET_BASE to override (e.g. a CDN prefix).
 */
export function publicAssetUrl(name = 'front.png') {
  const base = process.env.SPIKE_ASSET_BASE;
  if (base) return `${base.replace(/\/+$/, '')}/${name}`;
  const sha = process.env.SPIKE_ASSET_SHA;
  if (!sha) {
    throw new Error(
      'set SPIKE_ASSET_SHA=<pushed commit sha> (or SPIKE_ASSET_BASE=<url prefix>) so image_url points at a public asset',
    );
  }
  return `https://raw.githubusercontent.com/mailwmj/Lumina-E/${sha}/spike/3d/assets/${name}`;
}

// ------------------------------------------------------------------ leak scan

/** Fail loudly if the API key leaked into any text record under out/. */
export function assertNoKeyLeak() {
  const hits = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'models') continue;
        walk(p);
      } else if (/\.(json|txt|md|log)$/.test(e.name)) {
        if (fs.readFileSync(p, 'utf8').includes(API_KEY)) hits.push(path.relative(REPO_ROOT, p));
      }
    }
  };
  walk(OUT_DIR);
  if (hits.length) throw new Error(`API KEY LEAKED into: ${hits.join(', ')}`);
  console.log('[leak-scan] ok — API key absent from out/ records');
}

/** Extract the two URLs / file list from a completed query response. */
export function dataFiles(json) {
  return Array.isArray(json?.data) ? json.data : [];
}

function basenameFromUrl(url) {
  try {
    const p = new URL(url).pathname;
    return decodeURIComponent(p.split('/').filter(Boolean).pop() || 'file.bin');
  } catch {
    return 'file.bin';
  }
}

/** Fetch an arbitrary result URL (pre-signed, no auth needed) into `dest`. */
export async function fetchTo(url, dest) {
  return download(url, dest);
}

/**
 * Download every `data[]` file (+ preview image) of a completed job into
 * out/<step>/models and inspect anything that is a .glb.
 */
export async function collectResults(step, json, { subdir = step, inspect = true } = {}) {
  const files = dataFiles(json);
  const dir = path.join(OUT_DIR, subdir, 'models');
  fs.mkdirSync(dir, { recursive: true });
  const collected = [];
  for (const [i, f] of files.entries()) {
    const entry = {
      index: i,
      type: f.type,
      has_preview_image_url: Boolean(f.preview_image_url),
      url_shape: f.url ? urlParts(f.url) : null,
    };
    try {
      entry.download = await download(f.url, path.join(dir, `${i}_${basenameFromUrl(f.url)}`));
      entry.download.container = sniffFormat(path.join(dir, `${i}_${basenameFromUrl(f.url)}`));
    } catch (e) {
      entry.download_error = redact(String(e.message || e));
    }
    if (f.preview_image_url) {
      try {
        const ext = (new URL(f.preview_image_url).pathname.match(/\.[a-z0-9]+$/i) || ['.png'])[0];
        entry.preview_download = await download(
          f.preview_image_url,
          path.join(OUT_DIR, subdir, 'previews', `preview_${i}${ext}`),
        );
        entry.preview_url_shape = urlParts(f.preview_image_url);
      } catch (e) {
        entry.preview_download_error = redact(String(e.message || e));
      }
    }
    if (inspect && entry.download && entry.download.container === 'glb') {
      try {
        entry.glb = inspectGlbFile(path.join(REPO_ROOT, entry.download.path));
        delete entry.glb.primitives;
      } catch (e) {
        entry.glb_error = String(e.message || e);
      }
    }
    if (entry.download && entry.download.container === 'zip') {
      try {
        entry.zip_entries = zipEntries(path.join(REPO_ROOT, entry.download.path));
      } catch (e) {
        entry.zip_error = String(e.message || e);
      }
    }
    collected.push(entry);
    console.log(
      `[file] data[${i}] type=${f.type} ${entry.download?.bytes ?? '?'}B container=${entry.download?.container ?? '?'}` +
        ` preview=${entry.has_preview_image_url}` +
        ` extensions=${entry.glb ? (entry.glb.extensionsUsed.join(',') || '-') : 'n/a'}`,
    );
  }
  return collected;
}
