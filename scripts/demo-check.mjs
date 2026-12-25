#!/usr/bin/env node
// Headless demo suite (#82): executes every M0/M1 demo page in Chrome
// (SwiftShader) and asserts the page's own machine-readable contract —
// not just "HTTP 200". Previously only apps/web/demo.html had a headless
// assertion (scripts/desktop-nightly.mjs); the M0 spikes (#2/#3/#4/#5)
// were eyeballed. This driver closes that gap and reports a backend
// truth check for demo.html: the __lumen.webgpuProbe must be resolved
// (present + adapter), pixelCheck.ok must be true, and #backend must
// name WebGL2 as the rendering backend.
//
// Pages (all local except pyodide's CDN):
//   demo     apps/web/demo.html        __lumenFrame>=30, fps>0, drawCalls 3,
//                                      triangles 16, pixelCheck.ok
//   triangle spikes/m0/triangle.html   __lumenTriangle__: webgl2.ok, webgpu.ok
//                                      with pixelCheck (blank canvas = fail)
//   index    spikes/m0/index.html      __lumenCapabilities__: backend in
//                                      {webgpu, webgl2}, webgl2.present, pyodide.ok
//   perf     spikes/m0/perf.html       __lumenPerf__: frames>=10, fps>0
//   pyodide  spikes/m0/pyodide.html    __lumenPyodide__: ok, 1+1 === 2
//
// Usage: node scripts/demo-check.mjs [--all | --page demo|triangle|index|perf|pyodide]
//        [--base URL] [--out FILE] [--timeout-ms N]
//        [--screenshot-dir DIR] [--phone] (390x844 @ DPR 2, demo only)
//        [--min-frames N]
// No repo dependency: install puppeteer-core with
// `npm install --no-save --no-package-lock puppeteer-core`; CHROME_PATH
// overrides the executable (default google-chrome-stable).
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = (name) => args.includes(`--${name}`);
const base = opt('base', 'http://127.0.0.1:8000');
const out = opt('out', 'demo-check.json');
const timeoutMs = Number(opt('timeout-ms', '60000'));
const minFrames = Number(opt('min-frames', '30'));
const shotDir = opt('screenshot-dir', 'demo-check');
const phone = has('phone');
const pageArg = opt('page', null);
const pages = pageArg ? [pageArg] : has('all') ? ['demo', 'triangle', 'index', 'perf', 'pyodide'] : ['demo'];

const PAGES = {
  demo: `${base}/apps/web/demo.html`,
  triangle: `${base}/spikes/m0/triangle.html`,
  index: `${base}/spikes/m0/index.html`,
  perf: `${base}/spikes/m0/perf.html`,
  pyodide: `${base}/spikes/m0/pyodide.html`,
};

mkdirSync(shotDir, { recursive: true });

const chromeCandidates = [
  process.env.CHROME_PATH, 'google-chrome-stable', 'google-chrome',
  'chromium-browser', 'chromium',
  '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser', '/usr/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const executablePath = chromeCandidates.find((p) => existsSync(p))
  || chromeCandidates.find((p) => !p.includes('/') && !p.includes('\\'))
  || chromeCandidates[0];

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--use-angle=swiftshader',
         '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu',
         '--window-size=1280,800'],
});

