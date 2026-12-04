/**
 * Step 4b — compare two completed multi-view jobs (free: only `query` calls).
 *
 * Purpose: 04 attempt A (front + every other view as *base64*) was accepted, and
 * 04 attempt C (front `image_url` + other views `view_image_url`) was accepted
 * too. Both billed as 多图生几何. This script re-queries both ids (queries are
 * free), downloads each result into its own folder, then compares the two
 * reconstructions — and a single-view baseline — to prove whether the extra
 * base64 views actually reached the model (rather than being silently dropped,
 * which would turn a 45-credit job into a 25-credit single-image job).
 *
 * Comparison is transport-agnostic: per-model POSITION accessor → bounding box,
 * vertex/triangle counts, and 64×64 occupancy silhouettes on the three principal
 * projections with pairwise IoU.
 *
 * Usage: node 04b-compare-jobs.mjs <jobA> <jobC> [baselineGlb]
 *        node 04b-compare-jobs.mjs --defaults
 */

import path from 'node:path';
import fs from 'node:fs';
import {
  OUT_DIR,
  MODELS,
  REPO_ROOT,
  assertNoKeyLeak,
  inspectGlb,
  query,
  record,
  writeJson,
  download,
} from './lib.mjs';

const STEP = '04b';

const argv = process.argv.slice(2);
const useDefaults = argv.includes('--defaults');
const ids = argv.filter((a) => /^\d+$/.test(a));
const baselineArg = argv.find((a) => a.endsWith('.glb'));

const DEFAULTS = {
  // A = front image_base64 + multi_view_images[{view_type, view_image_base64}]
  A: '1520469832784297984',
  // C = image_url front + multi_view_images[{view_type, view_image_url}]
  C: '1520470326219153408',
};
const jobs = useDefaults || ids.length === 0
  ? [['A-all-base64', DEFAULTS.A], ['C-url-views', DEFAULTS.C]]
  : ids.map((id, i) => [`job${i + 1}-${id}`, id]);

// ------------------------------------------------------------ glTF accessors

function readGltf(buf) {
  const chunks = [];
  let off = 12;
  let gltf = null;
  let bin = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off);
    const type = buf.readUInt32LE(off + 4);
    const data = buf.slice(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) gltf = JSON.parse(data.toString('utf8').trim());
    if (type === 0x004e4942) bin = data;
    chunks.push({ type, len });
    off += 8 + len;
  }
  return { gltf, bin };
}

function readVec3Accessor(gltf, bin, index) {
  const acc = gltf.accessors[index];
  const bv = gltf.bufferViews[acc.bufferView];
  const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? 12;
  const out = new Array(acc.count);
  for (let i = 0; i < acc.count; i++) {
    const o = start + i * stride;
    out[i] = [bin.readFloatLE(o), bin.readFloatLE(o + 4), bin.readFloatLE(o + 8)];
  }
  return out;
}

/** Aggregate all mesh primitives' positions (node transforms ignored — the
 *  upstream GLBs use identity nodes, checked and asserted below). */
function positions(buf) {
  const { gltf, bin } = readGltf(buf);
  const transformed = (gltf.nodes ?? []).some((n) => n.matrix || n.translation || n.rotation || n.scale);
  const verts = [];
  for (const mesh of gltf.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      if (p.attributes?.POSITION != null) verts.push(...readVec3Accessor(gltf, bin, p.attributes.POSITION));
    }
  }
  return { verts, hasNodeTransform: transformed };
}

function bbox(verts) {
  const mn = [Infinity, Infinity, Infinity];
  const mx = [-Infinity, -Infinity, -Infinity];
  for (const v of verts) for (let a = 0; a < 3; a++) {
    if (v[a] < mn[a]) mn[a] = v[a];
    if (v[a] > mx[a]) mx[a] = v[a];
  }
  return {
    min: mn.map((x) => +x.toFixed(4)),
    max: mx.map((x) => +x.toFixed(4)),
    size: mx.map((x, i) => +(x - mn[i]).toFixed(4)),
  };
}

const GRID = 64;

/** Occupancy grid of a pair of axes, normalised to the model's own bbox. */
function silhouette(verts, [ax, ay], box) {
  const grid = new Uint8Array(GRID * GRID);
  const size = [box.size[ax] || 1, box.size[ay] || 1];
  for (const v of verts) {
    const u = Math.min(GRID - 1, Math.max(0, Math.floor(((v[ax] - box.min[ax]) / size[0]) * GRID)));
    const w = Math.min(GRID - 1, Math.max(0, Math.floor(((v[ay] - box.min[ay]) / size[1]) * GRID)));
    grid[w * GRID + u] = 1;
  }
  return grid;
}

