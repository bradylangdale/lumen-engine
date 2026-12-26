#!/usr/bin/env node
// Local visual check for apps/web/demo.html (#79 / #81): runs the demo in
// headless Chrome (SwiftShader) at desktop AND phone-emulated viewports,
// asserts the __lumen contract, and writes screenshots for vision_analyze
// review (the caller inspects the PNGs and posts the verdict + counters
// in the PR). Headless emulation is NOT a real device: label results
// accordingly; real-phone evidence still closes #79 acceptance 1/3.
//
// Usage: node scripts/vision-check.mjs [--base URL] [--out-dir DIR]
//        [--min-frames N] [--timeout-ms N]
//   --out-dir default: vision-check (git-ignored scratch by default;
//          pass --out-dir evidence to commit screenshots as PR evidence)
// Needs puppeteer-core (npm install --no-save --no-package-lock
// puppeteer-core) and Chrome; CHROME_PATH overrides the executable.
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const base = opt('base', 'http://127.0.0.1:8000');
const outDir = opt('out-dir', 'vision-check');
const timeoutMs = Number(opt('timeout-ms', '60000'));
const minFrames = Number(opt('min-frames', '30'));
const url = `${base}/apps/web/demo.html`;

mkdirSync(outDir, { recursive: true });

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

const runs = [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
];
const results = [];
try {
  for (const run of runs) {
    const page = await browser.newPage();
    await page.setViewport(run.viewport);
    const entry = { name: run.name, url, viewport: run.viewport, ok: false, failures: [], evidence: null, screenshot: null };
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      await page.waitForFunction(
        (n) => window.__lumenFrame >= n, { timeout: timeoutMs }, minFrames);
      const data = await page.evaluate(() => {
        const c = document.querySelector('#gl');
        return {
          lumen: window.__lumen, demo: window.__lumenDemo__ ?? null,
          canvas: c ? { buffer: [c.width, c.height], css: [c.clientWidth, c.clientHeight] } : null,
          dpr: window.devicePixelRatio,
          backendText: document.querySelector('#backend')?.textContent || '',
          outTail: document.querySelector('#out')?.textContent?.slice(-400) || '',
        };
      });
      const L = data.lumen || {};
      if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
      if (!(L.fps > 0)) entry.failures.push(`fps=${L.fps} not >0`);
      if (L.drawCalls !== 4) entry.failures.push(`drawCalls=${L.drawCalls} != 4`);
      if (L.triangles !== 3952) entry.failures.push(`triangles=${L.triangles} != 3952`);
      if (run.name === 'phone' && data.canvas) {
        // DPR-aware: buffer must be CSS size x DPR (cap 2), not 960x540.
        const [bw, bh] = data.canvas.buffer, [cw, ch] = data.canvas.css;
        if (bw <= cw || bh <= ch)
          entry.failures.push(`phone buffer ${bw}x${bh} not DPR-scaled over CSS ${cw}x${ch}`);
        if (bw === 960 && bh === 540)
          entry.failures.push('phone still hard-coded 960x540');
      }
      entry.evidence = { ...data, label: 'headless SwiftShader emulation, not a real device' };
    } catch (e) {
      entry.failures.push(`exception: ${e.message}`);
    }
    const shot = join(outDir, `demo-${run.name}.png`);
    await page.screenshot({ path: shot });
    entry.screenshot = shot;
    entry.ok = entry.failures.length === 0;
    results.push(entry);
    await page.close();
  }
} finally {
  await browser.close();
}

const record = { when: new Date().toISOString(), base, minFrames, results,
                 ok: results.length === 2 && results.every((r) => r.ok) };
writeFileSync(join(outDir, 'vision-check.json'), JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
