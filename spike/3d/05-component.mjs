/**
 * Step 5 — component splitting (`hy-3d-component`) fed with step 2's FBX URL.
 *
 * Cost: 30 credits per component job; the `hy-3d-format` fallback is 5 credits.
 *
 * Flow:
 *   1. take `data[type=fbx]` (or any fbx URL) from out/02/result.json and post it
 *      unchanged as `file.url` to hy-3d-component;
 *   2. if rejected, convert a glb (step 4/6 output) to FBX with hy-3d-format and
 *      feed that URL instead — recording format cost + latency;
 *   3. download every returned part and run the step-3 glTF extension check on it.
 *
 * Usage: node 05-component.mjs [--fbx-url <url>]
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoKeyLeak,
  charge,
  collectResults,
  inspectGlb,
  isJobCreated,
  MODELS,
  OUT_DIR,
  poll,
  PRICES,
  query,
  readJson,
  record,
  submit,
  writeJson,
} from './lib.mjs';

const STEP = '05';

function findData(type, steps = ['02', '04', '06']) {
  for (const s of steps) {
    const file = path.join(OUT_DIR, s, 'result.json');
    if (!fs.existsSync(file)) continue;
    const r = readJson(file);
    const hit = (r.data ?? []).find((d) => d.type === type);
    if (hit) return { ...hit, from_step: s };
    // collected files fallback (in case data[] was not persisted)
    const f = (r.files ?? []).find((x) => x.type === type);
    if (f) return { url: f.url_shape?.original_url, from_step: s };
  }
  return null;
}

const argFbx = (() => {
  const i = process.argv.indexOf('--fbx-url');
  return i > 0 ? process.argv[i + 1] : null;
})();

const fbxSource = argFbx ? { url: argFbx, from_step: 'cli' } : findData('fbx');
if (!fbxSource?.url) {
  console.error('no fbx URL available — run 02-geometry-single.mjs first (result_format=fbx)');
  process.exit(1);
}
console.log(`[input] fbx from step ${fbxSource.from_step}: ${fbxSource.url.split('?')[0]}`);

// ---------------------------------------------------------------- component

async function runComponent(fileUrl, note) {
  const sub = await submit(STEP, 'submit-component', { model: MODELS.component, file: { url: fileUrl } }, { note });
  const err = sub.json?.error;
  const accepted = isJobCreated(sub);
  console.log(
    `${accepted ? 'ACCEPTED' : 'rejected'} component HTTP ${sub.http_status}` +
      (err ? ` code=${err.code} msg=${JSON.stringify(err.message_zh || err.message)}` : ` id=${sub.json?.id}`),
  );
  return { accepted, sub, error: err ? { code: err.code, type: err.type, message: err.message, message_zh: err.message_zh } : null };
}

let component = await runComponent(fbxSource.url, 'step2 fbx URL 原样喂给 hy-3d-component');
let usedPath = 'step2-fbx-url';
const trail = [{ step: 'component-direct', accepted: component.accepted, http_status: component.sub.http_status, error: component.error }];

// ------------------------------------------------------- format fallback
if (!component.accepted) {
  const glb = findData('glb');
  if (!glb?.url) {
    record(STEP, 'summary', {
      kind: 'summary',
      result: 'component rejected step-2 fbx and no glb available for hy-3d-format fallback',
      trail,
      hint: 'run 06-normal-textured.mjs first, then re-run this script',
    });
    assertNoKeyLeak();
    console.error('component rejected the fbx and no glb from step 4/6 is available; run 06 first.');
    process.exit(0);
  }
  console.log(`[format] converting glb (from step ${glb.from_step}) → FBX`);
  const fmtSub = await submit(
    STEP,
    'submit-format-fbx',
    { model: MODELS.format, file: { url: glb.url }, format: 'FBX' },
    { note: `hy-3d-format glb→FBX (source step ${glb.from_step})` },
  );
  const fmtErr = fmtSub.json?.error;
  const fmtAccepted = isJobCreated(fmtSub);
  trail.push({ step: 'format', accepted: fmtAccepted, http_status: fmtSub.http_status, error: fmtErr ?? null });
  if (!fmtAccepted) {
    console.log(`rejected format HTTP ${fmtSub.http_status} code=${fmtErr?.code} msg=${JSON.stringify(fmtErr?.message_zh || fmtErr?.message)}`);
    record(STEP, 'summary', { kind: 'summary', result: 'format conversion rejected', trail });
    assertNoKeyLeak();
    process.exit(0);
  }
  charge(STEP, 'hy-3d-format/default', PRICES['hy-3d-format/default'], `glb→FBX for component, job ${fmtSub.json.id}`);
  const fmtDone = await poll(STEP, 'format-query', fmtSub.json.id, { model: MODELS.format });
  const newFbx = (fmtDone.json?.data ?? []).find((d) => d.type === 'fbx');
  console.log(`[format] status=${fmtDone.json?.status} polls=${fmtDone.poll_count} total=${(fmtDone.total_ms / 1000).toFixed(0)}s fbx=${Boolean(newFbx)}`);
  if (!newFbx?.url) {
    record(STEP, 'summary', { kind: 'summary', result: 'format job produced no fbx', trail, format_status: fmtDone.json?.status });
    assertNoKeyLeak();
    process.exit(0);
  }
  component = await runComponent(newFbx.url, 'hy-3d-format 产出的 fbx URL 喂给 component');
  usedPath = 'format-fbx-url';
  trail.push({ step: 'component-via-format', accepted: component.accepted, http_status: component.sub.http_status, error: component.error });
  if (!component.accepted) {
    record(STEP, 'summary', { kind: 'summary', result: 'component rejected the format-produced fbx', trail });
    assertNoKeyLeak();
    process.exit(0);
  }
}

const id = component.sub.json.id;
charge(STEP, 'hy-3d-component/default', PRICES['hy-3d-component/default'], `component job ${id} (${usedPath})`);
const done = await poll(STEP, 'query', id, { model: MODELS.component, intervalMs: 10_000, timeoutMs: 45 * 60_000 });
console.log(`[job] status=${done.json?.status} polls=${done.poll_count} total=${(done.total_ms / 1000).toFixed(0)}s parts=${(done.json?.data ?? []).length}`);

const files = await collectResults(STEP, done.json ?? {});
const data = done.json?.data ?? [];

const summary = {
  trail,
  used_path: usedPath,
  job_id: id,
  status: done.json?.status,
  poll_count: done.poll_count,
  total_ms: done.total_ms,
  part_count: data.length,
  data_entry_keys: data.map((d) => Object.keys(d).sort()),
  data_types: data.map((d) => d.type),
  preview_present: data.map((d) => Boolean(d.preview_image_url)),
  part_urls: data.map((d) => d.url?.split('?')[0]),
  files,
};
writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'summary', { kind: 'summary', ...summary });
assertNoKeyLeak();
console.log('\n--- step 5 summary ---');
console.log(JSON.stringify({ used_path: usedPath, status: summary.status, part_count: summary.part_count, data_types: [...new Set(summary.data_types)] }, null, 2));
