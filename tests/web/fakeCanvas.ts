import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import { z } from 'zod';
import sizeOf from 'buffer-image-size';
import type { Frame, Route } from 'playwright-core';
import type { PublicModel } from '../../src/commands/managed';
import type { ProjectRecord } from '../../src/commands/projectState';

const nonempty = z.string().min(1);
const json = z.string().refine(text => {
  try { JSON.parse(text); return true; }
  catch (error) { if (error instanceof SyntaxError) return false; throw error; }
});
const saveSchema = z.strictObject({
  baseRevision: z.int().positive().nullable(), name: nonempty, nodeCount: z.int32().nonnegative(),
  thumbnailUrl: z.string().nullable(), nodesJson: json, edgesJson: json, viewportJson: json, historyJson: json,
});
const patchSchema = z.union([z.strictObject({ name: nonempty }), z.strictObject({ viewportJson: json })]);
const base = { clientRequestId: z.uuid(), projectId: z.uuid(), modelId: nonempty, prompt: nonempty,
  aspectRatio: nonempty, resolution: nonempty };
const ids = z.array(z.uuid());
const jobSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('image'), referenceAssetIds: ids, transparentBackground: z.boolean() }),
  z.strictObject({ ...base, kind: z.literal('video'), mode: z.enum(['text', 'reference', 'frames']),
    seconds: z.int().positive(), imageAssetIds: ids, videoAssetIds: ids, audioAssetIds: ids }),
]);
const liveRequest = jobSchema.options[0].extend({ expectedUnitPrice: z.int().positive() });
const models = [
  { public_model_id: 'mock-image', capability: 'image', display_name: '模拟图片模型', sort_order: 1,
    supports_edit: true, max_reference_images: 4, options: {
      aspect_ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'], resolutions: ['1K', '2K'], default_aspect_ratio: '1:1', default_resolution: '1K',
      supports_transparent_background: true, image_prices: { generate: { '1K': 0, '2K': 0 }, edit: { '1K': 0, '2K': 0 } },
    } },
  { public_model_id: 'mock-video', capability: 'video', display_name: '模拟视频模型', sort_order: 2,
    options: { modes: ['text', 'reference', 'frames'], aspect_ratios: ['16:9', '9:16', '1:1'], resolutions: ['720p', '1080p'],
      durations: [5, 10], default_duration: 5, default_resolution: '720p', default_aspect_ratio: '16:9',
      max_images: 4, max_videos: 2, max_audios: 2, max_total: 6, min_images: 0, reference_landscape_only: false,
      billing_unit: 'second', sale_prices: { '720p': 0, '1080p': 0 }, rules: { video_max_ms: 15000 } } },
] satisfies PublicModel[];

type Project = ProjectRecord & { revision: number };
type Kind = 'image' | 'audio' | 'video';
interface Asset {
  bytes: Buffer;
  projects: Set<string>;
  info: { id: string; kind: Kind; mime: string; sizeBytes: number; width: number | null; height: number | null; hasAlpha: boolean | null };
}
interface Job {
  rendered?: Promise<void>;
  input: z.infer<typeof jobSchema> | z.infer<typeof liveRequest>;
  due: number;
  result: { id: string; clientRequestId: string; kind: 'image' | 'video'; status: string;
    phase?: string | null; billing?: string; amountMicros?: string | null;
    error: { code: string; retryable: boolean } | null;
    output: { assetId: string; mime: string; width: number | null; height: number | null } | null };
}
interface Fault {
  delayMs?: number;
  disconnect?: boolean;
  loseResponse?: boolean;
  status?: number;
  code?: string;
  message?: string;
  wait?: () => Promise<void>;
}

const codes: Record<number, string> = {
  401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'version_conflict',
  413: 'payload_too_large', 422: 'validation_failed',
};
function fail(status: number, code = codes[status] ?? 'unavailable', message = 'Fake API error') {
  return Response.json({ code, message }, { status });
}
const empty = () => new Response(null, { status: 204 });

function generatedPng(input: Extract<Job['input'], { kind: 'image' }>) {
  const [w, h] = input.aspectRatio.split(':').map(Number);
  const scale = parseInt(input.resolution) * 1024 / Math.max(w, h);
  const width = Math.round(w * scale);
  const height = Math.round(h * scale);
  const chunk = (type: string, data: Buffer) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    bytes.writeUInt32BE(data.length);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = input.transparentBackground ? 6 : 2;
  const pixel = Buffer.from(input.clientRequestId.replaceAll('-', '').slice(0, 6), 'hex');
  const row = Buffer.alloc(width * (input.transparentBackground ? 4 : 3) + 1);
  row.fill(input.transparentBackground ? Buffer.concat([pixel, Buffer.from([192])]) : pixel, 1);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(row.length * height, row))), chunk('IEND', Buffer.alloc(0))]);
}

