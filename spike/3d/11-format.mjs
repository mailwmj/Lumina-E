/**
 * S0c-2 — `hy-3d-format`（5 积分）把 3.6 的 glb 转 FBX，再把结果喂 `hy-3d-component`（30 积分）。
 *
 * 协议（docs 1823/137182）：
 *   POST /v1/api/3d/submit {"model":"hy-3d-format","file":{"url":...},"format":"STL|USDZ|FBX|MP4|GIF|OBJ|GLB"}
 *   POST /v1/api/3d/query  {"model":"hy-3d-format","id":...} → data[]（文档结构表写 `format`，示例写 `type`）
 *
 * 关键问题：`data[]` 元素字段名到底是 `type` 还是 `format`；结果结构、耗时、积分；产物能否直接给 component。
 *
 * Usage: node 11-format.mjs [--job 1520461227314003968] [--skip-component]
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  OUT_DIR,
  PRICES,
  MODELS,
  REPO_ROOT,
  assertNoKeyLeak,
  charge,
  collectResults,
  isJobCreated,
  poll,
  query,
  record,
  sniffFormat,
  submit,
  writeJson,
} from './lib.mjs';

const STEP = '11';
const jobArg = process.argv.includes('--job') ? process.argv[process.argv.indexOf('--job') + 1] : '1520461227314003968';
const skipComponent = process.argv.includes('--skip-component');

// ------------------------------------------------ 1. re-query the 3.6 job
const src = await query(STEP, 'requery-3.6-job', { model: MODELS.hy36, id: jobArg }, {
  note: `重新 query 3.6 任务 ${jobArg} 拿 glb URL（原始 URL 24h 有效）`,
});
const glb = (src.json?.data ?? []).find((d) => d.type === 'glb');
console.log(`[src] job ${jobArg} status=${src.json?.status} glb=${Boolean(glb)}`);
if (!glb?.url) {
  console.error('no glb url from the source job; pass --job <another completed 3.6 job id>');
  process.exit(1);
}

// ------------------------------------------------------ 2. format glb → FBX
const fmtBody = { model: MODELS.format, file: { url: glb.url }, format: 'FBX' };
const fmtSub = await submit(STEP, 'submit-format', fmtBody, {
  note: 'hy-3d-format: 3.6 的 glb → FBX（5 积分）',
});
console.log(`[format] submit HTTP ${fmtSub.http_status} ${fmtSub.elapsed_ms}ms → ${JSON.stringify(fmtSub.json).slice(0, 200)}`);
if (!isJobCreated(fmtSub)) {
  record(STEP, 'summary', { kind: 'summary', result: 'format submit rejected', response: fmtSub.json });
  assertNoKeyLeak();
  process.exit(0);
}

const fmtId = fmtSub.json.id;
charge(STEP, 'hy-3d-format/default', PRICES['hy-3d-format/default'], `glb→FBX job ${fmtId}`);
const fmtDone = await poll(STEP, 'query-format', fmtId, { model: MODELS.format });
const fmtData = fmtDone.json?.data ?? [];
console.log(
  `[format] status=${fmtDone.json?.status} polls=${fmtDone.poll_count} total=${(fmtDone.total_ms / 1000).toFixed(1)}s ` +
    `data=${fmtData.length} keys=${JSON.stringify(fmtData.map((d) => Object.keys(d).sort()))}`,
);

const fmtFiles = fmtDone.json?.status === 'completed' ? await collectResults(STEP, fmtDone.json, { subdir: STEP }) : [];
const fbx = fmtData.find((d) => (d.type ?? d.format) === 'fbx') ?? fmtData[0];
const fbxLocal = fmtFiles.find((f) => f.type === 'fbx' || /\.fbx$/i.test(f.download?.path ?? ''));
const fbxMagic = fbxLocal ? sniffFormat(path.join(REPO_ROOT, fbxLocal.download.path)) : null;

const summary = {
  source_job: jobArg,
  source_glb_host: glb.url ? new URL(glb.url).hostname : null,
  format: {
    job_id: fmtId,
    submit_ms: fmtSub.elapsed_ms,
    status: fmtDone.json?.status,
    poll_count: fmtDone.poll_count,
    total_ms: fmtDone.total_ms,
    data: fmtData,
    data_keys: fmtData.map((d) => Object.keys(d).sort()),
    has_preview_image_url: fmtData.map((d) => Boolean(d.preview_image_url)),
    files: fmtFiles,
    fbx_magic: fbxMagic,
  },
};

// ------------------------------- 3. feed the produced FBX to hy-3d-component
if (!skipComponent && fbx?.url && fmtDone.json?.status === 'completed') {
  const compSub = await submit(
    STEP,
    'submit-component-from-format-fbx',
    { model: MODELS.component, file: { url: fbx.url } },
    { note: 'hy-3d-component 吃 hy-3d-format 产出的 fbx（30 积分）' },
  );
  console.log(`[component] submit HTTP ${compSub.http_status} ${compSub.elapsed_ms}ms → ${JSON.stringify(compSub.json).slice(0, 160)}`);
  summary.component = { submit_ms: compSub.elapsed_ms, http_status: compSub.http_status, accepted: isJobCreated(compSub) };
  if (isJobCreated(compSub)) {
    const compId = compSub.json.id;
    charge(STEP, 'hy-3d-component/default', PRICES['hy-3d-component/default'], `component via format fbx job ${compId}`);
    const compDone = await poll(STEP, 'query-component', compId, { model: MODELS.component, intervalMs: 10_000, timeoutMs: 45 * 60_000 });
    const compFiles = compDone.json?.status === 'completed' ? await collectResults(STEP, compDone.json, { subdir: `${STEP}/component` }) : [];
    Object.assign(summary.component, {
      job_id: compId,
      status: compDone.json?.status,
      poll_count: compDone.poll_count,
      total_ms: compDone.total_ms,
      part_count: (compDone.json?.data ?? []).length,
      data_entry_keys: (compDone.json?.data ?? []).map((d) => Object.keys(d).sort()),
      part_names: (compDone.json?.data ?? []).map((d) => new URL(d.url).pathname.split('/').pop()),
      part_sizes: compFiles.map((f) => f.download?.bytes),
      part_glb: compFiles.map((f) => (f.glb ? { tris: f.glb.total_triangles, ext: f.glb.extensionsUsed } : null)),
    });
    console.log(`[component] status=${compDone.json?.status} parts=${(compDone.json?.data ?? []).length}`);
  } else {
    summary.component.response = compSub.json;
  }
}

writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'summary', { kind: 'summary', ...summary });
assertNoKeyLeak();

console.log('\n--- s0c-2 summary ---');
console.log(JSON.stringify({
  format_job: fmtId,
  format_data_keys: summary.format.data_keys,
  format_data: summary.format.data,
  format_ms: summary.format.total_ms,
  format_polls: summary.format.poll_count,
  fbx_magic: summary.format.fbx_magic,
  component: summary.component ? { status: summary.component.status, parts: summary.component.part_count } : null,
}, null, 2));
