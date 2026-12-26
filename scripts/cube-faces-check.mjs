// Cube face-color check: each of the 6 faces a different known color,
// viewed straight-on, pixel-verified in scene.
//   node scripts/cube-faces-check.mjs [--out evidence/cube-faces]
// Drives spikes/m0/cube-faces.html (webgl2 profile), for each face:
//   setFace -> readPixels(full frame) -> assert center pixel == face
//   color exactly AND face-color pixels > 10% of frame -> screenshot.
// Exits 0 iff all 6 faces pass; writes <out>/report.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { launchOptions } from './harness.mjs';

const FACES = [
  { name: '+Z', color: [255, 0, 0] },
  { name: '-Z', color: [0, 255, 0] },
  { name: '+X', color: [0, 0, 255] },
  { name: '-X', color: [255, 255, 0] },
  { name: '+Y', color: [255, 0, 255] },
  { name: '-Y', color: [0, 255, 255] },
];
const MIN_FRACTION = 0.10;
const out = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] : 'evidence/cube-faces';
mkdirSync(out, { recursive: true });

const browser = await puppeteer.launch(launchOptions('webgl2'));
const report = { when: new Date().toISOString(), faces: {}, ok: true };
try {
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('PAGEERROR', e.message));
  await page.goto('http://127.0.0.1:8123/spikes/m0/cube-faces.html',
    { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.__lumenCubeFaces?.ready, { timeout: 20000 });
  for (const { name, color } of FACES) {
    await page.evaluate(n => window.__lumenCubeFacesSet(n), name);
    await page.waitForFunction(n => window.__lumenCubeFaces?.face === n, { timeout: 5000 }, name);
    const state = await page.evaluate(() => window.__lumenCubeFaces);
    const pixels = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      const gl = canvas.getContext('webgl2');
      const px = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return { w: canvas.width, h: canvas.height, px: Array.from(px) };
    });
    const { w, h, px } = pixels;
    const center = (Math.floor(h / 2) * w + Math.floor(w / 2)) * 4;
    const centerPixel = [px[center], px[center + 1], px[center + 2], px[center + 3]];
    let faceCount = 0;
    for (let i = 0; i < px.length; i += 4)
      if (px[i] === color[0] && px[i + 1] === color[1] && px[i + 2] === color[2]) faceCount++;
    const fraction = faceCount / (w * h);
    const pass = state.glError === null
      && centerPixel[0] === color[0] && centerPixel[1] === color[1] && centerPixel[2] === color[2]
      && fraction > MIN_FRACTION;
    report.faces[name] = { color, centerPixel, facePixels: faceCount,
      fraction: +fraction.toFixed(4), glError: state.glError, pass };
    report.ok &&= pass;
    console.log(`${name} ${pass ? 'PASS' : 'FAIL'} center=${centerPixel.join(',')} fraction=${fraction.toFixed(4)} glError=${state.glError}`);
    const box = await page.evaluate(() => {
      const r = document.querySelector('#gl').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    await page.screenshot({ path: join(out, name.replace('+', 'plus').replace('-', 'minus') + '.png'), clip: box });
  }
} finally {
  await browser.close();
}
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(report.ok ? 'CUBE-FACES OK' : 'CUBE-FACES FAIL');
process.exit(report.ok ? 0 : 1);
