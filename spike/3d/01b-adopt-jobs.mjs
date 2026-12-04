/**
 * Step 1b — adopt jobs that step 1 accidentally created (free to poll).
 *
 * During the "should be rejected" probes the API accepted two payloads that the
 * docs say it must refuse:
 *   - generate_type=LowPoly  (3.6 docs: 不支持其他取值)
 *   - ao_strength + 单图输入  (3.6 docs: 单图不支持，传入时拒绝提交)
 * Both returned a real job id, so they may be billed. Polling them costs
 * nothing and tells us (a) whether they really generate, (b) what they return,
 * which is the cheapest way to learn how the platform bills/accepted the params.
 *
 * Usage: node 01b-adopt-jobs.mjs [id …]     (defaults to the two ids below)
 */

import path from 'node:path';
import { OUT_DIR, MODELS, assertNoKeyLeak, charge, collectResults, poll, record, writeJson } from './lib.mjs';

const STEP = '01b';

const ADOPTED = [
  {
    id: '1520457086416076800',
    label: 'lowpoly-accepted',
    request: { generate_type: 'LowPoly' },
    note: 'probe generate_type=LowPoly was accepted (docs say unsupported)',
    billed_upper_bound: 55,
  },
  {
    id: '1520457092346978304',
    label: 'ao-single-accepted',
    request: { generate_type: 'Normal', ao_strength: 0.5 },
    note: 'probe ao_strength + single image was accepted (docs say rejected)',
    billed_upper_bound: 55,
  },
];

const ids = process.argv.slice(2);
const targets = ids.length
  ? ids.map((id) => ADOPTED.find((a) => a.id === id) ?? { id, label: `adopted-${id}`, note: 'adopted job' })
  : ADOPTED;

const summary = [];

for (const t of targets) {
  console.log(`\n[poll] ${t.label} ${t.id}`);
  const done = await poll(STEP, t.label, t.id, { model: MODELS.hy36, intervalMs: 15_000, timeoutMs: 60 * 60_000 });
  console.log(`[poll] status=${done.json?.status} polls=${done.poll_count} total=${(done.total_ms / 1000).toFixed(0)}s`);
  const files = done.json?.status === 'completed' ? await collectResults(STEP, done.json, { subdir: `${STEP}/${t.label}` }) : [];
  summary.push({
    ...t,
    status: done.json?.status,
    error: done.json?.error ?? null,
    poll_count: done.poll_count,
    total_ms: done.total_ms,
    data: done.json?.data ?? [],
    data_types: (done.json?.data ?? []).map((d) => d.type),
    files: files.map((f) => ({
      index: f.index,
      type: f.type,
      bytes: f.download?.bytes,
      container: f.download?.container,
      glb: f.glb ? { extensionsUsed: f.glb.extensionsUsed, counts: f.glb.counts, total_triangles: f.glb.total_triangles } : undefined,
    })),
  });
  if (done.json?.status === 'failed') {
    console.log('[billing] failed job → no credits charged (docs: 生成失败的任务不扣积分)');
  } else if (done.json?.status === 'completed') {
    charge(STEP, 'hy-3d-3.6/normal-single', 55, `adopted probe job ${t.id} completed (upper bound: Normal single)`);
  }
}

writeJson(path.join(OUT_DIR, STEP, 'result.json'), { jobs: summary });
record(STEP, 'summary', { kind: 'summary', jobs: summary });
assertNoKeyLeak();
console.log('\n--- step 1b summary ---');
for (const s of summary) {
  console.log(`${s.label}: status=${s.status ?? '?'} err=${s.error?.code ?? '-'} data=${(s.data_types ?? []).join('+') || '-'}`);
}
