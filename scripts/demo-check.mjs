#!/usr/bin/env node
// Unified demo check (#93): one run proves both lanes.
//  WebGL2 lane: load demo.html on the WebGL2 profile, wait for
//    __lumenFrame >= min-frames, then readPixels pixelCheck in-page
//    (preserveDrawingBuffer:true on the canvas) — count non-clear-colour
//    pixels and distinct colours; a single triangle / blank frame fails.
//    __lumen must publish drawCalls===4, triangles===3952, ok===true
//    (box 12 + quad 2 + ground 2 + Suzanne monkey 3936), and
//    window.__lumenMonkey must prove the glTF loader ran
//    (ok present since #87; the getError drain is the page's own).
//  WebGPU lane: load demo.html on the chosen WebGPU profile and call
//    window.__lumenWebGPUProbe() — requestAdapter retry, adapter.info +
//    isFallbackAdapter + powerPreference, uncaptured-error + validation
//    error scope around setup/frame 1, buffer.mapAsync readback.
// Usage: node scripts/demo-check.mjs [--url URL] [--profile webgpu|webgpu-vulkan|webgpu-native]
//        [--out FILE] [--min-frames N] [--timeout-ms N]
// No repo dependency: puppeteer-core + preinstalled Chrome (CHROME_PATH).
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { launchOptions, classifyAdapterNull } from './harness.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const url = opt('url', 'http://127.0.0.1:8000/apps/web/demo.html');
const out = opt('out', 'demo-check.json');
const minFrames = Number(opt('min-frames', '30'));
const timeoutMs = Number(opt('timeout-ms', '60000'));
const webgpuProfile = opt('profile', 'webgpu');

const record = { url, webgpuProfile, lanes: {}, ok: false, failures: [] };
const fail = (msg) => record.failures.push(msg);

async function webgl2Lane() {
  const browser = await puppeteer.launch(launchOptions('webgl2'));
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(
      (n) => window.__lumenFrame >= n, { timeout: timeoutMs }, minFrames);
    const lumen = await page.evaluate(() => window.__lumen);
    const pixelCheck = await page.evaluate(() => {
      const canvas = document.querySelector('#gl');
      const gl = canvas.getContext('webgl2');
      if (!gl) return { error: 'no webgl2 context' };
      const px = new Uint8Array(960 * 540 * 4);
      gl.readPixels(0, 0, 960, 540, gl.RGBA, gl.UNSIGNED_BYTE, px);
      // Clear colour is (0.02, 0.04, 0.12) ~ (5, 10, 31) in 8-bit.
      let nonClear = 0;
      const colours = new Set();
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] !== 5 || px[i + 1] !== 10 || px[i + 2] !== 31) nonClear++;
        colours.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
      }
      return { nonClearPixels: nonClear, distinctColours: colours.size };
    });
    record.lanes.webgl2 = { lumen, pixelCheck };
    if (!lumen || lumen.frame < minFrames) fail(`webgl2: frame=${lumen?.frame} < min ${minFrames}`);
    if (!(lumen?.fps > 0)) fail(`webgl2: fps=${lumen?.fps} not >0`);
    if (lumen?.drawCalls !== 4) fail(`webgl2: drawCalls=${lumen?.drawCalls} != 4`);
    if (lumen?.triangles !== 3952) fail(`webgl2: triangles=${lumen?.triangles} != 3952`);
    if (lumen?.ok !== true) fail(`webgl2: ok=${lumen?.ok} != true (error=${lumen?.error ?? 'none'})`);
    const monkey = lumen?.monkey ?? null;
    if (monkey?.name !== 'Suzanne') fail(`webgl2: monkey=${JSON.stringify(monkey)} (loader did not publish Suzanne)`);
    if (monkey?.vertexCount !== 11808) fail(`webgl2: monkey vertexCount=${monkey?.vertexCount} != 11808`);
    if (monkey?.triangleCount !== 3936) fail(`webgl2: monkey triangleCount=${monkey?.triangleCount} != 3936`);
    if (monkey?.material?.metalness !== 0.8 || monkey?.material?.roughness !== 0.35)
      fail(`webgl2: monkey material=${JSON.stringify(monkey?.material)} != violet metalness 0.8 / roughness 0.35`);
    if (monkey?.offset?.[0] !== -1.6) fail(`webgl2: monkey offset=${JSON.stringify(monkey?.offset)} (expected x=-1.6, left of cube)`);
    if (pixelCheck?.error) fail(`webgl2: readPixels ${pixelCheck.error}`);
    else if (pixelCheck.nonClearPixels < 100) fail(`webgl2: only ${pixelCheck.nonClearPixels} non-clear pixels — blank/one-triangle frame`);
    else if (pixelCheck.distinctColours < 4) fail(`webgl2: only ${pixelCheck.distinctColours} distinct colours (clear + box + quad + shading expected)`);
  } finally { await browser.close(); }
}

async function webgpuLane() {
  const browser = await puppeteer.launch(launchOptions(webgpuProfile));
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    const probe = await page.evaluate(() => window.__lumenWebGPUProbe());
    record.lanes.webgpu = { profile: webgpuProfile, probe };
    if (!probe.present) fail(`webgpu: ${probe.reason ?? classifyAdapterNull(3)}`);
    if (probe.present && probe.device !== true) fail(`webgpu: device=${probe.device} (${probe.error ?? 'no error captured'})`);
    if (probe.errors?.length) fail(`webgpu: errors ${JSON.stringify(probe.errors)}`);
    if (probe.present && probe.readback?.join(',') !== '1,2,3,4')
      fail(`webgpu: mapAsync readback=${JSON.stringify(probe.readback)} != [1,2,3,4]`);
    if (probe.deviceLost) fail(`webgpu: device lost (${probe.deviceLost})`);
  } finally { await browser.close(); }
}

await webgl2Lane();
await webgpuLane();
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record));
process.exit(record.ok ? 0 : 1);
