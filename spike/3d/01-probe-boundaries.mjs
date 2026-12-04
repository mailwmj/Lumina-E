/**
 * Step 1 — free boundary probes (all of these should be rejected, so no credits).
 *
 * Rejections do not bill (docs: 生成失败的任务不扣积分, and parameter validation
 * happens before a job is created). Every probe is submitted on its own so the
 * error body can be compared one-to-one.
 *
 * Usage: node 01-probe-boundaries.mjs
 */

import { assetBase64, charge, assertNoKeyLeak, isJobCreated, MODELS, submit } from './lib.mjs';

const STEP = '01';

const FRONT_B64 = assetBase64('front.png');

/** Submit one probe, print a one-line verdict. */
async function probe(label, body, { expect = 'reject', token } = {}) {
  const res = await submit(STEP, label, body, {
    token,
    note: expect === 'reject' ? 'expected rejection (no credits)' : 'accepted',
  });
  const err = res.json?.error;
  // HTTP 200 + status:"failed" + error{} is how the API reports bad parameters.
  const accepted = isJobCreated(res);
  const verdict = accepted ? (expect === 'reject' ? '!! UNEXPECTED ACCEPT' : 'accepted') : 'rejected';
  console.log(
    `${verdict.padEnd(22)} ${label.padEnd(28)} HTTP ${res.http_status}` +
      (err ? ` code=${err.code} type=${err.type} msg=${JSON.stringify(err.message_zh || err.message)}` : '') +
      ` (${res.elapsed_ms}ms)`,
  );
  if (accepted && expect === 'reject') {
    // A job was actually created: it may bill. Report it, never poll it here.
    charge(STEP, `unexpected-accept:${label}`, 25, 'probe unexpectedly created a job (upper bound)');
    console.log(`   id=${res.json?.id} → inspect manually, treat as 25 credits`);
  }
  return { label, http_status: res.http_status, error: err ? { code: err.code, type: err.type, source: err.source, message: err.message, message_zh: err.message_zh, request_id: err.request_id } : null, accepted, elapsed_ms: res.elapsed_ms };
}

const summary = [];

// 1a. invalid API key → expect 401
summary.push(
  await probe(
    'bad-key',
    { model: MODELS.hy36, prompt: '一个红色的圆柱形杯子' },
    { token: 'sk-invalid000000000000000000000000000000', expect: 'reject' },
  ),
);

// 1b. prompt + image together → expect 400 (documented: 不能同时存在)
summary.push(
  await probe('prompt-plus-image', {
    model: MODELS.hy36,
    prompt: '一个玩具机器人',
    image_base64: FRONT_B64,
  }),
);

// 1c. generate_type=LowPoly → expect 400 (3.6 只支持 Normal/Geometry, 区分大小写)
summary.push(
  await probe('generate-type-lowpoly', {
    model: MODELS.hy36,
    image_base64: FRONT_B64,
    generate_type: 'LowPoly',
  }),
);

// 1d. face_count=500 → expect 400 (范围 [1000, 2000000])
summary.push(
  await probe('face-count-500', {
    model: MODELS.hy36,
    image_base64: FRONT_B64,
    generate_type: 'Geometry',
    face_count: 500,
  }),
);

// 1e. style + image input → expect 400 (style 仅文本输入)
summary.push(
  await probe('style-with-image', {
    model: MODELS.hy36,
    image_base64: FRONT_B64,
    style: 'cartoon',
  }),
);

// 1f. ao_strength + single image → expect 400 (仅多图 Normal)
summary.push(
  await probe('ao-strength-single-image', {
    model: MODELS.hy36,
    image_base64: FRONT_B64,
    generate_type: 'Normal',
    ao_strength: 0.5,
  }),
);

// Bonus, free: lowercase result_format (docs print lowercase, the API wants uppercase)
summary.push(
  await probe('lowercase-result-format', {
    model: MODELS.hy36,
    image_base64: FRONT_B64,
    generate_type: 'Geometry',
    result_format: 'fbx',
  }),
);

// Bonus, free: unknown model id → expect 400/404
summary.push(
  await probe('unknown-model', {
    model: 'hy-3d-does-not-exist',
    image_base64: FRONT_B64,
  }),
);

assertNoKeyLeak();
console.log('\n--- step 1 summary ---');
for (const s of summary) {
  console.log(`${s.label}: HTTP ${s.http_status} code=${s.error?.code ?? '-'} accepted=${s.accepted}`);
}
