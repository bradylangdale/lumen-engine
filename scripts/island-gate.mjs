#!/usr/bin/env node
// #393 island gate (#371 leg): every module under
// packages/engine/src/ must be either in the bundle SOURCES of
// scripts/build-engine-web.mjs, transitively reachable from a SOURCES
// module (a real consumer chain, not an index.ts re-export — the
// #362 island disease: "zero consumers outside own module/test/index
// re-export"), or on an explicit ALLOWLIST with a consuming parent
// issue. A new unreferenced module reds the gate; allowlist entries
// leave only by wiring, never by renaming, and go stale (fail) once
// their module becomes SOURCES/reachable, so the list only shrinks.
//   node scripts/island-gate.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Non-module files: index.ts is the entry (re-exporting a module is
// not consuming it), raw.d.ts is ambient `*?raw` declarations.
export const ENTRY_MODULES = new Set(['index', 'raw', 'raw.d']);

// Allowlist: module -> consuming parent issue. Seeded from the #362
// inventory (ssgi/meshlets/octa/sdf) plus the pre-existing M1/M2
// modules the bundle never grew into (renderer stack, fixtures).
// Never grow without a Brady waiver stated in the PR.
export const ALLOWLIST = {
  bake: { parent: '#146', reason: 'M2-5 light-bake fixture data (gen-m2-bake), consumed by bake fixtures, not the web bundle' },
  camera: { parent: '#45', reason: 'orbit camera consumed by renderer/smoke-demo (index re-export only)' },
  counts: { parent: '#87', reason: '__candela debug draw counting, consumed only via index re-export' },
  csm: { parent: '#144', reason: 'cascaded shadow maps consumed by bake (allowlisted) and tests' },
  device: { parent: '#43', reason: 'RenderDevice abstraction consumed by renderer/smoke-demo (index re-export only)' },
  node: { parent: '#43', reason: 'scene-graph TRS node consumed by renderer/smoke-demo (index re-export only)' },
  renderer: { parent: '#43', reason: 'forward+ renderer consumed by smoke-demo (allowlisted) and tests' },
  shaders: { parent: '#41', reason: 'PBR shader pair consumed by renderer (allowlisted) and tests' },
  'smoke-demo': { parent: '#46', reason: 'M1-8 smoke scene consumed only via index re-export/tests' },
};

export function discoverModules(srcDir = join(root, 'packages', 'engine', 'src')) {
  return readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => name.replace(/\.ts$/, ''))
    .filter((name) => !ENTRY_MODULES.has(name))
    .sort();
}

export function parseSources(buildScript = join(root, 'scripts', 'build-engine-web.mjs')) {
  const text = readFileSync(buildScript, 'utf8');
  const match = text.match(/const SOURCES\s*=\s*\[([^\]]+)\]/);
  if (!match) throw new Error('island-gate: could not parse SOURCES from build-engine-web.mjs');
  return [...match[1].matchAll(/['"]packages\/engine\/src\/([\w-]+)\.ts['"]/g)]
    .map((m) => m[1]);
}

export function importsOf(moduleName, srcDir = join(root, 'packages', 'engine', 'src')) {
  const text = readFileSync(join(srcDir, `${moduleName}.ts`), 'utf8');
  return [...new Set([...text.matchAll(/from\s+['"]\.\/([\w-]+)(?:\.ts)?['"]/g)].map((m) => m[1]))];
}

export function reachableFrom(sources, importsByModule) {
  const seen = new Set(sources);
  const frontier = [...sources];
  while (frontier.length) {
    const mod = frontier.pop();
    for (const dep of importsByModule[mod] ?? []) {
      if (!seen.has(dep)) { seen.add(dep); frontier.push(dep); }
    }
  }
  return seen;
}

// Pure check over explicit inputs, so unit tests can exercise the
// negative control (dummy unreferenced module -> red) without
// touching the tree. allowlist: { module: { parent, reason } }.
export function checkIslands({ modules, sources, importsByModule, allowlist }) {
  const failures = [];
  const reachable = reachableFrom(sources, importsByModule);
  for (const mod of modules) {
    if (sources.includes(mod) || reachable.has(mod)) continue;
    const entry = allowlist[mod];
    if (!entry) {
      failures.push(`${mod} is an island: not in SOURCES, not reachable from SOURCES, not allowlisted — wire it or add an allowlist entry with a parent issue`);
    } else if (!entry.parent) {
      failures.push(`${mod} allowlist entry has no parent issue`);
    }
  }
  for (const mod of Object.keys(allowlist).sort()) {
    if (!modules.includes(mod)) failures.push(`allowlist entry ${mod} has no module — remove it`);
    else if (sources.includes(mod) || reachable.has(mod)) {
      failures.push(`allowlist entry ${mod} is now ${sources.includes(mod) ? 'in SOURCES' : 'reachable'} — remove it (entries shrink by wiring)`);
    }
  }
  return failures;
}

export function runGate() {
  const modules = discoverModules();
  let sources;
  try {
    sources = parseSources();
  } catch (err) {
    console.error(`island-gate: ${err.message}`);
    process.exit(1);
  }
  const importsByModule = Object.fromEntries(
    modules.map((mod) => [mod, importsOf(mod)]));
  const failures = checkIslands({ modules, sources, importsByModule, allowlist: ALLOWLIST });
  for (const failure of failures) console.error(`island-gate: ${failure}`);
  if (failures.length) process.exit(1);
  const allowlisted = Object.keys(ALLOWLIST).length;
  console.log(
    `island-gate: ${modules.length} module(s) accounted — ` +
    `${sources.length} in SOURCES/reachable, ${allowlisted} allowlisted with parents`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) runGate();
