/**
 * Step 3 — parse every .glb produced by the earlier steps (step 2, 5, 6 …) and
 * report the glTF JSON chunk: extensionsUsed/Required, Draco / BasisU / meshopt
 * flags, mesh / primitive / material / texture counts.
 *
 * Free: reads local files only.
 *
 * Usage: node 03-inspect-glb.mjs [paths…]
 */

import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR, REPO_ROOT, SPIKE_DIR, assertNoKeyLeak, inspectGlb, inspectGlbFile, record, writeJson } from './lib.mjs';

const STEP = '03';

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const explicit = process.argv.slice(2);
const files = explicit.length
  ? explicit.map((p) => path.resolve(SPIKE_DIR, p))
  : walk(OUT_DIR).filter((p) => p.toLowerCase().endsWith('.glb'));

if (!files.length) {
  console.log('no .glb files under out/ yet — run 02/04/05/06 first (a run that only asked for result_format=fbx yields no glb).');
  process.exit(0);
}

const reports = [];
for (const file of files) {
  const rel = path.relative(REPO_ROOT, file);
  const st = fs.statSync(file);
  let info;
  try {
    info = inspectGlbFile(file);
  } catch (e) {
    reports.push({ file: rel, bytes: st.size, error: String(e.message || e) });
    console.log(`!! ${rel}: ${e.message}`);
    continue;
  }
  reports.push({ ...info, bytes: st.size });
  const f = info.flags;
  console.log(
    `\n${rel} (${(st.size / 1024 / 1024).toFixed(2)} MiB)\n` +
      `  generator=${info.generator ?? '-'} asset=${info.asset_version}\n` +
      `  extensionsUsed=[${info.extensionsUsed.join(', ')}]\n` +
      `  extensionsRequired=[${info.extensionsRequired.join(', ')}]\n` +
      `  draco=${f.KHR_draco_mesh_compression} basisu=${f.KHR_texture_basisu} meshopt=${f.EXT_meshopt_compression}\n` +
      `  meshes=${info.counts.meshes} primitives=${info.counts.primitives} materials=${info.counts.materials}` +
      ` textures=${info.counts.textures} images=${info.counts.images} nodes=${info.counts.nodes}\n` +
      `  vertices=${info.total_vertices} triangles=${info.total_triangles}\n` +
      `  materials=[${info.materials.map((m) => m.name || 'unnamed').join(', ')}]`,
  );
}

const outFile = path.join(OUT_DIR, STEP, 'inspect.json');
writeJson(outFile, { generated_at: new Date().toISOString(), files: reports });
record(STEP, 'glb-inspect', { kind: 'inspect', file_count: reports.length, outFile: path.relative(REPO_ROOT, outFile) });
assertNoKeyLeak();
console.log(`\n→ ${path.relative(REPO_ROOT, outFile)}`);
