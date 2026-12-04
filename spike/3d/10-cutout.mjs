/**
 * S0c-1 — TokenHub AI 抠图（image-cutout）实测。
 *
 * 协议（docs 1823/141384）：
 *   POST {BASE}/v1/wand/tool/image-cutout          {"image_url": <url | data:image/...;base64,...>, "version": "1.0-lite" | "1.0-flash"}
 *   GET  {BASE}/v1/wand/tool/image-cutout/tasks/{task_id}
 *   → status(queued/in_progress/completed/failed) / progress / output.file_url / error.code，异步需轮询
 *
 * 本轮跑 4 个任务（≤ 预算：抠图按 tokens 计费，约 0.009–0.16 元/张，不占 3D 积分）：
 *   1) 带背景图 front_bg.png + 1.0-lite
 *   2) 带背景图 front_bg.png + 1.0-flash
 *   3) 纯透明底 PNG（front_transparent.png）+ 1.0-flash
 *   4) 超大图 6000×4000 JPEG + 1.0-flash
 *
 * 输出：out/10/result.json（提交/查询完整响应、耗时、轮询次数、下载文件、URL host），
 *       图片本身落在 out/10/downloads/，透明度分析由 10b-analyze-cutout.py 负责。
 *
 * Usage: node 10-cutout.mjs [--only lite|flash|transparent|big]
 */

import path from 'node:path';
import { OUT_DIR, assertNoKeyLeak, pollCutout, queryCutout, record, submitCutout, download, writeJson } from './lib.mjs';
import fs from 'node:fs';

const STEP = '10';
const INPUTS = path.join(OUT_DIR, STEP, 'inputs');
const DOWNLOADS = path.join(OUT_DIR, STEP, 'downloads');

const dataUri = (file, mime) => `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;

const CASES = [
  {
    key: 'lite',
    label: 'bg-1.0-lite',
    note: '带背景图 + 基础版 1.0-lite',
    file: 'assets/front_bg.png',
    version: '1.0-lite',
  },
  {
    key: 'flash',
    label: 'bg-1.0-flash',
    note: '带背景图 + 标准版 1.0-flash',
    file: 'assets/front_bg.png',
    version: '1.0-flash',
  },
  { key: 'transparent', label: 'transparent-1.0-flash', note: '纯透明底图 + 1.0-flash', file: 'out/10/inputs/front_transparent.png', version: '1.0-flash' },
  { key: 'big', label: 'big6000x4000-1.0-flash', note: '6000×4000 JPEG + 1.0-flash', file: 'out/10/inputs/front_big_6000x4000.jpg', version: '1.0-flash' },
];

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const selected = only ? CASES.filter((c) => c.key === only) : CASES;

const SPIKE = path.join(OUT_DIR, '..');
const resolve = (p) => (path.isAbsolute(p) ? p : path.join(SPIKE, p));

const results = [];

for (const c of selected) {
  const file = resolve(c.file);
  const mime = file.endsWith('.jpg') || file.endsWith('.jpeg') ? 'image/jpeg' : 'image/png';
  const bytes = fs.statSync(file).size;
  const uri = dataUri(file, mime);
  console.log(`\n=== ${c.label} (${path.basename(file)}, ${bytes} B, dataURI ${(uri.length / 1024).toFixed(0)} KiB)`);

  const body = { image_url: uri, version: c.version };
  const sub = await submitCutout(STEP, `submit-${c.label}`, body, {
    note: `${c.note}; image=${path.basename(file)} ${bytes}B, data:URI (base64 截断)`,
  });
  const err = sub.json?.error;
  console.log(`submit HTTP ${sub.http_status} ${sub.elapsed_ms}ms → ${JSON.stringify(sub.json).slice(0, 220)}`);

  const taskId = sub.json?.task_id ?? sub.json?.id ?? sub.json?.data?.task_id;
  const entry = {
    case: c.key,
    label: c.label,
    version: c.version,
    input: { file: path.basename(file), mime, bytes, data_uri_chars: uri.length },
    submit: {
      http_status: sub.http_status,
      elapsed_ms: sub.elapsed_ms,
      response_keys: sub.json ? Object.keys(sub.json) : null,
      response: sub.json,
      error: err ?? null,
    },
    task_id: taskId ?? null,
  };

  if (!taskId) {
    console.log('!! no task id in submit response');
    results.push(entry);
    continue;
  }

  const done = await pollCutout(STEP, `task-${c.label}`, taskId);
  const statuses = [...new Set(done.attempts.map((a) => a.status))];
  const fileUrl = done.json?.output?.file_url ?? done.json?.output?.url ?? null;
  console.log(
    `task ${taskId}: status=${done.json?.status} polls=${done.poll_count} total=${(done.total_ms / 1000).toFixed(1)}s ` +
      `statuses=${statuses.join('→')} file_url=${fileUrl ? 'yes' : 'no'} error=${done.json?.error?.code ?? '-'}`,
  );

  entry.task = {
    status: done.json?.status,
    poll_count: done.poll_count,
    total_ms: done.total_ms,
    observed_statuses: statuses,
    response_keys: done.json ? Object.keys(done.json) : null,
    full_response: done.json,
    attempts: done.attempts,
  };

  if (fileUrl) {
    const u = new URL(fileUrl);
    entry.result = {
      host: u.hostname,
      path_head: u.pathname.split('/').slice(0, 3).join('/'),
      query_param_names: [...u.searchParams.keys()],
    };
    try {
      const dl = await download(fileUrl, path.join(DOWNLOADS, `${c.key}${path.extname(u.pathname) || '.png'}`));
      entry.result.download = dl;
    } catch (e) {
      entry.result.download_error = String(e.message || e);
    }
  }
  results.push(entry);
}

writeJson(path.join(OUT_DIR, STEP, 'result.json'), { cases: results });
record(STEP, 'summary', {
  kind: 'summary',
  cases: results.map((r) => ({
    case: r.case,
    version: r.version,
    submit_http: r.submit.http_status,
    submit_keys: r.submit.response_keys,
    submit_error: r.submit.error,
    submit_ms: r.submit.elapsed_ms,
    task_status: r.task?.status,
    poll_count: r.task?.poll_count,
    total_ms: r.task?.total_ms,
    result_host: r.result?.host,
    result_bytes: r.result?.download?.bytes,
  })),
});
assertNoKeyLeak();
console.log('\n--- cutout summary ---');
for (const r of results) {
  console.log(
    `${r.label}: submit ${r.submit.http_status}${r.submit.error ? `/${r.submit.error.code}` : ''} → task ${r.task?.status ?? 'n/a'}` +
      ` ${r.task?.poll_count ?? 0} polls ${((r.task?.total_ms ?? 0) / 1000).toFixed(1)}s → ${r.result?.download?.bytes ?? '-'} B`,
  );
}
