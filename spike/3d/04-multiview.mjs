/**
 * Step 4 — multi-view acceptance matrix.
 *
 * Question: can *all* views be given as base64, and must the front view be a URL?
 * The 3.6 docs define `multi_view_images` as `array of view_image` with fields
 * `view_type` + `view_image_url` only (no base64 variant), and add "多图的时候
 * 需要同时传入 image_url，此时 image_url 为正视图". This script proves it:
 *
 *   attempt A  image_base64 (front) + multi_view_images[{view_type, view_image_base64}]
 *   attempt B  image_base64 (front) + multi_view_images[{view_type, view_image_url}]
 *   attempt C  image_url (front)   + multi_view_images[{view_type, view_image_url} ×3]
 *
 * Each attempt is submitted only if the previous one was rejected, so at most
 * one billable job is created (45 credits: 多图生几何 v3.6).
 *
 * Requires the assets to be reachable over public HTTPS:
 *   SPIKE_ASSET_SHA=<pushed commit sha>   (default: raw.githubusercontent.com)
 *   or SPIKE_ASSET_BASE=<url prefix>
 *
 * Usage: SPIKE_ASSET_SHA=abc1234 node 04-multiview.mjs
 */

import path from 'node:path';
import {
  assertNoKeyLeak,
  assetBase64,
  charge,
  collectResults,
  isJobCreated,
  MODELS,
  OUT_DIR,
  poll,
  PRICES,
  publicAssetUrl,
  record,
  submit,
  writeJson,
} from './lib.mjs';

const STEP = '04';
const FACE_COUNT = 50000;
// --no-billable: run the free matrix (A, B) only, never submit a job that costs
// credits (C). Used when the credit budget is already tight.
const allowBillable = !process.argv.includes('--no-billable');
// --attempts A,B,C (default) lets a single configuration be probed at a time.
const attemptArg = (() => {
  const i = process.argv.indexOf('--attempts');
  return i > 0 ? process.argv[i + 1].split(',').map((x) => x.trim().toUpperCase()) : null;
})();
const want = (k) => !attemptArg || attemptArg.includes(k);

const views = ['back', 'left', 'right', 'top'];
const viewUrls = Object.fromEntries(views.map((v) => [v, publicAssetUrl(`${v}.png`)]));
const frontUrl = publicAssetUrl('front.png');

console.log('[urls]', JSON.stringify({ front: frontUrl, ...viewUrls }, null, 2));

// quick reachability check so a wrong SHA does not burn a rejection
for (const [k, u] of Object.entries({ front: frontUrl, ...viewUrls })) {
  const r = await fetch(u, { method: 'GET', headers: { Range: 'bytes=0-15' } });
  console.log(`[urls] ${k}: HTTP ${r.status} ${r.headers.get('content-type')}`);
  if (!r.ok && r.status !== 206) {
    console.error(`asset ${k} not public (${r.status}) — push the assets and pass the commit SHA`);
    process.exit(1);
  }
}

const attempts = [];

/** Submit an attempt; returns {accepted, submit}. */
async function attempt(label, body, note) {
  const res = await submit(STEP, label, body, { note });
  const accepted = isJobCreated(res);
  const err = res.json?.error;
  console.log(
    `${accepted ? 'ACCEPTED' : 'rejected'} ${label} HTTP ${res.http_status}` +
      (err ? ` code=${err.code} msg=${JSON.stringify(err.message_zh || err.message)}` : ` id=${res.json?.id ?? '-'}`),
  );
  attempts.push({
    label,
    note,
    accepted,
    http_status: res.http_status,
    error: err ? { code: err.code, type: err.type, message: err.message, message_zh: err.message_zh } : null,
    job_id: accepted ? res.json?.id : undefined,
  });
  return { accepted, res };
}

// A. everything base64 (documented shape has no base64 field for other views)
const a = want('A') ? await attempt(
  'A-all-base64',
  {
    model: MODELS.hy36,
    generate_type: 'Geometry',
    face_count: FACE_COUNT,
    image_base64: assetBase64('front.png'),
    multi_view_images: views.map((v) => ({ view_type: v, view_image_base64: assetBase64(`${v}.png`) })),
  },
  'front base64 + multi_view_images[{view_type,view_image_base64} ×全部视角] — 期望被拒（view_image 无 base64 字段）',
) : null;

// B. front base64 + other views as URL
let b = null;
if (want('B') && !a?.accepted) {
  b = await attempt(
    'B-front-base64-views-url',
    {
      model: MODELS.hy36,
      generate_type: 'Geometry',
      face_count: FACE_COUNT,
      image_base64: assetBase64('front.png'),
      multi_view_images: views.map((v) => ({ view_type: v, view_image_url: viewUrls[v] })),
    },
    'front base64 + multi_view_images[{view_type,view_image_url}] — tests whether front may be base64',
  );
}

// C. front as URL + other views as URL
let c = null;
const winner = [a, b].find((x) => x?.accepted);
if (want('C') && !winner && allowBillable) {
  c = await attempt(
    'C-front-url-views-url',
    {
      model: MODELS.hy36,
      generate_type: 'Geometry',
      face_count: FACE_COUNT,
      image_url: frontUrl,
      multi_view_images: views.map((v) => ({ view_type: v, view_image_url: viewUrls[v] })),
    },
    'front image_url + 3 URL views — expected accept (45 credits)',
  );
}

const accepted = [a, b, c].find((x) => x?.accepted);
if (!accepted) {
  record(STEP, 'multiview-matrix', { kind: 'matrix', attempts, note: 'no configuration accepted — multi-view not usable as tested' });
  assertNoKeyLeak();
  console.log('\nNo multi-view configuration was accepted. See recorded matrix.');
  process.exit(0);
}

const id = accepted.res.json.id;
charge(STEP, 'hy-3d-3.6/geometry-multi', PRICES['hy-3d-3.6/geometry-multi'], `job ${id} (multiview, attempt ${accepted.label})`);
const done = await poll(STEP, 'query', id, { model: MODELS.hy36 });
console.log(`[job] status=${done.json?.status} polls=${done.poll_count} total=${(done.total_ms / 1000).toFixed(0)}s`);
const files = await collectResults(STEP, done.json ?? {});

const summary = {
  attempts,
  accepted_attempt: accepted.label,
  job_id: id,
  status: done.json?.status,
  poll_count: done.poll_count,
  total_ms: done.total_ms,
  data: done.json?.data ?? [],
  data_types: (done.json?.data ?? []).map((d) => d.type),
  files,
};
writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'multiview-matrix', { kind: 'matrix', ...summary });
assertNoKeyLeak();
console.log(`\n→ ${path.relative(OUT_DIR, path.join(OUT_DIR, STEP, 'result.json'))}`);
