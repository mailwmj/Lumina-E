import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const UPDATE_BASE_URL = 'https://luminae.wmj.lol/updates';
export const UPDATE_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function versionFromTag(tag) {
  if (!UPDATE_TAG_PATTERN.test(tag)) throw new Error(`Expected a release tag vX.Y.Z, got ${JSON.stringify(tag)}`);
  return tag.slice(1);
}

export function updateAssetNames(version) {
  return {
    windows: `Lumina_${version}_x64-setup.exe`,
    macos: `Lumina_${version}_universal.app.tar.gz`,
  };
}

export function readSignedAsset(dir, file) {
  return { file, signature: fs.readFileSync(path.join(dir, `${file}.sig`), 'utf8') };
}

export function buildUpdateManifest({ version, notes, pubDate, baseUrl, windows, macos }) {
  if (!windows?.signature?.trim() || !macos?.signature?.trim()) {
    throw new Error('Windows and macOS signatures are required');
  }
  const platform = ({ file, signature }) => ({ url: `${baseUrl}/v${version}/${file}`, signature });
  const macosPlatform = platform(macos);
  return {
    version,
    notes,
    pub_date: pubDate,
    platforms: {
      'windows-x86_64': platform(windows),
      'darwin-aarch64': macosPlatform,
      'darwin-x86_64': macosPlatform,
    },
  };
}

function main(args) {
  if (args.length !== 4 || args.some((arg) => arg === '')) {
    throw new Error('Usage: node scripts/updateManifest.mjs vX.Y.Z <windows-dir> <macos-dir> <output.json>');
  }
  const [tag, windowsDir, macosDir, output] = args;
  const version = versionFromTag(tag);
  const files = updateAssetNames(version);
  const manifest = buildUpdateManifest({
    version,
    notes: fs.readFileSync(new URL(`../docs/releases/${tag}.md`, import.meta.url), 'utf8').trim(),
    pubDate: new Date().toISOString(),
    baseUrl: UPDATE_BASE_URL,
    windows: readSignedAsset(windowsDir, files.windows),
    macos: readSignedAsset(macosDir, files.macos),
  });
  fs.writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2));
}
