#!/usr/bin/env node
// Visual gate (#89): capture apps/web/demo.html headlessly (SwiftShader)
// at desktop 960x540 and phone-emulated 390x844 DPR 2, both as the
// #gl canvas element (not the full page: a page capture includes HUD
// text/buttons whose font metrics differ Windows vs Ubuntu CI, which
// made the phone golden drift 0.034641 on CI while desktop stayed 0 —
// the gate must prove GL pixels, not typography; integration-check #88
// captures the element on both lanes for the same reason), after
// __lumenFrame >= 30, and diff each capture against a
// committed golden in tests/visual/golden/ with pixelmatch
// (threshold 0.1, includeAA: false, pass if diff ratio < 0.1% of pixels).
// Three-face camera (Brady on PR #131): the gate used to shoot only the
// default straight-on camera (azimuth 0, equator), so the golden proved
// one face color. It now sets __lumenSetCamera(azimuth pi/4, polar 1.2)
// — camera in the +X/+Z quadrant above the equator — so the capture
// shows +Z, +X and +Y faces together, and capture() asserts >=3
// distinct saturated face tones in the PNG before trusting it. The
// demo's default camera is unchanged; only the gate opts into the view.
// Fixed seed otherwise: a plain load is deterministic (integration-check
// #88 proves identical pixel counts across re-runs).
//
// Usage:
//   node scripts/visual-check.mjs [--lane desktop|phone|all]
//                                 [--golden-dir DIR] [--out-dir DIR]
//                                 [--out FILE] [--min-frames N]
//                                 [--timeout-ms N] [--threshold N]
//                                 [--max-diff-ratio N]
//                                 [--update-golden] [--no-stability]
//   --update-golden: capture twice per lane, require a back-to-back
//     stability diff < max-diff-ratio, then write the first capture as
//     the golden. Normal runs NEVER write goldens — a failing run can
//     never auto-overwrite a baseline.
//   On a diff failure, writes {lane}-actual.png, {lane}-expected.png
//   (copy of the golden) and {lane}-diff.png (red-highlight) to out-dir.
//   Actual captures always land in out-dir (default: visual-check,
//   git-ignored scratch — screenshots live in the PR, not the repo).
// Needs: npm install --no-save --no-package-lock puppeteer-core pixelmatch pngjs
// Chrome via CHROME_PATH or the usual candidate list.
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = (name) => args.includes(`--${name}`);
const laneArg = opt('lane', 'all');
const goldenDir = opt('golden-dir', 'tests/visual/golden');
const outDir = opt('out-dir', 'visual-check');
const out = opt('out', 'visual-check.json');
const minFrames = Number(opt('min-frames', '30'));
const timeoutMs = Number(opt('timeout-ms', '60000'));
const threshold = Number(opt('threshold', '0.1'));
const maxDiffRatio = Number(opt('max-diff-ratio', '0.001'));
const updateGolden = has('update-golden');
const stability = !has('no-stability');
if (!['desktop', 'phone', 'all'].includes(laneArg)) {
  console.error(`--lane must be desktop|phone|all, got ${laneArg}`);
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
mkdirSync(goldenDir, { recursive: true });

let puppeteer, pixelmatch, PNG;
try {
  puppeteer = (await import('puppeteer-core')).default;
  pixelmatch = (await import('pixelmatch')).default;
  ({ PNG } = await import('pngjs'));
} catch (e) {
  console.error(`visual-check: missing dependency (${e.message})\n` +
    'Run: npm install --no-save --no-package-lock puppeteer-core pixelmatch pngjs');
  process.exit(2);
}

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const url = `${base}/apps/web/demo.html`;

const chromeCandidates = [
  process.env.CHROME_PATH, 'google-chrome-stable', 'google-chrome',
  'chromium-browser', 'chromium', '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const executablePath = chromeCandidates.find((p) => existsSync(p))
  || chromeCandidates.find((p) => !p.includes('/') && !p.includes('\\'))
  || chromeCandidates[0];

// Compare two PNG buffers; returns {ratio, pixels, total, diffBuffer}.
function diffPng(aBuf, bBuf) {
  // puppeteer-core >=26 returns a Uint8Array from element.screenshot();
  // pngjs SyncReader slices it and then calls readUInt32BE, which only
  // Buffer has — normalize both inputs to Buffer first.
  const a = PNG.sync.read(Buffer.from(aBuf));
  const b = PNG.sync.read(Buffer.from(bBuf));
  if (a.width !== b.width || a.height !== b.height) {
    return { ratio: 1, pixels: a.width * a.height, total: a.width * a.height,
             diffBuffer: null, sizeMismatch: `${a.width}x${a.height} vs ${b.width}x${b.height}` };
  }
  const diff = new PNG({ width: a.width, height: a.height });
  const n = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold, includeAA: false });
  const total = a.width * a.height;
  return { ratio: n / total, pixels: n, total, diffBuffer: PNG.sync.write(diff) };
}

// Three-face view: azimuth pi/4 puts the camera in the +X/+Z quadrant
// (sees +Z and +X faces); polar 1.2 (< pi/2) lifts it above the
// equator (sees the +Y top face). Distance stays the OrbitCamera
// default of 5.
const THREE_FACE_VIEW = { azimuth: Math.PI / 4, polar: 1.2, distance: 5 };

