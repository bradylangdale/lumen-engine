#!/usr/bin/env node
// Orbit regression check (#116/#117): the visual gate shoots only the
// fixed initial camera, so a winding/normal bug that hides back faces
// during an orbit passed CI while Brady saw "only 3 faces" on iPhone.
// This check drags the orbit camera through azimuths (front + side) and
// through polar extremes (top + bottom, Brady 8083860472 on 901b5c9:
// "top, right, front" only — the horizontal-only version never proved
// the -Y face), asserting the box is present with >= 2 distinct
// flat-shaded face tones at each orbited stop, plus __lumen ok:true
// at every stop.
// Pixel readback uses preserveDrawingBuffer (demo.html sets it) via a
// 2D copy canvas — no pngjs/pixelmatch needed.
// Usage: node scripts/orbit-check.mjs [--out orbit-check.json] [--out-dir DIR]
// Needs: npm install --no-save --no-package-lock puppeteer-core
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const opt = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const outPath = opt('out', 'orbit-check.json');
const outDir = opt('out-dir', 'orbit-check');
mkdirSync(outDir, { recursive: true });
const root = join(import.meta.dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
const server = createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
  const path = normalize(join(root, rel));
  if (!existsSync(path)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.split('.').pop() ? '.' + path.split('.').pop() : ''] || 'application/octet-stream' });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/apps/web/demo.html`;
const launchOpts = launchOptions('webgl2');
// Terminal CHROME_PATH is MSYS-style (/c/...); Windows Node needs C:/...
if (/^\/([A-Za-z])\//.test(launchOpts.executablePath))
  launchOpts.executablePath = launchOpts.executablePath.replace(/^\/([A-Za-z])\//, '$1:/');
const browser = await puppeteer.launch(launchOpts);
const page = await browser.newPage();
await page.setViewport({ width: 960, height: 540 });
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
await page.waitForFunction(() => window.__lumen && window.__lumen.frame >= 30, { timeout: 30000 });
await new Promise((r) => setTimeout(r, 400));
// Index regression (Brady 8084517186): demo boxGeometry used
// base = pos.length / 3 on a 6-floats-per-vertex interleaved array,
// so faces 1-5 indexed the wrong vertices / past the 24-vertex array
// and only +Z/+X/+Y ever drew. __lumenBox must report max index 23
// and all 6 distinct normals in the expanded draw buffer.
const boxGeoCheck = await page.evaluate(() => window.__lumenBox);
const boxGeoOk = boxGeoCheck && boxGeoCheck.maxIndex === 23 && boxGeoCheck.distinctNormals === 6;
console.log('box-geometry', JSON.stringify(boxGeoCheck), boxGeoOk ? 'PASS' : 'FAIL');
// Count distinct flat-shaded box tones: saturated per-face pixels
// (#129/#120 face colors: min channel <= 90, max >= 170, grouped by /16
// quantization, >=200 px per group). >=2 groups means front + side
// faces both rasterized with different colors/normals. The previous
// orange-only window (r high, g mid, b low) missed green/blue/cyan
// faces entirely once the box went per-face.
const sample = () => page.evaluate(() => {
  const c = document.querySelector('#gl');
  const tmp = document.createElement('canvas'); tmp.width = c.width; tmp.height = c.height;
  const ctx = tmp.getContext('2d'); ctx.drawImage(c, 0, 0);
  const d = ctx.getImageData(0, 0, tmp.width, tmp.height).data;
  const groups = new Map();
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    if (Math.min(r, g, b) <= 90 && Math.max(r, g, b) >= 170) {
      const k = `${r >> 4},${g >> 4},${b >> 4}`;
      groups.set(k, (groups.get(k) || 0) + 1);
    }
  }
  const tones = [...groups.entries()].filter(([, n]) => n >= 200).sort((a, b) => b[1] - a[1]);
  return { lumen: window.__lumen, boxPixels: [...groups.values()].reduce((a, b) => a + b, 0), tones };
});
const stops = [];
const record = async (name) => {
  const s = await sample();
  stops.push({ name, ok: s.lumen.ok, drawCalls: s.lumen.drawCalls, triangles: s.lumen.triangles, boxPixels: s.boxPixels, distinctTones: s.tones.length, tones: s.tones.slice(0, 4) });
  console.log(name, JSON.stringify(stops.at(-1)));
};
await record('azimuth-0-initial');
const canvas = await page.$('#gl');
const box = await canvas.boundingBox();
async function drag(dx) {
  // Drag inside the viewport: the 896x504 canvas starts below the
  // header, so boundingBox centre y can sit past the 540px viewport
  // and the mouse never lands on the canvas. y=box.y+120 is on the
  // canvas and inside the viewport; horizontal drag only moves azimuth.
  const x = box.x + box.width / 2, y = box.y + 120;
  await page.mouse.move(x, y); await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x + (dx * i) / 10, y); await new Promise((r) => setTimeout(r, 30)); }
  await page.mouse.up(); await new Promise((r) => setTimeout(r, 500));
}
await drag(400); await record('azimuth-after-drag-400px');
await drag(400); await record('azimuth-after-drag-800px-total');
// Polar leg via arrow keys (demo.html keydown: ArrowDown polar += 0.1,
// ArrowUp polar -= 0.1). A 300px pointer drag overshoots past the
// ground plane (y=-1.2): camera y = -5*cos(pi/2+1.5) < -1.2 puts the
// ground in front of the box and boxPixels drops to 0. Two ArrowDowns
// (polar pi/2 -> 1.77, camera y ~-0.9, above the ground, -Y in view),
// then four ArrowUps (polar -> 1.37, camera y ~+1.5, +Y in view).
async function arrowPolar(key, count) {
  for (let i = 0; i < count; i++) { await page.keyboard.press(key); await new Promise((r) => setTimeout(r, 150)); }
  await new Promise((r) => setTimeout(r, 500));
}
await arrowPolar('ArrowDown', 2); await record('polar-arrowdown-2x-bottom');
await arrowPolar('ArrowUp', 4); await record('polar-arrowup-4x-top');
const orbited = stops.filter((s) => s.name.startsWith('azimuth-after') || s.name.startsWith('polar-'));
const pass = boxGeoOk && stops.every((s) => s.ok) && orbited.every((s) => s.boxPixels > 500 && s.distinctTones >= 2);
const report = { pass, boxGeometry: boxGeoCheck, stops };
writeFileSync(outPath, JSON.stringify(report, null, 2));
await browser.close(); server.close();
console.log('orbit-check', pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
