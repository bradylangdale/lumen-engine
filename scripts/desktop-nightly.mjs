#!/usr/bin/env node
// Desktop nightly assertion (#46): drive apps/web/demo.html in headless
// Chrome (SwiftShader on the runner) and read the page's debug contract.
// window.__lumen is published every frame; wait until __lumenFrame >=
// min-frames (default 30, the frame at which DEMO_JSON/PERF_JSON are
// logged), then assert fps>0, drawCalls===3 and triangles===16 — the
// exact debug contract (main pass: box 12 + glTF quad 2 + ground 2;
// the shadow pass re-draws box+quad for depth only, not counted), not
// the loose 1..100 budget: a single-triangle regression must fail, not
// pass in range.
// No repo dependency: the workflow installs puppeteer-core with
// `npm install --no-save --no-package-lock puppeteer-core` and uses the
// runner's preinstalled google-chrome-stable (CHROME_PATH override).
// Usage: node scripts/desktop-nightly.mjs [--url URL] [--out FILE]
//        [--min-frames N] [--timeout-ms N]
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const url = opt('url', 'http://127.0.0.1:8000/apps/web/demo.html');
const out = opt('out', 'desktop-nightly.json');
const minFrames = Number(opt('min-frames', '30'));
const timeoutMs = Number(opt('timeout-ms', '60000'));

const browser = await puppeteer.launch({
  executablePath:
    process.env.CHROME_PATH || 'google-chrome-stable',
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-gpu',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--window-size=960,540',
  ],
});
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForFunction(
    (n) => window.__lumenFrame >= n,
    { timeout: timeoutMs },
    minFrames,
  );
  const lumen = await page.evaluate(() => window.__lumen);
  await page.screenshot({ path: 'desktop-nightly.png' });
  const record = { url, minFrames, ...lumen, ok: false, failures: [] };
  if (!lumen || lumen.frame < minFrames)
    record.failures.push(`frames=${lumen?.frame} < min ${minFrames}`);
  if (!lumen || !(lumen.fps > 0)) record.failures.push(`fps=${lumen?.fps} not >0`);
  if (!lumen || !(lumen.drawCalls === 3))
    record.failures.push(`drawCalls=${lumen?.drawCalls} != 3`);
  if (!lumen || !(lumen.triangles === 16))
    record.failures.push(`triangles=${lumen?.triangles} != 16`);
  if (!lumen || lumen.ok !== true)
    record.failures.push(`ok=${lumen?.ok} != true (error=${lumen?.error ?? 'none'})`);
  record.ok = record.failures.length === 0;
  writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify(record));
  process.exit(record.ok ? 0 : 1);
} finally {
  await browser.close();
}
