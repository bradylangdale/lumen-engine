#!/usr/bin/env node
// Integration pixel test (#88): drive apps/web/demo.html in headless Chrome
// (SwiftShader) at desktop and phone-emulated viewports, wait for
// __lumenFrame >= 30, then assert the REAL frame via gl.readPixels —
// counters alone proved the loop ran, not that box + quad + ground +
// shadow rendered. The canvas is created with preserveDrawingBuffer: true
// (apps/web/demo.html), so readPixels reads the last presented frame
// without a screenshot round-trip; a canvas-element screenshot is still
// captured per run for the PR artifact.
// Usage: node scripts/integration-check.mjs [--out FILE]
//        [--screenshot-dir DIR] [--min-frames N] [--timeout-ms N]
//        [--drop-ground] (negative control: ?drop=ground, must FAIL)
//        [--no-determinism] (skip the second desktop run)
// No repo dependency: npm install --no-save --no-package-lock
// puppeteer-core; CHROME_PATH overrides the executable.
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = (name) => args.includes(`--${name}`);
const out = opt('out', 'integration-check.json');
const shotDir = opt('screenshot-dir', 'integration-check');
const timeoutMs = Number(opt('timeout-ms', '60000'));
const minFrames = Number(opt('min-frames', '30'));
const dropGround = has('drop-ground');
const determinism = !has('no-determinism');
mkdirSync(shotDir, { recursive: true });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.css': 'text/css', '.svg': 'image/svg+xml' };
const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const server = createServer((req, res) => {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '')));
  if (!path.startsWith(root) || !existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const url = `${base}/apps/web/demo.html${dropGround ? '?drop=ground' : ''}`;

const chromeCandidates = [
  process.env.CHROME_PATH, 'google-chrome-stable', 'google-chrome',
  'chromium-browser', 'chromium', '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const executablePath = chromeCandidates.find((p) => existsSync(p))
  || chromeCandidates.find((p) => !p.includes('/') && !p.includes('\\'))
  || chromeCandidates[0];

// In-page pixel scan of the presented frame. GL y is bottom-up; bboxes are
// reported flipped to page coordinates (y=0 at top).
const PIXEL_SCAN = () => {
  const canvas = document.querySelector('#gl');
  const gl = canvas.getContext('webgl2');
  const W = canvas.width, H = canvas.height;
  const buf = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  const isBg = (r, g, b) => r < 40 && g < 50 && b < 80; // clear (0.02,0.04,0.12)
  // #129: box is per-face colored (+Z red, -Z green, +X blue, -X
  // yellow, +Y magenta, -Y cyan), so no single hue window fits — a
  // strongly saturated pixel (some channel <= 90, another >= 170)
  // separates all six face colors from the desaturated ground, the
  // teal quad, and the dark background. (Pre-#129: warm orange
  // window r>200/g 170-240/b<160, tuned to [0.9,0.45,0.1].)
  const isBox = (r, g, b) => Math.min(r, g, b) <= 90 && Math.max(r, g, b) >= 170;
  const isTeal = (r, g, b) => r < 180 && g > 210 && b > 200;
  const isGround = (r, g, b) => r > 150 && r < 230 && g > 150 && g < 230 && b > 150 && b < 230;
  let box = 0, teal = 0, ground = 0, nonBg = 0;
  const bbox = { box: [], teal: [], ground: [] };
  const groundLum = [];
  const corner = (x, y) => { const i = (y * W + x) * 4; return [buf[i], buf[i + 1], buf[i + 2]]; };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, r = buf[i], g = buf[i + 1], b = buf[i + 2];
      const py = H - 1 - y; // page y
      if (!isBg(r, g, b)) nonBg++;
      if (isBox(r, g, b)) { box++; bbox.box.push([x, py]); }
      if (isTeal(r, g, b)) { teal++; bbox.teal.push([x, py]); }
      if (isGround(r, g, b)) { ground++; bbox.ground.push([x, py]); groundLum.push((r + g + b) / 3); }
    }
  }
  const bb = (pts) => {
    if (!pts.length) return { n: 0 };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    return { n: pts.length, x: [x0, x1], y: [y0, y1] };
  };
  groundLum.sort((a, b) => a - b);
  const p10 = groundLum.length ? groundLum[Math.floor(0.1 * (groundLum.length - 1))] : 0;
  const p90 = groundLum.length ? groundLum[Math.ceil(0.9 * (groundLum.length - 1))] : 0;
  const shadowed = groundLum.filter((l) => l < 180).length; // shadowed vs lit (199-218) ground
  return {
    width: W, height: H, box, teal, ground, nonBg,
    nonBgPct: +(100 * nonBg / (W * H)).toFixed(2),
    boxBBox: bb(bbox.box), tealBBox: bb(bbox.teal), groundBBox: bb(bbox.ground),
    groundLumP10: +p10.toFixed(1), groundLumP90: +p90.toFixed(1),
    groundLumSpread: +(p90 - p10).toFixed(1),
    groundLumMin: groundLum.length ? +groundLum[0].toFixed(1) : 0,
    groundLumMax: groundLum.length ? +groundLum[groundLum.length - 1].toFixed(1) : 0,
    groundShadowed: shadowed,
    corners: { tl: corner(0, H - 1), tr: corner(W - 1, H - 1),
               bl: corner(0, 0), br: corner(W - 1, 0) },
  };
};