function identify(bytes: Buffer) {
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && bytes.toString('ascii', 8, 12) !== 'qt  ') return 'video/mp4';
  if (bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 255 && (bytes[1] & 224) === 224)) return 'audio/mpeg';
  if (bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.readUInt8(0) === 137 && bytes.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216) return 'image/jpeg';
}

function content(asset: Asset, headers: Headers) {
  const { bytes, info } = asset;
  const responseHeaders = new Headers({ 'content-type': info.mime, 'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-cache', 'accept-ranges': 'bytes', etag: '"' + createHash('sha256').update(bytes).digest('hex') + '"' });
  if (headers.get('if-none-match') === responseHeaders.get('etag')) return new Response(null, { status: 304, headers: responseHeaders });
  const range = headers.get('range');
  if (!range) return new Response(new Uint8Array(bytes), { headers: responseHeaders });
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
  if (!match || start > end) {
    responseHeaders.set('content-range', 'bytes */' + bytes.length);
    return new Response(null, { status: 416, headers: responseHeaders });
  }
  responseHeaders.set('content-range', `bytes ${start}-${end}/${bytes.length}`);
  return new Response(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers: responseHeaders });
}

export class FakeCanvas {
  live = false;
  outputRatio?: string;
  livePhase = 'generating';
  manual = false;
  fetching(id: string) {
    const job = this.data.jobs.get(id)!;
    this.settleCancellation(id, true);
    job.result.phase = 'fetching';
  }
  get jobIds() { return [...this.data.jobs.keys()]; }
  liveModels = ['studio-art', 'studio-basic'].map((id, index) => ({
    public_model_id: id, capability: 'image' as const, display_name: index ? '标准绘图' : '创意绘图',
    quote_version: 'v1', sort_order: 2 - index, supports_edit: !index, max_reference_images: index ? 0 : 2,
    options: {
      aspect_ratios: ['1:1', '5:4', '3:4'], default_aspect_ratio: '1:1', default_resolution: '2K',
      resolutions: index ? ['2K'] : ['1K', '2K', '4K'], supports_transparent_background: !index,
      image_prices: {
        generate: (index ? { '2K': 1500 } : { '1K': 2000, '2K': 3000, '4K': 3000 }) as Record<string, number>,
        edit: (index ? {} : { '2K': 3500, '4K': 3501 }) as Record<string, number>,
      },
    },
  }));
  get catalog() {
    return this.live ? { mode: 'live', expiresAt: new Date(Date.now() + 60000).toISOString(), items: this.liveModels }
      : { items: models };
  }
  session = { user: { id: 'alice', account: 'alice', name: '甲' }, organization: { id: 'studio', name: '设计部' }, role: 'artist', canvas: true };
  get actor() { return this.session.organization.id + ':' + this.session.user.id; }
  get jobCount() { return this.data.jobs.size; }
  requests: Request[] = [];
  private faults: { key: string; fault: Fault }[] = [];
  private owners = new Map<string, { projects: Map<string, Project>; assets: Map<string, Asset>; jobs: Map<string, Job> }>();
  private get data() {
    if (!this.owners.has(this.actor)) this.owners.set(this.actor, { projects: new Map(), assets: new Map(), jobs: new Map() });
    return this.owners.get(this.actor)!;
  }

  next(key: string, fault: Fault) { this.faults.push({ key, fault }); }

