#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_ALLOWLIST_PATH = path.join(SCRIPT_DIR, 'white-label-allowlist.json');

export const DEFAULT_FORBIDDEN_TERMS = [
  'zntcode',
  'chaomo',
  'ai-media',
  'tokbox',
  'netease',
  'volces',
  'ark.cn-beijing',
  'storyboard-copilot',
  'henjicc',
  'xujunjiex',
  'upstream.invalid',
  'test-key-SENTINEL',
  'seedance',
  'doubao',
  'volcengine',
  'tencentmaas',
  'tokenhub',
  'hy-3d',
  'hunyuan',
  'myqcloud',
  'tencentcos',
];

const MAX_CONTEXT_OUTSIDE_BYTES = 40;
const MAX_PRINTED_MATCHES_PER_FILE_TERM = 10;

function toAsciiLowerBuffer(input) {
  const out = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const b = input[i];
    out[i] = b >= 65 && b <= 90 ? b + 32 : b;
  }
  return out;
}

function sanitizeAsciiSnippet(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 32 && b <= 126) {
      out += String.fromCharCode(b);
    } else if (b === 9 || b === 10 || b === 13) {
      out += ' ';
    } else {
      out += '.';
    }
  }
  return out;
}

function sanitizeUtf16LeSnippet(buf) {
  const text = buf.toString('utf16le');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 32 && code <= 126) {
      out += text[i];
    } else if (code === 9 || code === 10 || code === 13) {
      out += ' ';
    } else {
      out += '.';
    }
  }
  return out;
}

function buildContextSummary(rawBuf, offset, matchLen, encoding) {
  const align = encoding === 'utf16le' ? 2 : 1;
  const alignDown = (n) => n - (n % align);
  const half = alignDown(Math.floor(MAX_CONTEXT_OUTSIDE_BYTES / 2));

  let beforeLen = alignDown(Math.min(offset, half));
  const availableAfter = Math.max(0, rawBuf.length - (offset + matchLen));
  let afterLen = alignDown(Math.min(availableAfter, MAX_CONTEXT_OUTSIDE_BYTES - beforeLen));
  if (afterLen < MAX_CONTEXT_OUTSIDE_BYTES - beforeLen) {
    beforeLen = alignDown(Math.min(offset, MAX_CONTEXT_OUTSIDE_BYTES - afterLen));
  }

  const beforeStart = offset - beforeLen;
  const afterStart = offset + matchLen;
  const sanitize = encoding === 'utf16le' ? sanitizeUtf16LeSnippet : sanitizeAsciiSnippet;
  const before = sanitize(rawBuf.subarray(beforeStart, offset));
  const matched = sanitize(rawBuf.subarray(offset, afterStart));
  const after = sanitize(rawBuf.subarray(afterStart, afterStart + afterLen));

  const prefix = beforeStart > 0 ? '...' : '';
  const suffix = afterStart + afterLen < rawBuf.length ? '...' : '';
  return `${prefix}${before}[${matched}]${after}${suffix}`;
}