async function run(browser, name, viewport) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  const entry = { name, viewport, url, ok: false, failures: [], lumen: null, pixels: null, screenshot: null };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction((n) => window.__lumenFrame >= n, { timeout: timeoutMs }, minFrames);
    const lumen = await page.evaluate(() => window.__lumen);
    const pixels = await page.evaluate(PIXEL_SCAN);
    // #100: the buffer must be the viewport's CSS box times DPR (capped 2),
    // not a fixed 960x540 — a phone lane reading 960x540 proves nothing
    // about the phone view (box at layout x 428-531 sat past the 390px
    // fold). Desktop caps at 960 CSS px, so the same formula holds there.
    const canvasGeo = await page.evaluate(() => {
      const c = document.querySelector('#gl');
      return { width: c.width, height: c.height,
               clientWidth: c.clientWidth, clientHeight: c.clientHeight,
               dpr: window.devicePixelRatio || 1 };
    });
    entry.canvas = canvasGeo;
    const dprCap = Math.min(canvasGeo.dpr, 2);
    if (canvasGeo.width !== Math.max(1, Math.floor((canvasGeo.clientWidth || 960) * dprCap)))
      entry.failures.push(`canvas buffer ${canvasGeo.width}x${canvasGeo.height} != CSS box ${canvasGeo.clientWidth}x${canvasGeo.clientHeight} * DPR ${dprCap}`);
    if (canvasGeo.height !== Math.max(1, Math.floor((canvasGeo.clientHeight || 540) * dprCap)))
      entry.failures.push(`canvas buffer height ${canvasGeo.height} != CSS height ${canvasGeo.clientHeight} * DPR ${dprCap}`);
    if (name === 'phone' && canvasGeo.width === 960 && canvasGeo.height === 540)
      entry.failures.push('phone lane read fixed 960x540 buffer, not the phone viewport');
    entry.lumen = lumen; entry.pixels = pixels;
    const L = lumen || {}, P = pixels;
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (!(L.fps > 0)) entry.failures.push(`fps=${L.fps} not >0`);
    if (L.drawCalls !== 3) entry.failures.push(`drawCalls=${L.drawCalls} != 3`);
    if (L.triangles !== 16) entry.failures.push(`triangles=${L.triangles} != 16`);
    if (L.shadow !== true) entry.failures.push(`shadow=${L.shadow} != true`);
    if (L.ok !== true) entry.failures.push(`ok=${L.ok} != true (error=${L.error ?? 'none'})`);
    if (P.box < 1000) entry.failures.push(`box face pixels=${P.box} < 1000`);
    if (P.teal < 1000) entry.failures.push(`teal quad pixels=${P.teal} < 1000`);
    if (P.ground < 1000) entry.failures.push(`ground pixels=${P.ground} < 1000`);
    // Relative: phone buffer is DPR-scaled (~716x402 vs desktop 960x540),
    // so an absolute 300px top fails a correctly-sized phone canvas.
    if (P.groundBBox.n && P.groundBBox.y[0] < 0.55 * P.height)
      entry.failures.push(`ground top y=${P.groundBBox.y[0]} < ${Math.round(0.55 * P.height)} (covers box/quad)`);
    if (P.groundLumMax - P.groundLumMin < 40)
      entry.failures.push(`ground luminance range=${P.groundLumMin}-${P.groundLumMax} < 40 (no shadow contrast)`);
    if (P.groundShadowed < 10)
      entry.failures.push(`shadowed ground pixels=${P.groundShadowed} < 10`);
    // #100 direction lock: the majority of ground must be LIT (p90 in the
    // lit band, shadowed minority). Inverted shadow comparison gives
    // p90 ~173 and ~95% shadowed, so both fail there.
    if (P.groundLumP90 < 199)
      entry.failures.push(`ground lit p90=${P.groundLumP90} < 199 (shadow inverted?)`);
    if (P.ground > 0 && P.groundShadowed > P.ground * 0.1)
      entry.failures.push(`shadowed ground=${P.groundShadowed} > 10% of ground=${P.ground} (shadow inverted?)`);
    if (P.nonBgPct <= 5) entry.failures.push(`non-background=${P.nonBgPct}% <= 5%`);
    // Top corners are clear colour; bottom corners sit on the ground plane.
    for (const k of ['tl', 'tr']) {
      const c = P.corners[k];
      if (!(c[0] < 40 && c[1] < 50 && c[2] < 80)) entry.failures.push(`corner ${k}=${c} not clear colour`);
    }
    for (const k of ['bl', 'br']) {
      const c = P.corners[k];
      if (!(c[0] > 150 && c[0] < 230 && c[1] > 150 && c[1] < 230 && c[2] > 150 && c[2] < 230))
        entry.failures.push(`corner ${k}=${c} not ground-pale`);
    }
    const el = await page.$('#gl');
    const shot = join(shotDir, `${name}${dropGround ? '-drop-ground' : ''}.png`);
    await el.screenshot({ path: shot });
    entry.screenshot = shot;
  } catch (e) {
    entry.failures.push(`exception: ${e.message}`);
  }
  entry.ok = entry.failures.length === 0;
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
  results.push(await run(browser, 'desktop', { width: 1280, height: 800 }));
  results.push(await run(browser, 'phone', { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }));
  if (determinism && !dropGround) {
    const again = await run(browser, 'desktop-again', { width: 1280, height: 800 });
    const a = results[0].pixels, b = again.pixels;
    again.failures.push(...(a && b && (a.box !== b.box || a.teal !== b.teal || a.ground !== b.ground)
      ? [`determinism: run1 box=${a.box} teal=${a.teal} ground=${a.ground} vs run2 box=${b.box} teal=${b.teal} ground=${b.ground}`] : []));
    again.ok = again.failures.length === 0;
    results.push(again);
  }
} finally {
  await browser.close();
  server.close();
}
const record = { when: new Date().toISOString(), url, dropGround, determinism,
  results, ok: results.length > 0 && results.every((r) => r.ok) };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
