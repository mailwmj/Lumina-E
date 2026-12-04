/**
 * S0c-3 — 用错误的 `model` 去 query 别的模型的任务 id，确认报错形态（免费）。
 *
 * 已知现象（§7）：用 hy-3d-component 查 3.6 的任务 → 200 + `FailedOperation.ServerError`
 * 中文「算法服务异常」（不是 JobNotFound），对排查很不友好。这里把「同一 id × 不同 model」
 * 与「不存在的 id × 各 model」都测一遍，确认是否是模型维度上的通用行为。
 *
 * Usage: node 12-cross-query.mjs [--id 1520461227314003968]
 */

import path from 'node:path';
import { OUT_DIR, MODELS, assertNoKeyLeak, query, record, writeJson } from './lib.mjs';

const STEP = '12';
const argId = process.argv.includes('--id') ? process.argv[process.argv.indexOf('--id') + 1] : '1520461227314003968';

const cases = [
  ['3.6 id + component model', { model: MODELS.component, id: argId }],
  ['3.6 id + format model', { model: MODELS.format, id: argId }],
  ['3.6 id + 3.6 model（对照）', { model: MODELS.hy36, id: argId }],
  ['不存在的 id + component model', { model: MODELS.component, id: '999999999999999999' }],
  ['不存在的 id + format model', { model: MODELS.format, id: '999999999999999999' }],
];

const out = [];
for (const [label, body] of cases) {
  const res = await query(STEP, label.replace(/[^\w]+/g, '-'), body, { note: label });
  const e = res.json?.error;
  console.log(
    `${label}: HTTP ${res.http_status} status=${res.json?.status ?? '-'} code=${e?.code ?? '-'} type=${e?.type ?? '-'} msg=${JSON.stringify(e?.message_zh ?? '')} data=${(res.json?.data ?? []).length}`,
  );
  out.push({
    label,
    request: body,
    http_status: res.http_status,
    status: res.json?.status ?? null,
    error: e ? { code: e.code, type: e.type, message: e.message, message_zh: e.message_zh, source: e.source } : null,
    data_count: Array.isArray(res.json?.data) ? res.json.data.length : undefined,
    elapsed_ms: res.elapsed_ms,
  });
}

writeJson(path.join(OUT_DIR, STEP, 'result.json'), { cases: out });
record(STEP, 'summary', { kind: 'summary', cases: out });
assertNoKeyLeak();