// Count distinct saturated face tones in a PNG buffer, mirroring the
// orbit-check.mjs pixel test: a pixel counts as box iff some channel
// <= 90 and another >= 170 (separates the six #129/#120 face colors
// from the desaturated ground/quad/background), grouped by /16
// quantization. Returns the groups with >=200 px.
function faceTones(pngBuf) {
  const img = PNG.sync.read(Buffer.from(pngBuf));
  const groups = new Map();
  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
    if (Math.min(r, g, b) <= 90 && Math.max(r, g, b) >= 170) {
      const k = `${r >> 4},${g >> 4},${b >> 4}`;
      groups.set(k, (groups.get(k) || 0) + 1);
    }
  }
  return [...groups.entries()].filter(([, n]) => n >= 200);
}

const LANES = {
  desktop: { viewport: { width: 960, height: 540 }, capture: 'element' },
  phone: { viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, capture: 'element' },
};

async function capture(browser, lane) {
  const spec = LANES[lane];
  const page = await browser.newPage();
  await page.setViewport(spec.viewport);
  const entry = { name: lane, viewport: spec.viewport, ok: false, failures: [], lumen: null };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => window.__lumenFrame >= n, { timeout: timeoutMs }, minFrames);
    // Move to the three-face view, then wait for frames rendered from
    // the new camera before capturing or reading __lumen.
    const frameBefore = await page.evaluate(() => window.__lumenFrame);
    await page.evaluate((v) => window.__lumenSetCamera(v.azimuth, v.polar, v.distance), THREE_FACE_VIEW);
    await page.waitForFunction((n) => window.__lumenFrame > n, { timeout: timeoutMs }, frameBefore + 5);
    entry.lumen = await page.evaluate(() => window.__lumen);
    const L = entry.lumen || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (!(L.fps > 0)) entry.failures.push(`fps=${L.fps} not >0`);
    if (L.drawCalls !== 4) entry.failures.push(`drawCalls=${L.drawCalls} != 4`);
    if (L.triangles !== 3952) entry.failures.push(`triangles=${L.triangles} != 3952`);
    if (L.shadow !== true) entry.failures.push(`shadow=${L.shadow} != true`);
    if (spec.capture === 'element') {
      const el = await page.$('#gl');
      entry.png = await el.screenshot();
    } else {
      entry.png = await page.screenshot();
    }
    // Prove the capture actually shows three faces, not just one.
    const tones = faceTones(entry.png);
    entry.faceTones = tones.length;
    if (tones.length < 3)
      entry.failures.push(`faceTones=${tones.length} distinct saturated tones < 3 (three-face view not shown)`);
  } catch (e) {
    entry.failures.push(`exception: ${e.message}`);
  }
  await page.close();
  return entry;
}

const results = [];
const browser = await puppeteer.launch({
  executablePath, headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--use-angle=swiftshader',
         '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu',
         '--window-size=1280,800'],
});
try {
  const lanes = laneArg === 'all' ? ['desktop', 'phone'] : [laneArg];
  for (const lane of lanes) {
    const goldenPath = join(goldenDir, `${lane}.png`);
    const actualPath = join(outDir, `${lane}-actual.png`);
    const entry = { name: lane, viewport: LANES[lane].viewport, ok: false, failures: [],
                    lumen: null, diffRatio: null, diffPixels: null, totalPixels: null,
                    stabilityRatio: null, actual: actualPath, golden: goldenPath,
                    expected: null, diff: null, updateGolden: updateGolden || null };
    const first = await capture(browser, lane);
    entry.lumen = first.lumen;
    entry.faceTones = first.faceTones ?? null;
    entry.failures.push(...first.failures);
    if (!first.png) {
      entry.failures.push('no capture produced');
      results.push(entry);
      continue;
    }
    writeFileSync(actualPath, first.png);
    if (updateGolden) {
      // Two-capture stability gate before any golden is trusted.
      if (stability) {
        const second = await capture(browser, lane);
        entry.failures.push(...second.failures.map((f) => `stability-run: ${f}`));
        if (second.png) {
          const s = diffPng(first.png, second.png);
          entry.stabilityRatio = +s.ratio.toFixed(6);
          if (s.sizeMismatch) entry.failures.push(`stability size mismatch: ${s.sizeMismatch}`);
          else if (s.ratio >= maxDiffRatio)
            entry.failures.push(`stability diff ratio=${s.ratio.toFixed(6)} >= ${maxDiffRatio} (two back-to-back captures differ)`);
        } else {
          entry.failures.push('stability re-capture produced no PNG');
        }
      }
      if (entry.failures.length === 0) {
        writeFileSync(goldenPath, first.png);
        entry.goldenWritten = true;
      }
    } else {
      if (!existsSync(goldenPath)) {
        entry.failures.push(`no golden at ${goldenPath} — seed with --update-golden (reviewed step)`);
      } else {
        const d = diffPng(first.png, readFileSync(goldenPath));
        entry.diffRatio = +d.ratio.toFixed(6);
        entry.diffPixels = d.pixels;
        entry.totalPixels = d.total;
        if (d.sizeMismatch) entry.failures.push(`size mismatch: ${d.sizeMismatch}`);
        else if (d.ratio >= maxDiffRatio) {
          entry.failures.push(`diff ratio=${d.ratio.toFixed(6)} (${d.pixels}/${d.total} pixels) >= ${maxDiffRatio}`);
          const expPath = join(outDir, `${lane}-expected.png`);
          const diffPath = join(outDir, `${lane}-diff.png`);
          copyFileSync(goldenPath, expPath);
          entry.expected = expPath;
          if (d.diffBuffer) { writeFileSync(diffPath, d.diffBuffer); entry.diff = diffPath; }
        }
      }
    }
    entry.ok = entry.failures.length === 0;
    results.push(entry);
  }
} finally {
  await browser.close();
  server.close();
}
const record = { when: new Date().toISOString(), url, updateGolden, threshold,
                 maxDiffRatio, results,
                 ok: results.length > 0 && results.every((r) => r.ok) };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