const results = [];
try {
  for (const name of pages) {
    const url = PAGES[name];
    if (!url) throw new Error(`unknown --page ${name}`);
    const page = await browser.newPage();
    if (phone && name === 'demo') {
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2,
                               isMobile: true, hasTouch: true });
    } else {
      await page.setViewport({ width: 1280, height: 800 });
    }
    const entry = { name, url, ok: false, failures: [], evidence: null };
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      let data;
      if (name === 'demo') {
        await page.waitForFunction(
          (n) => window.__lumenFrame >= n && window.__lumenPixelCheck,
          { timeout: timeoutMs }, minFrames);
        data = await page.evaluate(() => ({
          lumen: window.__lumen, demo: window.__lumenDemo__,
          pixelCheck: window.__lumenPixelCheck,
          backendText: document.querySelector('#backend')?.textContent || '',
        }));
        const L = data.lumen || {};
        if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
        if (!(L.fps > 0)) entry.failures.push(`fps=${L.fps} not >0`);
        if (L.drawCalls !== 3) entry.failures.push(`drawCalls=${L.drawCalls} != 3`);
        if (L.triangles !== 16) entry.failures.push(`triangles=${L.triangles} != 16`);
        if (L.backend !== 'webgl2') entry.failures.push(`backend=${L.backend} != webgl2`);
        if (!L.webgpuProbe || typeof L.webgpuProbe.present !== 'boolean')
          entry.failures.push('webgpuProbe missing/not resolved');
        else if (!['ok', 'none', 'absent'].includes(L.webgpuProbe.adapter))
          entry.failures.push(`webgpuProbe.adapter=${L.webgpuProbe.adapter}`);
        if (!data.pixelCheck?.ok) entry.failures.push(`pixelCheck=${JSON.stringify(data.pixelCheck)}`);
        if (!/WebGL2 \(Tier 0\)/.test(data.backendText))
          entry.failures.push(`#backend does not name WebGL2: ${data.backendText}`);
        entry.evidence = { lumen: L, webgpuProbe: L.webgpuProbe,
                           pixelCheck: data.pixelCheck, backendText: data.backendText };
      } else if (name === 'triangle') {
        await page.waitForFunction(() => !!window.__lumenTriangle__, { timeout: timeoutMs });
        data = await page.evaluate(() => window.__lumenTriangle__);
        if (data.webgl2?.ok !== true) entry.failures.push(`webgl2.ok=${data.webgl2?.ok} error=${data.webgl2?.error}`);
        if (typeof data.webgpu?.ok !== 'boolean') entry.failures.push(`webgpu.ok missing (error=${data.webgpu?.error})`);
        entry.evidence = data;
      } else if (name === 'index') {
        await page.waitForFunction(() => !!window.__lumenCapabilities__, { timeout: timeoutMs });
        data = await page.evaluate(() => window.__lumenCapabilities__);
        if (!['webgpu', 'webgl2'].includes(data.backend)) entry.failures.push(`backend=${data.backend}`);
        if (data.webgl2?.present !== true) entry.failures.push('webgl2.present != true');
        if (typeof data.webgpu?.present !== 'boolean') entry.failures.push('webgpu.present missing');
        if (data.pyodide?.ok !== true) entry.failures.push(`pyodide.ok=${data.pyodide?.ok} error=${data.pyodide?.error}`);
        entry.evidence = { backend: data.backend, webgpu: data.webgpu, webgl2: data.webgl2, pyodide: data.pyodide };
      } else if (name === 'perf') {
        await page.waitForFunction(() => !!window.__lumenPerf__, { timeout: timeoutMs });
        data = await page.evaluate(() => window.__lumenPerf__);
        if (!(data.frames >= 10)) entry.failures.push(`frames=${data.frames} < 10`);
        if (!(data.fps > 0)) entry.failures.push(`fps=${data.fps} not >0`);
        entry.evidence = { frames: data.frames, fps: data.fps, frameTimeMs: data.frameTimeMs };
      } else if (name === 'pyodide') {
        await page.waitForFunction(() => !!window.__lumenPyodide__, { timeout: timeoutMs });
        data = await page.evaluate(() => window.__lumenPyodide__);
        if (data.ok !== true) entry.failures.push(`ok=${data.ok} error=${data.error}`);
        if (data['1+1'] !== 2) entry.failures.push(`1+1=${data['1+1']} != 2`);
        entry.evidence = { ok: data.ok, '1+1': data['1+1'], loadMs: data.loadMs, version: data.version };
      }
    } catch (e) {
      entry.failures.push(`exception: ${e.message}`);
    }
    await page.screenshot({ path: join(shotDir, `${name}.png`) });
    entry.screenshot = join(shotDir, `${name}.png`);
    entry.ok = entry.failures.length === 0;
    results.push(entry);
    await page.close();
  }
} finally {
  await browser.close();
}

const record = { when: new Date().toISOString(), base, phone, results,
                 ok: results.length > 0 && results.every((r) => r.ok) };
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