  hold(key: string, fault: Fault = {}) {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    this.next(key, { ...fault, wait: () => { start(); return waiting; } });
    return { started, release };
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input instanceof Request ? input : new URL(input, 'http://localhost'), init);
    this.requests.push(req.clone());
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api\/canvas/, '');
    const key = req.method + ' ' + path;
    const index = this.faults.findIndex(item => item.key === key || item.key === key + url.search
      || (item.key.endsWith('/*') && key.startsWith(item.key.slice(0, -1))));
    const fault = index < 0 ? undefined : this.faults.splice(index, 1)[0].fault;
    if (fault?.wait || fault?.delayMs) {
      await Promise.race([fault.wait?.() ?? new Promise(resolve => setTimeout(resolve, fault.delayMs)),
        new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true }))]);
    }
    if (fault?.disconnect) throw new TypeError('Disconnected');
    if (fault?.status) return fail(fault.status, fault.code, fault.message);
    if (path === '/api/auth/session') return Response.json(this.session);
    if (!this.session.canvas) return fail(404);
    const actor = req.headers.get('x-canvas-actor');
    if (actor !== this.actor && (actor !== null || !/^\/assets\/[^/]+\/(content|preview)$/.test(path))) return fail(401);
    const response = await this.handle(req, path, url.searchParams);
    if (fault?.loseResponse) throw new TypeError('Response lost');
    return response;
  };

  // Use the test page's browser codecs for full-fidelity browser checks.
  // Node-only store tests use the deterministic PNG and WebP fixtures.
  private async render(frame: Frame, asset: Asset, job?: Job) {
    const data = await frame.evaluate(async ({ src, info, prompt }) => {
      const image = await createImageBitmap(await (await fetch(src)).blob());
      const scale = prompt ? 1 : Math.min(1, 1024 / Math.max(image.width, image.height));
      const canvas = new OffscreenCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
      const ctx = canvas.getContext('2d', { alpha: Boolean(info.hasAlpha) })!;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      image.close();
      if (prompt) {
        ctx.font = 'bold 32px sans-serif';
        ctx.fillStyle = 'white';
        ctx.shadowColor = 'black';
        ctx.shadowBlur = 4;
        ctx.fillText('模拟图片 · 模拟图片模型', 32, 70);
        ctx.fillText(prompt.slice(0, 36), 32, 130, canvas.width - 64);
      }
      const blob = await canvas.convertToBlob({ type: prompt ? 'image/png' : 'image/webp' });
      const reader = new FileReader();
      return new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }, { src: 'data:' + asset.info.mime + ';base64,' + asset.bytes.toString('base64'), info: asset.info, prompt: job?.input.prompt });
    return Buffer.from(data, 'base64');
  }

  route = async (route: Route) => {
    const req = route.request();
    try {
      const path = new URL(req.url()).pathname;
      const { assets, jobs } = this.data;
      const res = await this.fetch(req.url(), { method: req.method(), headers: req.headers(), body: req.postDataBuffer() });
      let body = Buffer.from(await res.arrayBuffer());
      if (res.ok && path.endsWith('/preview')) {
        body = await this.render(req.frame(), assets.get(path.split('/').at(-2)!)!);
      }
      if (res.ok && path.startsWith('/api/canvas/jobs/')) {
        const job = jobs.get(JSON.parse(body.toString()).id);
        if (job?.result.kind === 'image' && job.result.output && !job.rendered) {
          const asset = assets.get(job.result.output.assetId)!;
          job.rendered = this.render(req.frame(), asset, job).then(bytes => {
            asset.bytes = bytes;
            asset.info.sizeBytes = bytes.length;
          });
        }
        await job?.rendered;
      }
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
    } catch (error) {
      if (!(error instanceof TypeError && ['Disconnected', 'Response lost'].includes(error.message))) throw error;
      await route.abort('failed');
    }
  };

  private addAsset(project: string, bytes: Buffer, kind: Kind, mime: string) {
    const id = crypto.randomUUID();
    const dimensions = kind === 'image' ? sizeOf(bytes) : null;
    const hasAlpha = kind !== 'image' ? null : mime === 'image/png' ? [4, 6].includes(bytes[25]) || bytes.includes('tRNS')
      : mime === 'image/webp' && (bytes.includes('ALPH') || (bytes.includes('VP8L') && Boolean(bytes[24] & 16)));
    const info = { id, kind, mime, sizeBytes: bytes.length, width: dimensions?.width ?? null, height: dimensions?.height ?? null, hasAlpha };
    this.data.assets.set(id, { projects: new Set([project]), bytes, info });
    return info;
  }

  private async handle(req: Request, path: string, query: URLSearchParams) {
    const { projects, assets, jobs } = this.data;
    const [, resource, id, part, assetId] = path.split('/');
    const method = req.method;
    if (path === '/models') return Response.json(this.catalog);
    if (resource === 'jobs') {
      if (method === 'POST' && !id) {
        const parsed = (this.live ? liveRequest : jobSchema).safeParse(await req.json());
        return parsed.success ? this.submit(parsed.data) : fail(422);
      }
      if (id === 'by-request') {
        if (method !== 'GET' || assetId || [...query.keys()].some(key => key !== 'kind' && key !== 'projectId')) return fail(404);
      } else if (assetId || !(method === 'GET' && !part || method === 'POST' && part === 'cancel')) {
        return fail(404);
      }
      const job = id === 'by-request'
        ? [...jobs.values()].find(j => j.input.clientRequestId === part && j.input.projectId === query.get('projectId') && j.input.kind === query.get('kind'))
        : jobs.get(id);
      if (!job) return fail(404);
      if (!this.manual && Date.now() >= job.due) this.finish(job.result.id);
      if (part === 'cancel' && job.result.status === 'running') {
        job.result.status = 'cancelled';
        if (this.live) job.result.phase = null;
      }
      return this.jobResponse(job);
    }
    if (resource === 'assets') {
      const asset = assets.get(id);
      if (!asset) return fail(404);
      if (!part) return Response.json(asset.info);
      if (part === 'content') return content(asset, req.headers);
      if (part === 'preview' && asset.info.kind === 'image') {
        return content({ ...asset, bytes: readFileSync(new URL('preview.webp', import.meta.url)),
          info: { ...asset.info, mime: 'image/webp' } }, req.headers);
      }
      return fail(404);
    }
    if (resource !== 'projects') return fail(404);
    if (!id) {
      const items = [...projects.values()].sort((a, b) => b.updatedAt - a.updatedAt)
        .map(({ nodesJson, edgesJson, historyJson, viewportJson, ...item }) => item);
      return Response.json({ items });
    }
    const project = projects.get(id);
    if (method === 'DELETE') {
      if (!assetId) {
        projects.delete(id);
        for (const { input, result } of jobs.values()) {
          if (input.projectId === id && result.status === 'running') result.status = 'cancelled';
        }
      }
      for (const [key, asset] of assets) {
        if (!assetId || assetId === key) asset.projects.delete(id);
        if (!asset.projects.size) assets.delete(key);
      }
      return empty();
    }
    if (method === 'PUT') {
      const parsed = saveSchema.safeParse(await req.json());
      if (!parsed.success) return fail(422);
      const { baseRevision, ...body } = parsed.data;
      const previous = projects.get(id);
      if (!previous && (baseRevision !== null || [...this.owners.values()].some(owner => owner.projects.has(id)))) return fail(404);
      if ((previous?.revision ?? null) !== baseRevision) return fail(409);
      const json = [body.nodesJson, body.edgesJson, body.historyJson, body.viewportJson];
      if (Buffer.byteLength(json.join('')) > 12 * 1024 * 1024) return fail(413);
      const missing = new Set<string>();
      const refs = [body.nodesJson, body.historyJson, body.thumbnailUrl].join(' ');
      for (const [, raw] of refs.matchAll(/\/api\/canvas\/assets\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\//gi)) {
        const key = raw.toLowerCase();
        const asset = assets.get(key);
        if (asset) asset.projects.add(id);
        else missing.add(key);
      }
      const updatedAt = Date.now();
      const revision = (baseRevision ?? 0) + 1;
      projects.set(id, { ...body, id, revision, updatedAt, createdAt: previous?.createdAt ?? updatedAt });
      return Response.json({ revision, updatedAt, missingAssetIds: [...missing] });
    }
    if (!project) return fail(404);
    if (part === 'assets' && method === 'POST') {
      const form = await req.formData();
      const file = form.get('file');
      const kind = form.get('kind') as Kind;
      if (!(file instanceof Blob) || !file.size) return fail(422);
      if (file.size > (kind === 'image' ? 20 : 35) * 1024 * 1024) return fail(413);
      const bytes = Buffer.from(await file.arrayBuffer());
      const mime = identify(bytes);
      if (!mime || !mime.startsWith(kind + '/')) return fail(422);
      return Response.json(this.addAsset(id, bytes, kind, mime), { status: 201 });
    }
    if (method === 'PATCH') {
      const parsed = patchSchema.safeParse(await req.json());
      if (!parsed.success) return fail(422);
      const patch = parsed.data;
      if ('name' in patch) Object.assign(project, { name: patch.name, updatedAt: Date.now() });
      else if (Buffer.byteLength(project.nodesJson + project.edgesJson + project.historyJson + patch.viewportJson)
        > 12 * 1024 * 1024) return fail(413);
      else project.viewportJson = patch.viewportJson;
      return empty();
    }
    return Response.json(project);
  }

  private jobResponse({ result }: Job) {
    if (result.output && !this.data.assets.has(result.output.assetId)) {
      return Response.json({ ...result, status: 'failed', output: null, error: { code: 'source_not_found', retryable: false } });
    }
    return Response.json(result);
  }

  private submit(input: Job['input']) {
    const { jobs, projects, assets } = this.data;
    const { clientRequestId, kind, modelId, projectId, aspectRatio, resolution, prompt } = input;
    const prior = [...jobs.values()].find(j => j.input.clientRequestId === clientRequestId);
    if (prior) return isDeepStrictEqual(input, prior.input) ? this.jobResponse(prior) : fail(409, 'idempotency_conflict');
    if (!projects.has(projectId)) return fail(404);
    if (this.live && input.kind === 'image' && 'expectedUnitPrice' in input) {
      const selected = this.liveModels.find(m => m.public_model_id === modelId);
      const price = selected?.options.image_prices[input.referenceAssetIds.length ? 'edit' : 'generate'][resolution];
      if (price !== input.expectedUnitPrice) return Response.json({
        code: price ? 'quote_changed' : 'model_unavailable',
        message: price ? '价格已更新，请再次点击生成' : '所选模型或规格已停用，请重新选择',
        catalog: this.catalog,
      }, { status: 409 });
      if (input.transparentBackground && !selected?.options.supports_transparent_background) return fail(422);
    }
    const model = (this.live ? this.liveModels : models).find(m => m.public_model_id === modelId && m.capability === kind);
    if (!model || !prompt.trim() || !model.options.aspect_ratios.includes(aspectRatio) || !model.options.resolutions.includes(resolution)) return fail(422);
    if (input.kind === 'video' && model.capability === 'video') {
      const { mode, imageAssetIds: images, videoAssetIds: videos, audioAssetIds: audio } = input;
      const options = model.options;
      if (!options.modes.includes(mode) || !options.durations.includes(input.seconds)
        || images.length > options.max_images || videos.length > options.max_videos || audio.length > options.max_audios
        || images.length + videos.length + audio.length > options.max_total
        || (mode === 'text' && (images.length || videos.length || audio.length))
        || (mode === 'reference' && !images.length && !videos.length && !audio.length)
        || (mode === 'frames' && (!images.length || images.length > 2 || videos.length || audio.length))) return fail(422);
    } else if (input.kind !== 'image' || model.capability !== 'image'
      || input.referenceAssetIds.length > model.max_reference_images) return fail(422);
    const groups = input.kind === 'image' ? { image: input.referenceAssetIds }
      : { image: input.imageAssetIds, video: input.videoAssetIds, audio: input.audioAssetIds };
    for (const [expected, ids] of Object.entries(groups)) {
      for (const key of ids) {
        const asset = assets.get(key);
        if (!asset) return fail(404);
        if (asset.info.kind !== expected) return fail(422);
      }
    }
    const id = crypto.randomUUID();
    const result = { id, clientRequestId, kind, status: 'running', output: null, error: null,
      ...(this.live ? { phase: this.livePhase, billing: 'pending', amountMicros: null } : {}) };
    jobs.set(id, { input, result, due: Date.now() + (prompt.includes('[mock:slow]') ? 10000 : 1500) });
    return Response.json(result, { status: 202 });
  }

  settleCancellation(id: string, charged: boolean) {
    const { input, result } = this.data.jobs.get(id)!;
    if (!('expectedUnitPrice' in input)) throw new Error('Expected live job');
    result.phase = null;
    result.billing = charged ? 'charged' : 'uncharged';
    result.amountMicros = charged ? String(input.expectedUnitPrice * 100) : '0';
  }

  failImage(id: string, code: string, charged: boolean) {
    const { result } = this.data.jobs.get(id)!;
    this.settleCancellation(id, charged);
    result.status = 'failed';
    result.error = { code, retryable: !charged };
  }

  finish(id: string) {
    const { input, result } = this.data.jobs.get(id)!;
    if (result.status !== 'running') return;
    if ('expectedUnitPrice' in input) {
      result.phase = null;
      result.billing = 'charged';
      result.amountMicros = String(input.expectedUnitPrice * 100);
    }
    if (input.prompt.includes('[mock:fail]')) {
      result.status = 'failed';
      result.error = { code: 'upstream_failed', retryable: true };
      return;
    }
    const video = input.kind === 'video';
    const bytes = video ? readFileSync(new URL('mock.mp4', import.meta.url)) : generatedPng({ ...input, aspectRatio: this.outputRatio ?? input.aspectRatio });
    const asset = this.addAsset(input.projectId, bytes, result.kind, video ? 'video/mp4' : 'image/png');
    result.output = { assetId: asset.id, mime: asset.mime, width: asset.width, height: asset.height };
    result.status = 'succeeded';
  }
}
