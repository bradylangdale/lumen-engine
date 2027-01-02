#!/usr/bin/env node
// Run the PR CI checks locally with one command:
//
//   pnpm ci:local          full PR suite (ci.yml + visual.yml +
//                          static-demo-gate + pwa), sequential
//   pnpm ci:local:fast     check + docs jobs only, no browser
//   node scripts/ci-local.mjs --list
//   node scripts/ci-local.mjs --only visual-gate,orbit
//   node scripts/ci-local.mjs --all   + docker/tauri/capacitor legs
//                                     (skipped loudly if the local
//                                     toolchain for them is absent)
//
// This mirrors the workflow steps, it does not invent new gates:
// every command below is copied from .github/workflows/*.yml at the
// time of writing. When a workflow gains a step, add it here too —
// a local green that CI disagrees with is worse than no local run.
//
// Deliberately excluded from the default run, with reasons:
//   docker        re-runs typecheck/test/docs inside the CI image;
//                 redundant once those pass on the host (--all).
//   tauri         needs cargo + desktop toolchain (--all).
//   capacitor     needs Android SDK/emulator for its full leg (--all
//                 runs the staging + browser check only).
//   nightlies     schedule-only (android/desktop), not PR gates.
//   deploy        publishes Pages; not a check.
//   seed-m2-goldens  manual golden re-seed; never a check.
//
// Prerequisites (preflight checks these and says what is missing):
//   Node >= 20 (CI uses 22), pnpm 10, python3 >= 3.12 for docs legs,
//   Chrome/Chromium for browser legs (CHROME_PATH overrides), and
//   on Linux the Vulkan loader/ICD for the webgpu-vulkan lane
//   (libvulkan1 + mesa-vulkan-drivers) — without it requestAdapter()
//   returns null and WebGPU legs fail exactly as they would in CI
//   without those packages.
// Browser-leg JS deps (puppeteer-core, pngjs, pixelmatch) are not
// workspace dependencies; CI installs them per job before/without a
// pnpm tree present. Locally `npm install` crashes on the pnpm tree
// (npm 11 pruneDedupable, see tauri.yml), so this script installs
// them the tauri.yml way — `pnpm add -w --save-dev` then restore
// package.json/pnpm-lock.yaml — once, only if they do not already
// resolve, and only when those manifests are clean in git.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'ci-local-out');
const require = createRequire(join(root, 'package.json'));

const args = process.argv.slice(2);
const mode = args.includes('--fast')
  ? 'fast'
  : args.includes('--all')
    ? 'all'
    : 'full';
const failFast = args.includes('--fail-fast');
const onlyArg = args.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length).split(',') : null;

