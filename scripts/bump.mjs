#!/usr/bin/env node
// bump.mjs - raise the bundle version so DSH's plugin market can SEE an update.
//
// Why this exists: the market decides "a newer version exists" from the
// `version` field of the package.json it fetched from the installed spec
// (for a GitHub install: https://raw.githubusercontent.com/<repo>/HEAD/bundle/package.json).
// It compares that against the version recorded at install time. A commit that
// changes code but not `version` is reported as `unreleasedCommit` - not as an
// update - so the profile stays on the old code until someone bumps this file.
//
// Usage:
//   node scripts/bump.mjs patch|minor|major   # bump + stage the file
//   node scripts/bump.mjs 2.2.0               # set an exact version
//   node scripts/bump.mjs --print             # show current version only
//
// It never commits, tags or pushes; it prints the commands to run instead, so a
// version bump is always a deliberate, reviewable step.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkgPath = join(repoRoot, 'bundle', 'package.json');

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const current = pkg.version;
const target = process.argv[2] || '--print';

function nextVersion(from, kind) {
  const [, major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)/.exec(from) || [];
  if (major === undefined) throw new Error(`unparsable version "${from}"`);
  if (kind === 'major') return `${Number(major) + 1}.0.0`;
  if (kind === 'minor') return `${Number(major)}.${Number(minor) + 1}.0`;
  if (kind === 'patch') return `${Number(major)}.${Number(minor)}.${Number(patch) + 1}`;
  if (/^\d+\.\d+\.\d+/.test(kind)) return kind;
  throw new Error(`unknown bump "${kind}" (expected patch|minor|major|x.y.z|--print)`);
}

if (target === '--print') {
  console.log(current);
  process.exit(0);
}

const next = nextVersion(current, target);
if (next === current) {
  console.error(`refusing to write: version is already ${current}`);
  process.exit(1);
}

// Keep key order and the file's 2-space shape; only the version line changes.
const text = readFileSync(pkgPath, 'utf8');
const updated = text.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${next}"`);
if (updated === text) throw new Error('could not locate the "version" field');
writeFileSync(pkgPath, updated, 'utf8');

console.log(`bundle version: ${current} -> ${next}`);
console.log('');
console.log('Next, make it visible to every machine:');
console.log(`  git add bundle/package.json && git commit -m "bundle: v${next}"`);
console.log(`  git tag -a v${next} -m "dsh-local-bridge v${next}"`);
console.log('  git push origin main --follow-tags');
console.log('');
console.log('Then, in each DSH: check the plugin market for an update (it reads');
console.log('raw.githubusercontent.com/<repo>/HEAD/bundle/package.json) and reinstall.');
