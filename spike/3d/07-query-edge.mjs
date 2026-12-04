/**
 * Step 7 — query edge cases (free):
 *   a) a non-existent job id                       → error shape
 *   b) repeat query of an already-completed id     → same payload? in_progress?
 *   c) cross-model query (component id with 3.6)   → optional, only if an id is given
 *   d) 429 handling: any recorded Retry-After from earlier polls is reported
 *
 * Usage: node 07-query-edge.mjs [--completed-id <id>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR, MODELS, assertNoKeyLeak, query, readJson, record, writeJson } from './lib.mjs';

const STEP = '07';

const argIdx = process.argv.indexOf('--completed-id');
const explicitId = argIdx > 0 ? process.argv[argIdx + 1] : null;

function stepJobId(step) {
  const f = path.join(OUT_DIR, step, 'result.json');
  if (!fs.existsSync(f)) return null;
  return readJson(f).job_id ?? null;
}

const completedId = explicitId ?? stepJobId('02');

const results = {};

// a) non-existent id
results.missing = await query(STEP, 'missing-id', { model: MODELS.hy36, id: '999999999999999999' }, {
  note: '不存在的 id，记录错误结构',
});
// a2) malformed id (not numeric)
results.malformed = await query(STEP, 'malformed-id', { model: MODELS.hy36, id: 'not-a-job-id' }, {
  note: '非法 id 形态',
});

// b) repeat query of a completed job, twice, to see if the response is stable
if (completedId) {
  results.repeat_1 = await query(STEP, 'repeat-1', { model: MODELS.hy36, id: completedId }, {
    note: `重复查询已完成任务 ${completedId}（第 1 次重查）`,
  });
  results.repeat_2 = await query(STEP, 'repeat-2', { model: MODELS.hy36, id: completedId }, {
    note: `重复查询已完成任务 ${completedId}（第 2 次重查）`,
  });
}

// c) cross-model query: same id under a different model
if (completedId) {
  results.cross_model = await query(STEP, 'cross-model', { model: MODELS.component, id: completedId }, {
    note: '用 hy-3d-component 查询 3.6 的任务 id',
  });
}

// d) collect any Retry-After seen during polling
const rateLimits = [];
const recordsDir = path.join(OUT_DIR, 'records');
if (fs.existsSync(recordsDir)) {
  for (const f of fs.readdirSync(recordsDir)) {
    if (!f.endsWith('.json')) continue;
    const rec = readJson(path.join(recordsDir, f));
    for (const a of rec.attempts ?? []) {
      if (a.http_status === 429) rateLimits.push({ file: f, attempt: a.n, retry_after: a.retry_after });
    }
    if (rec.http_status === 429) rateLimits.push({ file: f, retry_after: rec.response_headers?.['retry-after'] });
  }
}

const summary = {
  completed_id_used: completedId,
  responses: Object.fromEntries(
    Object.entries(results).filter(([, v]) => v).map(([k, v]) => [
      k,
      {
        http_status: v.http_status,
        status: v.json?.status ?? null,
        error: v.json?.error ?? null,
        data_count: Array.isArray(v.json?.data) ? v.json.data.length : undefined,
        completed_at: v.json?.completed_at,
        created_at: v.json?.created_at,
        elapsed_ms: v.elapsed_ms,
      },
    ]),
  ),
  rate_limits: rateLimits,
};
writeJson(path.join(OUT_DIR, STEP, 'result.json'), summary);
record(STEP, 'summary', { kind: 'summary', ...summary });
assertNoKeyLeak();

console.log('\n--- step 7 summary ---');
for (const [k, v] of Object.entries(summary.responses)) {
  console.log(
    `${k}: HTTP ${v.http_status} status=${v.status ?? '-'} code=${v.error?.code ?? '-'} msg=${JSON.stringify(v.error?.message_zh ?? v.error?.message ?? '')} data=${v.data_count ?? '-'}`,
  );
}
console.log(`429 seen: ${rateLimits.length}`);