function globToRegExp(glob) {
  const normalized = glob.replaceAll('\\', '/');
  let regex = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function globStaticPrefix(glob) {
  const normalized = glob.replaceAll('\\', '/');
  const segments = normalized.split('/');
  const staticSegments = [];
  for (const segment of segments) {
    if (segment.includes('*') || segment.includes('?')) break;
    staticSegments.push(segment);
  }
  return staticSegments.join('/');
}

function loadAllowlist(allowlistPath) {
  if (!allowlistPath || !fs.existsSync(allowlistPath)) {
    return [];
  }
  const raw = fs.readFileSync(allowlistPath, 'utf8');
  const parsed = JSON.parse(raw);
  const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
  if (!Array.isArray(entries)) {
    throw new Error(`Invalid allowlist format in ${allowlistPath}: expected entries array`);
  }
  return entries.map((entry, idx) => {
    if (!entry || typeof entry.glob !== 'string' || !entry.glob.trim()) {
      throw new Error(`Invalid allowlist entry[${idx}] in ${allowlistPath}: missing glob`);
    }
    if (typeof entry.term !== 'string' || !entry.term.trim()) {
      throw new Error(`Invalid allowlist entry[${idx}] in ${allowlistPath}: missing term`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`Invalid allowlist entry[${idx}] in ${allowlistPath}: missing reason`);
    }
    const glob = entry.glob.trim();
    return {
      glob,
      staticPrefix: globStaticPrefix(glob),
      regex: globToRegExp(glob),
      term: entry.term.trim(),
      termLower: entry.term.trim().toLowerCase(),
      reason: entry.reason.trim(),
      hitCount: 0,
    };
  });
}

function resolveTerms(extraTermsEnv) {
  const extra = (extraTermsEnv ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const seen = new Set();
  const terms = [];
  for (const term of [...DEFAULT_FORBIDDEN_TERMS, ...extra]) {
    const lower = term.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const needleUtf8 = toAsciiLowerBuffer(Buffer.from(term, 'utf8'));
    const needleUtf16Le = toAsciiLowerBuffer(Buffer.from(term, 'utf16le'));
    if (needleUtf8.length > 0) {
      terms.push({ label: term, lower, needleUtf8, needleUtf16Le });
    }
  }
  return terms;
}

function toDisplayPath(filePath) {
  const abs = path.resolve(filePath);
  const rel = path.relative(REPO_ROOT, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replaceAll('\\', '/');
  }
  return abs.replaceAll('\\', '/');
}

function collectFiles(targetPaths) {
  const files = [];
  const targetDirs = [];
  const visitedRealDirs = new Set();

  function walk(currentPath) {
    const stat = fs.lstatSync(currentPath);
    if (stat.isSymbolicLink()) {
      let realStat;
      try {
        realStat = fs.statSync(currentPath);
      } catch {
        return;
      }
      if (realStat.isDirectory()) {
        const realPath = fs.realpathSync(currentPath);
        if (visitedRealDirs.has(realPath)) return;
        visitedRealDirs.add(realPath);
        const entries = fs.readdirSync(currentPath).sort();
        for (const entry of entries) {
          walk(path.join(currentPath, entry));
        }
      } else if (realStat.isFile()) {
        files.push(currentPath);
      }
      return;
    }

    if (stat.isDirectory()) {
      const realPath = fs.realpathSync(currentPath);
      if (visitedRealDirs.has(realPath)) return;
      visitedRealDirs.add(realPath);
      const entries = fs.readdirSync(currentPath).sort();
      for (const entry of entries) {
        walk(path.join(currentPath, entry));
      }
      return;
    }

    if (stat.isFile()) {
      files.push(currentPath);
    }
  }

  for (const target of targetPaths) {
    if (!fs.existsSync(target)) {
      throw new Error(`Target path does not exist: ${target}`);
    }
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      targetDirs.push(toDisplayPath(target));
    }
    walk(target);
  }
  return { files, targetDirs };
}

function matchAllowlist(allowlist, displayPath, termLower) {
  return allowlist.find(
    (entry) => entry.termLower === termLower && entry.regex.test(displayPath),
  );
}

function isAllowlistEntryInScope(entry, scannedDisplayPaths, targetDirs, explicitAllowlist) {
  if (explicitAllowlist) return true;
  if (scannedDisplayPaths.some((file) => entry.regex.test(file))) {
    return true;
  }
  if (!entry.staticPrefix) return false;
  return targetDirs.some(
    (dir) => entry.staticPrefix === dir || entry.staticPrefix.startsWith(`${dir}/`),
  );
}

function findEncodedMatches(rawBuf, lowerBuf, needle, termLower, encoding) {
  const matches = [];
  if (needle.length === 0 || lowerBuf.length < needle.length) {
    return matches;
  }
  let searchFrom = 0;
  while (searchFrom <= lowerBuf.length - needle.length) {
    const offset = lowerBuf.indexOf(needle, searchFrom);
    if (offset === -1) break;
    if (encoding === 'utf16le') {
      const decoded = rawBuf.subarray(offset, offset + needle.length).toString('utf16le');
      if (decoded.toLowerCase() !== termLower) {
        searchFrom = offset + 1;
        continue;
      }
    }
    matches.push({ offset, length: needle.length, encoding });
    searchFrom = offset + needle.length;
  }
  return matches;
}

function scanFile(filePath, terms, allowlist) {
  const displayPath = toDisplayPath(filePath);
  const rawBuf = fs.readFileSync(filePath);
  if (rawBuf.length === 0) {
    return { displayPath, violations: [], allowed: [] };
  }

  const lowerBuf = toAsciiLowerBuffer(rawBuf);
  const violations = [];
  const allowed = [];

  for (const term of terms) {
    const utf8Matches = findEncodedMatches(
      rawBuf,
      lowerBuf,
      term.needleUtf8,
      term.lower,
      'utf8',
    );
    const utf16Matches = findEncodedMatches(
      rawBuf,
      lowerBuf,
      term.needleUtf16Le,
      term.lower,
      'utf16le',
    );
    const combined = [...utf8Matches, ...utf16Matches].sort((a, b) => a.offset - b.offset);

    if (combined.length === 0) continue;

    const allowedEntry = matchAllowlist(allowlist, displayPath, term.lower);
    if (allowedEntry) {
      allowedEntry.hitCount += combined.length;
      allowed.push({
        file: displayPath,
        term: term.label,
        count: combined.length,
        firstOffset: combined[0].offset,
        encoding: combined[0].encoding,
        reason: allowedEntry.reason,
      });
    } else {
      const samples = combined.slice(0, MAX_PRINTED_MATCHES_PER_FILE_TERM).map((hit) => ({
        offset: hit.offset,
        encoding: hit.encoding,
        context: buildContextSummary(rawBuf, hit.offset, hit.length, hit.encoding),
      }));
      violations.push({
        file: displayPath,
        term: term.label,
        count: combined.length,
        samples,
      });
    }
  }

  return { displayPath, violations, allowed };
}

function parseArgs(argv) {
  let allowlistPath = DEFAULT_ALLOWLIST_PATH;
  let explicitAllowlist = false;
  const targets = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allowlist') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing value for --allowlist');
      }
      allowlistPath = path.resolve(next);
      explicitAllowlist = true;
      i += 1;
    } else if (arg.startsWith('--allowlist=')) {
      allowlistPath = path.resolve(arg.slice('--allowlist='.length));
      explicitAllowlist = true;
    } else if (arg === '--no-allowlist') {
      allowlistPath = null;
      explicitAllowlist = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-white-label.mjs [--allowlist <file> | --no-allowlist] <path> [path...]',
      );
      process.exit(0);
    } else {
      targets.push(arg);
    }
  }

  if (targets.length === 0) {
    throw new Error(
      'No scan targets provided. Usage: node scripts/check-white-label.mjs <path> [path...]',
    );
  }

  return { allowlistPath, explicitAllowlist, targets };
}

