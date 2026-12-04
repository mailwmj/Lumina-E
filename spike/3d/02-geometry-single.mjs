/**
 * Step 2 — single-image Geometry, face_count=50000, image_base64, result_format=fbx.
 * Cost: 25 credits (单图生几何 v3.6).
 *
 * Answers: what `data[]` entries come back (is there a glb? is fbx a bare file or
 * a zip?), file sizes, preview_image_url presence, result-URL host + signing
 * parameter shape, and downloads everything into out/02/models.
 *
 * Usage: node 02-geometry-single.mjs
 */

import path from 'node:path';
import {
  assertNoKeyLeak,
  assetBase64,
  assetInfo,
  charge,
  collectResults,
  isJobCreated,
  MODELS,
  OUT_DIR,
  poll,
  PRICES,
  record,
  SPIKE_DIR,
  submit,
  writeJson,
} from './lib.mjs';

const STEP = '02';
const IMAGE = 'front.png';

const body = {
  model: MODELS.hy36,
  generate_type: 'Geometry',
  face_count: 50000,
  result_format: 'FBX', // measured: lowercase 'fbx' is rejected ("不在支持的模型格式列表[OBJ, GLB, STL, FBX, USDZ]内")
  image_base64: assetBase64(IMAGE),
};

const sub = await submit(STEP, 'submit', body, {
  note: `单图 Geometry face_count=50000 result_format=FBX, image=${IMAGE} ${JSON.stringify(assetInfo(IMAGE))}`,
});
if (!isJobCreated(sub)) {
  console.error('submit failed:', sub.http_status, JSON.stringify(sub.json));
  process.exit(1);
}

const id = sub.json.id;
console.log(`[job] id=${id} status=${sub.json.status}`);
charge(STEP, 'hy-3d-3.6/geometry-single', PRICES['hy-3d-3.6/geometry-single'], `job ${id} (step 2)`);

const done = await poll(STEP, 'query', id, { model: MODELS.hy36 });
console.log(`[job] status=${done.json?.status} polls=${done.poll_count} total=${(done.total_ms / 1000).toFixed(0)}s`);

const files = await collectResults(STEP, done.json ?? {});

const summary = {
  job_id: id,
  status: done.json?.status,
  completed_at: done.json?.completed_at,
  created_at: done.json?.created_at,
  poll_count: done.poll_count,
  total_ms: done.total_ms,
  data: done.json?.data ?? [],
  data_types: (done.json?.data ?? []).map((d) => d.type),
  has_glb: (done.json?.data ?? []).some((d) => d.type === 'glb'),
  data_count: (done.json?.data ?? []).length,
  files,
};
writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'result-summary', { kind: 'result', ...summary });

assertNoKeyLeak();
console.log('\n--- step 2 summary ---');
console.log(JSON.stringify({ job_id: id, status: summary.status, data_types: summary.data_types, data_count: summary.data_count }, null, 2));
console.log(`files → ${path.relative(SPIKE_DIR, path.join(OUT_DIR, STEP, 'result.json'))}`);