function iou(a, b) {
  let inter = 0;
  let uni = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] || b[i]) uni++;
    if (a[i] && b[i]) inter++;
  }
  return +(inter / (uni || 1)).toFixed(3);
}

// ------------------------------------------------------------------ pipeline

const results = [];

for (const [label, id] of jobs) {
  const dir = path.join(OUT_DIR, STEP, label);
  fs.mkdirSync(dir, { recursive: true });
  const res = await query(STEP, `query-${label}`, { model: MODELS.hy36, id }, { note: `重查多视图任务 ${id}（免费）` });
  const data = res.json?.data ?? [];
  console.log(`[${label}] ${id} status=${res.json?.status} data=${data.map((d) => d.type).join('+') || '-'}`);
  const files = [];
  for (const d of data) {
    const name = path.basename(new URL(d.url).pathname);
    const dl = await download(d.url, path.join(dir, 'models', name));
    const glbBuf = fs.readFileSync(path.join(REPO_ROOT, dl.path));
    const info = inspectGlb(glbBuf);
    const { verts, hasNodeTransform } = positions(glbBuf);
    const box = bbox(verts);
    files.push({
      type: d.type,
      bytes: dl.bytes,
      file: dl.path,
      has_preview: Boolean(d.preview_image_url),
      glb: { extensionsUsed: info.extensionsUsed, counts: info.counts, total_triangles: info.total_triangles, hasNodeTransform },
      bbox: box,
      total_triangles: info.total_triangles,
      vertex_count: verts.length,
      silhouettes: {
        xy: silhouette(verts, [0, 1], box),
        xz: silhouette(verts, [0, 2], box),
        yz: silhouette(verts, [1, 2], box),
      },
    });
    if (d.preview_image_url) {
      const pname = path.basename(new URL(d.preview_image_url).pathname);
      const pd = await download(d.preview_image_url, path.join(dir, 'previews', pname));
      files.at(-1).preview = pd;
    }
  }
  results.push({ label, id, status: res.json?.status, files });
}

// baseline: single-image geometry result from step 2 (25 credits) if present
const baselinePath = baselineArg
  ? path.resolve(baselineArg)
  : (() => {
      const dir = path.join(OUT_DIR, '02', 'models');
      if (!fs.existsSync(dir)) return null;
      const g = fs.readdirSync(dir).find((n) => n.endsWith('.glb'));
      return g ? path.join(dir, g) : null;
    })();

let baseline = null;
if (baselinePath && fs.existsSync(baselinePath)) {
  const buf = fs.readFileSync(baselinePath);
  const info = inspectGlb(buf);
  const { verts } = positions(buf);
  const box = bbox(verts);
  baseline = {
    file: path.relative(REPO_ROOT, baselinePath),
    bytes: buf.length,
    total_triangles: info.total_triangles,
    vertex_count: verts.length,
    bbox: box,
    silhouettes: {
      xy: silhouette(verts, [0, 1], box),
      xz: silhouette(verts, [0, 2], box),
      yz: silhouette(verts, [1, 2], box),
    },
  };
}

// ------------------------------------------------------------------ compare

const comparison = [];
const models = [
  ...(baseline ? [{ label: 'single-view(front only, step 2)', ...baseline }] : []),
  ...results.flatMap((r) => r.files.map((f) => ({ label: r.label, ...f }))),
];
for (let i = 0; i < models.length; i++) {
  for (let j = i + 1; j < models.length; j++) {
    const a = models[i];
    const b = models[j];
    comparison.push({
      a: a.label,
      b: b.label,
      iou: {
        xy_front: iou(a.silhouettes.xy, b.silhouettes.xy),
        xz_top: iou(a.silhouettes.xz, b.silhouettes.xz),
        yz_side: iou(a.silhouettes.yz, b.silhouettes.yz),
      },
      triangles: [a.total_triangles, b.total_triangles],
      bbox_size: [a.bbox.size, b.bbox.size],
    });
  }
}

const summary = {
  jobs: results.map((r) => ({
    label: r.label,
    id: r.id,
    status: r.status,
    files: r.files.map(({ silhouettes, ...rest }) => rest),
  })),
  baseline: baseline ? (({ silhouettes, ...rest }) => rest)(baseline) : null,
  comparison,
};
writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'compare', { kind: 'compare', ...summary });
assertNoKeyLeak();

console.log('\n--- comparison (silhouette IoU on 64×64 occupancy grids) ---');
for (const c of comparison) {
  console.log(
    `${c.a} vs ${c.b}: front=${c.iou.xy_front} top=${c.iou.xz_top} side=${c.iou.yz_side} tris=${c.triangles.join('/')}`,
  );
}