// Each group mirrors one CI job. `browser: true` groups need Chrome
// + puppeteer-core. Commands run from the repo root, sequentially,
// and the run continues past failures (like parallel CI jobs would)
// unless --fail-fast is given.
const GROUPS = [
  {
    name: 'check',
    workflow: 'ci.yml',
    fast: true,
    steps: [
      ['pnpm', ['lint']],
      ['pnpm', ['typecheck']],
      ['pnpm', ['test']],
      [
        'node',
        [
          '--test',
          'scripts/harness.test.mjs',
          'scripts/demo-engine-gate.test.mjs',
          'scripts/island-gate.test.mjs',
          'scripts/static-demo-check.test.mjs',
          'scripts/build-engine-web.test.mjs',
        ],
      ],
      // coverage is report-only in CI and slow; full mode only.
      { cmd: ['pnpm', ['coverage']], fullOnly: true },
      ['node', ['scripts/build-engine-web.mjs', '--check']],
      ['node', ['scripts/build-physics-web.mjs', '--check']],
      ['node', ['scripts/gen-m2-bake.mjs', '--check']],
      // #365 item 2: m4/m5 HTML + rapier vendor sync gates.
      ['python3', ['scripts/build-m4-demo.py', '--check']],
      ['python3', ['scripts/build-m5-demo.py', '--check']],
      ['node', ['scripts/build-vendor.mjs', '--check']],
      ['node', ['scripts/demo-engine-gate.mjs']],
      ['node', ['scripts/island-gate.mjs']],
    ],
  },
  {
    name: 'docs',
    workflow: 'ci.yml',
    fast: true,
    steps: [
      ['python3', ['scripts/build-docs.py', '--check']],
      ['python3', ['-m', 'unittest', 'scripts.test_build_docs']],
    ],
  },
  {
    name: 'harness',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      [
        'node',
        [
          'scripts/demo-check.mjs',
          '--profile',
          'webgpu-vulkan',
          '--out',
          'ci-local-out/demo-check.json',
        ],
      ],
    ],
  },
  {
    name: 'm4-demo',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      ['node', ['scripts/m4-demo-check.mjs', '--out', 'ci-local-out/m4-demo-check.json']],
      [
        'node',
        [
          'scripts/m4-demo-check.mjs',
          '--profile',
          'webgpu-vulkan',
          '--out',
          'ci-local-out/m4-demo-check-webgpu.json',
        ],
      ],
    ],
  },
  {
    name: 'integration',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      [
        'node',
        [
          'scripts/integration-check.mjs',
          '--out',
          'ci-local-out/integration-check.json',
          '--screenshot-dir',
          'ci-local-out/integration-check-artifacts',
        ],
      ],
      // Negative control from CI: --drop-ground must FAIL.
      {
        cmd: [
          'node',
          [
            'scripts/integration-check.mjs',
            '--drop-ground',
            '--no-determinism',
            '--out',
            'ci-local-out/drop.json',
            '--screenshot-dir',
            'ci-local-out/drop-shots',
          ],
        ],
        expectFailure: true,
        label: 'negative control (--drop-ground must fail)',
      },
    ],
  },
  {
    name: 'orbit',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      ['node', ['scripts/cube-faces-check.mjs', '--out', 'ci-local-out/cube-faces-artifacts']],
      [
        'node',
        [
          'scripts/orbit-check.mjs',
          '--out',
          'ci-local-out/orbit-check.json',
          '--out-dir',
          'ci-local-out/orbit-check-artifacts',
        ],
      ],
    ],
  },
  {
    name: 'self-serve-checks',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      ['node', ['scripts/tumbling-box-check.mjs', '--out', 'ci-local-out/tumbling-box-check.json']],
      ['node', ['scripts/python-bridge-check.mjs', '--out', 'ci-local-out/python-bridge-check.json']],
      ['node', ['scripts/shadow-coverage-check.mjs', '--out', 'ci-local-out/shadow-coverage-check.json']],
      ['node', ['scripts/shadow-contact-check.mjs', '--out', 'ci-local-out/shadow-contact-check.json']],
    ],
  },
  {
    name: 'self-serve-merged',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      ['node', ['scripts/merged-check.mjs', '--out', 'ci-local-out/merged-check.json']],
      [
        'node',
        [
          'scripts/merged-check.mjs',
          '--profile',
          'webgpu-vulkan',
          '--out',
          'ci-local-out/merged-check-webgpu.json',
        ],
      ],
    ],
  },
  {
    name: 'self-serve-texture',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      ['node', ['scripts/texture-check.mjs', '--out', 'ci-local-out/texture-check.json']],
      [
        'node',
        [
          'scripts/texture-check.mjs',
          '--profile',
          'webgpu-vulkan',
          '--out',
          'ci-local-out/texture-check-webgpu.json',
        ],
      ],
    ],
  },
  {
    name: 'self-serve-cornell',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      [
        'node',
        [
          'scripts/cornell-box-check.mjs',
          '--skip-webgpu-presented',
          '--out',
          'ci-local-out/cornell-box-check.json',
        ],
      ],
      [
        'node',
        [
          'scripts/cornell-box-check.mjs',
          '--webgpu-presented-only',
          '--out',
          'ci-local-out/cornell-webgpu-presented.json',
        ],
      ],
    ],
  },
  {
    name: 'self-serve-sponza',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      // Stages the 135 MB Sponza derivative on first run (cached in
      // apps/web/sponza afterwards, same as the CI cache).
      ['node', ['scripts/sponza-check.mjs', '--out', 'ci-local-out/sponza-check.json']],
      [
        'node',
        [
          'scripts/sponza-check.mjs',
          '--profile',
          'webgpu-vulkan',
          '--out',
          'ci-local-out/sponza-check-webgpu.json',
        ],
      ],
    ],
  },
  {
    name: 'self-serve-landing',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      ['python3', ['scripts/build-docs.py', '--out', '_site']],
      [
        'node',
        [
          'scripts/landing-check.mjs',
          '--site',
          '_site',
          '--only',
          'hero,audit,order',
          '--out',
          'ci-local-out/landing-hero-check.json',
          '--screenshot',
          'ci-local-out/landing-hero.png',
        ],
      ],
      [
        'node',
        [
          'scripts/landing-check.mjs',
          '--site',
          '_site',
          '--only',
          'python,typescript,atrium,audit,order',
          '--out',
          'ci-local-out/landing-embeds-check.json',
          '--screenshot',
          'ci-local-out/landing-embeds.png',
        ],
      ],
    ],
  },
  {
    name: 'alpha',
    workflow: 'ci.yml',
    browser: true,
    steps: [
      // CI rebuilds engine.js before this leg; mirror that.
      ['node', ['scripts/build-engine-web.mjs']],
      ['node', ['scripts/alpha-check.mjs', '--profile', 'webgl2', '--out', 'ci-local-out/alpha-check.json']],
      [
        'node',
        [
          'scripts/alpha-check.mjs',
          '--profile',
          'webgpu-vulkan',
          '--out',
          'ci-local-out/alpha-check-webgpu.json',
        ],
      ],
    ],
  },
  {
    name: 'gi-gpu-relight',
    workflow: 'ci.yml',
    browser: true,
    steps: [['node', ['scripts/gi-gpu-relight-check.mjs', '--out', 'ci-local-out/gi-gpu-relight-check.json']]],
  },
  {
    name: 'pool',
    workflow: 'ci.yml',
    browser: true,
    steps: [['node', ['scripts/pool-check.mjs']]],
  },
  {
    name: 'visual-gate',
    workflow: 'visual.yml',
    browser: true,
    steps: [
      ['node', ['scripts/visual-check.mjs', '--out', 'ci-local-out/visual-check.json', '--out-dir', 'ci-local-out/visual-check']],
      ['node', ['scripts/m2-ibl-check.mjs', '--out', 'ci-local-out/m2-ibl-check.json']],
      ['node', ['scripts/m2-probes-check.mjs', '--out', 'ci-local-out/m2-probes-check.json']],
      ['node', ['scripts/m2-bake-check.mjs', '--out', 'ci-local-out/m2-bake-check.json']],
      ['node', ['scripts/m2-demo-check.mjs', '--out', 'ci-local-out/m2-demo-check.json']],
      ['node', ['scripts/m2-ssao-check.mjs', '--out', 'ci-local-out/m2-ssao-check.json']],
      ['node', ['scripts/m5-demo-check.mjs', '--out', 'ci-local-out/m5-demo-check.json']],
      ['node', ['scripts/m2-visual-check.mjs', '--out', 'ci-local-out/m2-visual-check.json', '--out-dir', 'ci-local-out/m2-visual-check']],
      ['node', ['scripts/m3-visual-check.mjs', '--out', 'ci-local-out/m3-visual-check.json', '--out-dir', 'ci-local-out/m3-visual-check']],
      ['node', ['scripts/m3-demo-check.mjs', '--out', 'ci-local-out/m3-demo-check.json']],
      ['node', ['scripts/m4-visual-check.mjs', '--out', 'ci-local-out/m4-visual-check.json', '--out-dir', 'ci-local-out/m4-visual-check']],
    ],
  },
  {
    name: 'gtao-perf-gate',
    workflow: 'visual.yml',
    browser: true,
    steps: [['node', ['scripts/gtao-perf-check.mjs', '--out', 'ci-local-out/gtao-perf-check.json']]],
  },
  {
    name: 'static-demo-gate',
    workflow: 'static-demo-gate.yml',
    browser: true,
    steps: [
      ['python3', ['scripts/build-docs.py', '--out', '_site']],
      ['node', ['scripts/static-demo-check.mjs', '--site', '_site', '--out', 'ci-local-out/static-demo-check.json']],
    ],
  },
  {
    name: 'pwa',
    workflow: 'pwa.yml',
    browser: true,
    steps: [
      // CI: pip install pillow first. Locally pillow is a stated
      // prerequisite for this leg; preflight warns if it is absent.
      ['python3', ['scripts/gen-pwa-icons.py', '--check']],
      ['python3', ['scripts/build-docs.py', '--out', '_site']],
      ['node', ['scripts/pwa-check.mjs', '--site', '_site', '--out', 'ci-local-out/pwa-check.json']],
    ],
  },
  {
    name: 'docker',
    workflow: 'ci.yml',
    allOnly: true,
    needsTool: 'docker',
    steps: [
      ['docker', ['build', '-t', 'candela-ci', '-f', 'Dockerfile.ci', '.']],
      ['docker', ['run', '--rm', '-v', `${root}:/work`, '-w', '/work', 'candela-ci', 'pnpm', 'install', '--frozen-lockfile']],
      ['docker', ['run', '--rm', '-v', `${root}:/work`, '-w', '/work', 'candela-ci', 'pnpm', 'typecheck']],
      ['docker', ['run', '--rm', '-v', `${root}:/work`, '-w', '/work', 'candela-ci', 'pnpm', 'test']],
      ['docker', ['run', '--rm', '-v', `${root}:/work`, '-w', '/work', 'candela-ci', 'python3', 'scripts/build-docs.py', '--check']],
    ],
  },
  {
    name: 'tauri',
    workflow: 'tauri.yml',
    allOnly: true,
    needsTool: 'cargo',
    steps: [
      ['python3', ['scripts/gen-tauri-icons.py', '--check']],
      ['node', ['scripts/stage-tauri-dist.mjs']],
      ['cargo', ['check', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml']],
      ['pnpm', ['--filter', '@candela/desktop', 'build']],
      ['node', ['scripts/tauri-check.mjs', '--out', 'ci-local-out/tauri-check.json']],
    ],
  },
  {
    name: 'capacitor',
    workflow: 'capacitor.yml',
    allOnly: true,
    browser: true,
    steps: [
      // Staging + browser check only; the Android emulator leg needs
      // the Android SDK and stays CI-only.
      ['node', ['scripts/stage-capacitor-dist.mjs']],
      ['node', ['scripts/capacitor-check.mjs', '--out', 'ci-local-out/capacitor-check.json']],
    ],
  },
];

function which(tool) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [tool], {
    encoding: 'utf8',
  });
  return r.status === 0 ? r.stdout.trim().split('\n')[0] : null;
}

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const p of [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]) {
    if (existsSync(p)) return p;
  }
  return which('google-chrome-stable') || which('chromium');
}