function main() {
  try {
    const { allowlistPath, explicitAllowlist, targets } = parseArgs(process.argv.slice(2));
    const terms = resolveTerms(process.env.WHITE_LABEL_EXTRA_TERMS);
    const allowlist = loadAllowlist(allowlistPath);
    const { files, targetDirs } = collectFiles(targets);

    let totalViolations = 0;
    let totalAllowed = 0;
    const allViolations = [];
    const allAllowed = [];
    const scannedDisplayPaths = [];

    for (const filePath of files) {
      const { displayPath, violations, allowed } = scanFile(filePath, terms, allowlist);
      scannedDisplayPaths.push(displayPath);
      for (const v of violations) {
        totalViolations += v.count;
        allViolations.push(v);
      }
      for (const a of allowed) {
        totalAllowed += a.count;
        allAllowed.push(a);
      }
    }

    const staleEntries = allowlist.filter(
      (entry) =>
        entry.hitCount === 0 &&
        isAllowlistEntryInScope(entry, scannedDisplayPaths, targetDirs, explicitAllowlist),
    );

    if (allAllowed.length > 0) {
      console.log(`White-label scan allowlisted matches (${totalAllowed} occurrences):`);
      for (const item of allAllowed) {
        console.log(
          `  [ALLOW] ${item.file} @ offset ${item.firstOffset} [${item.encoding}] | term="${item.term}" (${item.count}x) | reason: ${item.reason}`,
        );
      }
    }

    if (allViolations.length > 0) {
      console.error(
        `White-label scan FAILED: ${totalViolations} disallowed occurrence(s) across ${files.length} file(s):`,
      );
      for (const item of allViolations) {
        for (const sample of item.samples) {
          console.error(
            `  [FAIL] ${item.file} @ offset ${sample.offset} (0x${sample.offset.toString(16)}) [${sample.encoding}] | term="${item.term}" | context="${sample.context}"`,
          );
        }
        if (item.count > item.samples.length) {
          console.error(
            `  [FAIL] ${item.file} | term="${item.term}" | ...and ${item.count - item.samples.length} more occurrence(s)`,
          );
        }
      }
    }

    if (staleEntries.length > 0) {
      const displayAllowlist = allowlistPath ? toDisplayPath(allowlistPath) : 'allowlist';
      console.error(
        `White-label scan FAILED: ${staleEntries.length} stale allowlist entry(ies) had 0 matches in ${displayAllowlist} (remove obsolete entries so allowlist only shrinks):`,
      );
      for (const entry of staleEntries) {
        console.error(
          `  [STALE] glob="${entry.glob}" | term="${entry.term}" | reason="${entry.reason}" — please delete this entry from ${displayAllowlist}`,
        );
      }
    }

    if (allViolations.length > 0 || staleEntries.length > 0) {
      process.exit(1);
    }

    console.log(
      `White-label scan PASSED: 0 disallowed matches across ${files.length} file(s) (${terms.length} terms checked [utf8+utf16le], ${totalAllowed} allowlisted).`,
    );
  } catch (error) {
    console.error(`White-label scan ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
}

main();
