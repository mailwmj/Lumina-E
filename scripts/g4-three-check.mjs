#!/usr/bin/env node
// G4 探针：用 three 的 GLTFLoader 解析客户端落盘的 GLB（Node 下用最小 image bitmap 桩）。
// 用法：node scripts/g4-three-check.mjs <file.glb>
// 输出 JSON：{ file, bytes, loader_ok, meshes, nodes, animations, error }

import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  process.stderr.write('usage: node scripts/g4-three-check.mjs <file.glb>\n');
  process.exit(2);
}

globalThis.self = globalThis;
if (typeof globalThis.createImageBitmap === 'undefined') {
  globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
}

const { GLTFLoader } = await import(new URL('../node_modules/three/examples/jsm/loaders/GLTFLoader.js', import.meta.url));

const bytes = fs.readFileSync(file);
const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const loader = new GLTFLoader();

const result = await new Promise((resolve) => {
  loader.parse(buffer, '', (gltf) => resolve({ ok: true, gltf }), (error) => resolve({ ok: false, error }));
});

let summary;
if (result.ok) {
  let meshes = 0;
  let triangles = 0;
  result.gltf.scene.traverse((node) => {
    if (node.isMesh) {
      meshes += 1;
      const index = node.geometry?.index;
      const position = node.geometry?.attributes?.position;
      const count = index ? index.count : (position ? position.count : 0);
      triangles += Math.floor(count / 3);
    }
  });
  summary = {
    file,
    bytes: bytes.length,
    loader_ok: true,
    meshes,
    triangles,
    animations: result.gltf.animations?.length ?? 0,
  };
} else {
  summary = {
    file,
    bytes: bytes.length,
    loader_ok: false,
    error: String(result.error?.message ?? result.error),
  };
}
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
process.exit(summary.loader_ok ? 0 : 1);
