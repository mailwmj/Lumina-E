import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  UPDATE_BASE_URL, UPDATE_TAG_PATTERN, buildUpdateManifest, readSignedAsset, updateAssetNames, versionFromTag,
} from './updateManifest.mjs';

const REMOTE_DIR = '/srv/lumina-updates';
const REMOTE_PATTERN = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const MANIFEST_FILE = 'latest.json';

function validateDownload(manifestPath, version, dir, { windows, macos }) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest?.version !== version) throw new Error(`Manifest version does not match v${version}`);

  const { platforms: expected } = buildUpdateManifest({
    version,
    notes: manifest.notes,
    pubDate: manifest.pub_date,
    baseUrl: UPDATE_BASE_URL,
    windows: readSignedAsset(dir, windows),
    macos: readSignedAsset(dir, macos),
  });
  const { platforms } = manifest;
  if (!platforms || Object.keys(platforms).length !== Object.keys(expected).length) {
    throw new Error('Manifest must contain all three supported platforms');
  }
  for (const [target, { url, signature }] of Object.entries(expected)) {
    const actual = platforms[target];
    if (actual?.url !== url) throw new Error(`Manifest URL mismatch for ${target}; expected ${url}`);
    if (actual.signature !== signature) throw new Error(`Manifest signature mismatch for ${target}`);
  }
}

function copyToRemote(run, sources, destination) {
  run('rsync', ['--perms', '--chmod=F644', '--', ...sources, destination]);
}

function verifyPublicPackage(run, url, size) {
  const response = run('curl', [
    '-q', '--silent', '--show-error', '--head', '--max-time', '30', '--output', os.devNull,
    '--write-out', '%{http_code} %header{content-length}', '--', url,
  ]);
  const match = /^200 (\d+)$/.exec(response);
  if (!match || BigInt(match[1]) !== size) {
    throw new Error(`Public HEAD for ${url}: expected HTTP 200 and Content-Length ${size}, got ${JSON.stringify(response)}`);
  }
}

function newestFirst(left, right) {
  for (let i = 0; i < 3; i++) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] > right.parts[i] ? -1 : 1;
  }
  return 0;
}

function expiredVersions(run, remote, tag) {
  const dirs = run('ssh', [remote, `find ${REMOTE_DIR} -mindepth 1 -maxdepth 1 -type d -name 'v*' -printf '%f\\0'`]);
  const versions = dirs.split('\0').flatMap((name) => {
    const match = UPDATE_TAG_PATTERN.exec(name);
    return match ? [{ name, parts: match.slice(1).map(BigInt) }] : [];
  }).sort(newestFirst);
  if (!versions.slice(0, 3).some(({ name }) => name === tag)) {
    throw new Error(`Cannot publish ${tag}: it is not among the three versions kept by retention`);
  }
  return versions.slice(3).map(({ name }) => `${REMOTE_DIR}/${name}`);
}

export function publishUpdate({ tag, remote, downloadDir, run }) {
  const version = versionFromTag(tag);
  const assetNames = updateAssetNames(version);
  const packages = Object.values(assetNames);
  const files = packages.flatMap((file) => [file, `${file}.sig`]);
  const local = (file) => path.join(downloadDir, file);
  const manifestPath = local(MANIFEST_FILE);
  run('gh', [
    'release', 'download', tag, '--dir', downloadDir,
    ...[MANIFEST_FILE, ...files].flatMap((file) => ['--pattern', file]),
  ]);
  validateDownload(manifestPath, version, downloadDir, assetNames);
  const sizes = packages.map((file) => fs.statSync(local(file), { bigint: true }).size);

  copyToRemote(run, files.map(local), `${remote}:${REMOTE_DIR}/${tag}/`);
  packages.forEach((file, index) => verifyPublicPackage(run, `${UPDATE_BASE_URL}/${tag}/${file}`, sizes[index]));

  const expired = expiredVersions(run, remote, tag);
  const manifest = `${REMOTE_DIR}/${MANIFEST_FILE}`;
  const staged = `${manifest}.tmp`;
  copyToRemote(run, [manifestPath], `${remote}:${staged}`);
  run('ssh', [remote, `mv -f -- ${staged} ${manifest}`]);
  if (expired.length > 0) run('ssh', [remote, `rm -rf -- ${expired.join(' ')}`]);
}

function runCommand(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function main(args, remote) {
  if (args.length !== 1) throw new Error('Usage: npm run release:publish-update -- vX.Y.Z');
  if (!REMOTE_PATTERN.test(remote)) throw new Error('LUMINA_UPDATE_REMOTE must be an SSH host or user@host');
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumina-update-'));
  try {
    publishUpdate({ tag: args[0], remote, downloadDir, run: runCommand });
  } finally {
    fs.rmSync(downloadDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2), process.env.LUMINA_UPDATE_REMOTE ?? 'tokyo');
}
