#!/usr/bin/env node

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import process from "node:process";
import { releaseNotesProblems } from "./releaseNotes.mjs";
import { selectReleaseBaseline, validateReleaseVersion } from "./releaseVersion.mjs";

const VALID_BUMPS = new Set(["major", "minor", "patch"]);
const VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(command, options = {}) {
  return execSync(command, { stdio: "pipe", encoding: "utf8", ...options }).trim();
}

function runStreaming(command, args = []) {
  execFileSync(command, args, { stdio: "inherit" });
}

function resolveRepoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function parseVersion(version) {
  const [core] = version.split("-", 1);
  const parts = core.split(".");
  if (parts.length !== 3) {
    fail(`Invalid current version in package.json: ${version}`);
  }
  const [major, minor, patch] = parts.map((item) => Number(item));
  if ([major, minor, patch].some((item) => Number.isNaN(item))) {
    fail(`Invalid numeric version in package.json: ${version}`);
  }
  return { major, minor, patch };
}

function bumpVersion(currentVersion, bumpType) {
  const parsed = parseVersion(currentVersion);
  if (bumpType === "major") {
    return `${parsed.major + 1}.0.0`;
  }
  if (bumpType === "minor") {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

function committedReleaseNotes(tag, args) {
  const file = `docs/releases/${tag}.md`;
  if (args.length && (args.length !== 2 || args[0] !== "--notes-file" ||
      path.resolve(args[1]) !== path.resolve(file))) {
    fail(`Use the versioned release notes: --notes-file ${file}`);
  }
  let notes;
  try {
    notes = execFileSync("git", ["show", `HEAD:${file}`], { encoding: "utf8", stdio: "pipe" });
  } catch {
    fail(`Commit ${file} before releasing ${tag}.`);
  }
  const problems = releaseNotesProblems(notes);
  if (problems.length) fail(`${file}: ${problems.join("\n")}`);
  return notes.trim();
}

function writeTempNotesFile(filePath, notes) {
  fs.writeFileSync(filePath, `${notes.trim()}\n`, "utf8");
}

function getReleaseVersions() {
  const localTags = execFileSync("git", ["tag", "-l", "v*"], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter((tag) => tag.startsWith("v") && VERSION_PATTERN.test(tag.slice(1)))
    .map((tag) => tag.slice(1))
    .filter(Boolean);

  let remoteTags;
  try {
    remoteTags = execFileSync("git", ["ls-remote", "--tags", "origin", "v*"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split(/\r?\n/)
      .map((line) => line.match(/\srefs\/tags\/v([^\s^]+)$/)?.[1])
      .filter((version) => version && VERSION_PATTERN.test(version))
      .filter(Boolean);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`Unable to read release tags from origin; refusing to use a stale version baseline. ${detail}`);
  }

  return [...localTags, ...remoteTags];
}

const repoRoot = resolveRepoRoot();
process.chdir(repoRoot);

const [versionArg, ...args] = process.argv.slice(2);
if (!versionArg) {
  fail("Usage: npm run release -- <patch|minor|major|x.y.z> [--notes-file docs/releases/vX.Y.Z.md]");
}

const status = run("git status --porcelain");
if (status) {
  fail("Working tree is not clean. Please commit or stash changes before release.");
}

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const currentVersion = packageJson.version;

const releaseVersions = getReleaseVersions();
const nextVersion = VALID_BUMPS.has(versionArg)
  ? bumpVersion(selectReleaseBaseline(releaseVersions, currentVersion), versionArg)
  : versionArg;

if (!VERSION_PATTERN.test(nextVersion)) {
  fail(`Invalid target version: ${nextVersion}`);
}

try {
  validateReleaseVersion(nextVersion, releaseVersions, currentVersion);
} catch (error) {
  fail(error.message);
}

const branch = run("git rev-parse --abbrev-ref HEAD");
if (!branch || branch === "HEAD") {
  fail("Detached HEAD is not supported for release. Please checkout a branch first.");
}

const tag = `v${nextVersion}`;
const notes = committedReleaseNotes(tag, args);
const tempNotesFile = path.join(repoRoot, ".release-notes.tmp.md");

runStreaming(process.execPath, ["scripts/sync-version.mjs", nextVersion]);

runStreaming("git", [
  "add",
  "package.json",
  "package-lock.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "src-tauri/tauri.conf.json",
]);
runStreaming("git", ["commit", "-m", `chore(release): 发布 ${tag}`]);
try {
  writeTempNotesFile(tempNotesFile, notes);
  runStreaming("git", ["tag", "-a", tag, "-F", tempNotesFile, "--cleanup=verbatim"]);
} finally {
  fs.rmSync(tempNotesFile, { force: true });
}
runStreaming("git", ["push", "--atomic", "origin", branch, tag]);

console.log(`Release triggered: ${tag}`);
console.log(`After build.yml succeeds: npm run release:publish-update -- ${tag}`);
console.log(`If the tag did not start a build: gh workflow run build.yml --ref ${tag} -f release_tag=${tag} -F release_notes=@docs/releases/${tag}.md`);