function selectedGroups() {
  let groups = GROUPS;
  if (mode === 'fast') groups = groups.filter((g) => g.fast);
  if (mode !== 'all') groups = groups.filter((g) => !g.allOnly);
  if (only) {
    const known = new Set(GROUPS.map((g) => g.name));
    for (const name of only) {
      if (!known.has(name)) {
        console.error(`unknown group: ${name} (see --list)`);
        process.exit(2);
      }
    }
    groups = GROUPS.filter((g) => only.includes(g.name));
  }
  return groups;
}

if (args.includes('--list') || args.includes('--help') || args.includes('-h')) {
  console.log('usage: pnpm ci:local [--fast|--all] [--only=a,b] [--fail-fast]');
  console.log('');
  for (const g of GROUPS) {
    const tags = [
      g.fast ? 'fast' : null,
      g.browser ? 'browser' : null,
      g.allOnly ? '--all only' : null,
    ]
      .filter(Boolean)
      .join(', ');
    console.log(`  ${g.name.padEnd(22)} ${g.workflow}${tags ? `  (${tags})` : ''}`);
  }
  process.exit(0);
}

const groups = selectedGroups();
const needsBrowser = groups.some((g) => g.browser);

// ---- preflight -----------------------------------------------------
const problems = [];
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 20) problems.push(`Node >= 20 required (CI uses 22), found ${process.versions.node}`);
if (!which('pnpm')) problems.push('pnpm not found — install pnpm 10 (packageManager field)');
if (!which('python3')) problems.push('python3 not found — docs/pwa legs need Python 3.12');
let chrome = null;
if (needsBrowser) {
  chrome = chromePath();
  if (!chrome) {
    problems.push(
      'Chrome/Chromium not found — install google-chrome-stable or set CHROME_PATH',
    );
  }
}
if (problems.length) {
  console.error('ci:local preflight failed:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(2);
}
if (needsBrowser && process.platform === 'linux' && !existsSync('/usr/share/vulkan/icd.d')) {
  console.warn(
    'warning: no Vulkan ICD found (/usr/share/vulkan/icd.d) — webgpu-vulkan legs ' +
      'will likely fail with "no adapter". CI installs libvulkan1 + mesa-vulkan-drivers.',
  );
}

// ---- setup ---------------------------------------------------------
mkdirSync(outDir, { recursive: true });
function run(cmd, argv, opts = {}) {
  const label = opts.label || [cmd, ...argv].join(' ');
  console.log(`\n$ ${label}`);
  const started = Date.now();
  const r = spawnSync(cmd, argv, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...(chrome ? { CHROME_PATH: chrome } : {}) },
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const ok = opts.expectFailure ? r.status !== 0 : r.status === 0;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label} (${secs}s)`);
  return ok;
}

if (!existsSync(join(root, 'node_modules'))) {
  console.log('node_modules missing — running pnpm install --frozen-lockfile (CI setup step)');
  if (!run('pnpm', ['install', '--frozen-lockfile'])) process.exit(1);
}
if (needsBrowser) {
  const missing = ['puppeteer-core', 'pngjs', 'pixelmatch'].filter((m) => {
    try {
      require.resolve(m);
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length) {
    const dirty = spawnSync(
      'git',
      ['status', '--porcelain', '--', 'package.json', 'pnpm-lock.yaml'],
      { cwd: root, encoding: 'utf8' },
    );
    if (dirty.stdout.trim()) {
      console.error(
        `browser-leg deps missing (${missing.join(', ')}) and package.json/` +
          'pnpm-lock.yaml have uncommitted changes, so ci:local will not ' +
          'auto-install (it restores those files afterwards). Install once ' +
          `yourself: pnpm add -w --save-dev ${missing.join(' ')}`,
      );
    } else {
      console.log(
        `browser-leg deps missing (${missing.join(', ')}) — installing via pnpm, manifests restored after`,
      );
      const added = run('pnpm', ['add', '-w', '--save-dev', ...missing]);
      spawnSync('git', ['checkout', '--', 'package.json', 'pnpm-lock.yaml'], {
        cwd: root,
        stdio: 'inherit',
      });
      if (!added) console.error('could not install browser-leg deps; browser groups will fail');
    }
  }
}

// ---- run -----------------------------------------------------------
console.log(
  `\nci:local mode=${mode} groups=${groups.map((g) => g.name).join(', ')}` +
    (chrome ? `\nchrome=${chrome}` : ''),
);
const results = [];
for (const group of groups) {
  if (group.needsTool && !which(group.needsTool)) {
    console.log(`\n== ${group.name} (${group.workflow}) SKIPPED: ${group.needsTool} not found`);
    results.push({ name: group.name, status: 'skipped' });
    continue;
  }
  console.log(`\n== ${group.name} (${group.workflow})`);
  let groupOk = true;
  for (const step of group.steps) {
    const normalized = Array.isArray(step) ? { cmd: step } : step;
    if (normalized.fullOnly && mode === 'fast') continue;
    const [cmd, argv] = normalized.cmd;
    const ok = run(cmd, argv, normalized);
    if (!ok) {
      groupOk = false;
      if (failFast) break;
    }
  }
  results.push({ name: group.name, status: groupOk ? 'pass' : 'FAIL' });
  if (!groupOk && failFast) break;
}

console.log('\n== ci:local summary');
for (const r of results) console.log(`  ${r.status.padEnd(7)} ${r.name}`);
const failed = results.filter((r) => r.status === 'FAIL');
console.log(
  failed.length
    ? `\n${failed.length} group(s) failed: ${failed.map((r) => r.name).join(', ')}`
    : '\nall selected groups passed',
);
process.exit(failed.length ? 1 : 0);
