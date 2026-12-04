/**
 * Step 6 — single-image Normal (geometry + texture), face_count=200000,
 * enable_pbr=true, tex_res=2k, no result_format (so the default obj+glb set comes
 * back), with the *cluttered background* image.
 * Cost: 55 credits (单图生几何及纹理 v3.6).
 *
 * Answers: full file list + sizes, glb extensions (Draco/BasisU/meshopt), texture
 * count, and whether the upstream eats the background into the geometry/texture
 * (preview image is downloaded to out/06/previews for a visual check).
 *
 * Usage: node 06-normal-textured.mjs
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
  submit,
  writeJson,
} from './lib.mjs';

const STEP = '06';
const IMAGE = 'front_bg.png';

const body = {
  model: MODELS.hy36,
  generate_type: 'Normal',
  face_count: 200000,
  enable_pbr: true,
  tex_res: '2k',
  image_base64: assetBase64(IMAGE),
};

const sub = await submit(STEP, 'submit', body, {
  note: `单图 Normal face_count=200000 enable_pbr=true tex_res=2k, image=${IMAGE}（带背景）${JSON.stringify(assetInfo(IMAGE))}`,
});
if (!isJobCreated(sub)) {
  console.error('submit failed:', sub.http_status, JSON.stringify(sub.json));
  process.exit(1);
}

const id = sub.json.id;
console.log(`[job] id=${id} status=${sub.json.status}`);
charge(STEP, 'hy-3d-3.6/normal-single', PRICES['hy-3d-3.6/normal-single'], `job ${id} (step 6, textured)`);

const done = await poll(STEP, 'query', id, { model: MODELS.hy36, intervalMs: 15_000, timeoutMs: 60 * 60_000 });
console.log(`[job] status=${done.json?.status} polls=${done.poll_count} total=${(done.total_ms / 1000).toFixed(0)}s`);

const files = await collectResults(STEP, done.json ?? {});

const summary = {
  job_id: id,
  status: done.json?.status,
  poll_count: done.poll_count,
  total_ms: done.total_ms,
  data: done.json?.data ?? [],
  data_types: (done.json?.data ?? []).map((d) => d.type),
  files,
  preview_files: files.map((f) => f.preview_download?.path).filter(Boolean),
};
writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'summary', { kind: 'summary', ...summary });
assertNoKeyLeak();

console.log('\n--- step 6 summary ---');
for (const f of files) {
  console.log(
    `data[${f.index}] type=${f.type} ${f.download?.bytes ?? '?'}B ${f.download?.container ?? '?'}` +
      `${f.glb ? ` textures=${f.glb.counts.textures} images=${f.glb.counts.images} materials=${f.glb.counts.materials} ext=[${f.glb.extensionsUsed.join(',')}]` : ''}`,
  );
  if (f.zip_entries) console.log(`   zip: ${f.zip_entries.map((e) => e.name).join(' ')}`);
}
console.log(`previews → ${summary.preview_files.join(', ')}`);
