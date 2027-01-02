#!/usr/bin/env node
// #413 Sponza doorway/hall proof: the GI relight toggle, captured.
// The Cornell leg (scripts/gi-gpu-relight-check.mjs) proves dispatch
// flips a light; this leg proves the same toggle in the Sponza demo
// at the two acceptance framings — default hall view and the
// doorway camera (#viewDoor) — GPU tier vs CPU tier, plus the
// WebGL2 labelled-fallback report. Per view: GPU and CPU captures
// are pixel-compared (mean abs delta, parity target not a look
// change); the GPU report must publish relightTier 'gpu', the CPU
// report 'cpu', and the WebGL2 report 'cpu' (fallback, no parity
// claim). GI_NATIVE=1 selects the hardware (ANGLE Vulkan) lane and
// records the adapter; SwiftShader stays correctness-only.
//   node scripts/sponza-gi-relight-check.mjs [--out sponza-gi-relight-check.json]
//       [--evidence evidence/sponza-gi-relight]
//   Exit 0 iff both views are captured on both tiers, tiers match,
//   and each view's mean abs delta is inside the parity bound.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, decodePng, launchOptions, opt, serveRepo, waitForFrames,
} from './harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = opt('out', 'sponza-gi-relight-check.json');
const evidenceDir = resolve(opt('evidence', 'evidence/sponza-gi-relight'));
const native = process.env.GI_NATIVE === '1';
const record = { ok: false, lane: native ? 'webgpu-native' : 'webgpu', failures: [], views: {} };
const fail = (msg) => record.failures.push(msg);

const server = await serveRepo();
const browser = await puppeteer.launch({
  ...launchOptions(native ? 'webgpu-native' : 'webgpu', process.env.CHROME_PATH),
  protocolTimeout: 660000,
});
try {
  const openDemo = async (query) => {
    const page = await browser.newPage();
    const errors = collectPageErrors(page);
    await page.goto(`${server.base}/apps/web/sponza-demo.html?${query}`, {
      waitUntil: 'domcontentloaded', timeout: 30000,
    });
    // The proof IIFE publishes __sponzaReport only after ~12 fresh
    // renderer legs; cold-start on SwiftShader exceeds 180s (same
    // budget as sponza-cluster-crack-check). 600s, under the
    // 660s protocolTimeout.
    await page.waitForFunction(
      () => window.__sponzaReport != null, { timeout: 600000 });
    const report = await page.evaluate(() => window.__sponzaReport ?? null);
    const adapter = await page.evaluate(async () => {
      const a = await navigator.gpu?.requestAdapter();
      const info = a?.info ?? {};
      return { present: Boolean(a), vendor: info.vendor ?? null,
        device: info.device ?? null, architecture: info.architecture ?? null,
        isFallbackAdapter: a?.isFallbackAdapter ?? null };
    }).catch(() => null);
    return { page, errors, report, adapter };
  };

  const whiteFrac = (img) => {
    let white = 0;
    for (let i = 0; i < img.px.length; i += 4)
      if (img.px[i] > 250 && img.px[i + 1] > 250 && img.px[i + 2] > 250) white++;
    return white / (img.px.length / 4);
  };
  const capture = async (page, name, maxWhite = 0.5) => {
    // Capture only a presented scene: retry while the canvas is
    // mostly clear-colour white (recut / present gate in flight).
    // The doorway camera looks through the arch at bright sky, so
    // its presented frame is ~97% white too — callers pass a
    // looser bound there and rely on the drawnTriangles change.
    for (let attempt = 1; attempt <= 4; attempt++) {
      const rect = await page.evaluate(() => {
        const r = document.querySelector('#scene').getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const png = await page.screenshot({ clip: rect });
      const img = decodePng(Buffer.from(png));
      if (whiteFrac(img) < maxWhite) {
        mkdirSync(evidenceDir, { recursive: true });
        const file = join(evidenceDir, `${name}.png`);
        writeFileSync(file, png);
        return { file, img, whiteFrac: whiteFrac(img) };
      }
      await page.evaluate(() => new Promise((r) => setTimeout(r, 5000)));
      await waitForFrames(page, 10, 60000).catch(() => {});
    }
    throw new Error(`${name}: canvas stayed >${maxWhite} white after 4 attempts`);
  };

  const meanAbsDelta = (a, b) => {
    if (a.w !== b.w || a.h !== b.h)
      throw new Error(`PNG size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}`);
    let sum = 0;
    for (let i = 0; i < a.px.length; i += 4) {
      sum += Math.abs(a.px[i] - b.px[i]) + Math.abs(a.px[i + 1] - b.px[i + 1])
        + Math.abs(a.px[i + 2] - b.px[i + 2]);
    }
    return sum / (a.px.length / 4) / 3;
  };

  const doorway = async (page) => {
    // #viewDoor moves az/polar/dist and scheduleClusterRecut
    // re-cuts after a 250ms debounce. Wait for the re-cut to
    // publish a different __sponzaClusterCut.drawnTriangles than
    // the hall cut (crack-check pattern), then wait for frames
    // so the capture is the presented doorway frame.
    const hallDrawn = await page.evaluate(async () => {
      const deadline = Date.now() + 600000;
      while (window.__sponzaClusterCut == null && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 5000));
      return window.__sponzaClusterCut?.drawnTriangles ?? null;
    });
    await page.click('#viewDoor');
    const deadline = Date.now() + 300000;
    let doorDrawn = hallDrawn;
    while (Date.now() < deadline) {
      doorDrawn = await page.evaluate(
        () => window.__sponzaClusterCut?.drawnTriangles ?? null);
      if (doorDrawn !== null && doorDrawn !== hallDrawn) break;
      await page.evaluate(() => new Promise((r) => setTimeout(r, 5000)));
    }
    if (doorDrawn === hallDrawn)
      throw new Error(`doorway re-cut did not change drawnTriangles (still ${hallDrawn})`);
    await waitForFrames(page, 30, 120000).catch(() => {});
    await page.evaluate(() => new Promise((r) => setTimeout(r, 2000)));
    await waitForFrames(page, 5, 30000).catch(() => {});
    return { hallDrawn, doorDrawn };
  };

  // GPU tier (default toggle on, WebGPU).
  const gpu = await openDemo('api=webgpu');
  if (gpu.report?.lane !== 'webgpu') fail(`GPU leg lane=${gpu.report?.lane}`);
  if (gpu.report?.relightTier !== 'gpu')
    fail(`GPU leg relightTier=${gpu.report?.relightTier}`);
  if (!gpu.report?.ok) fail(`GPU leg report ok=${gpu.report?.ok}`);
  if (gpu.errors.length) fail(`GPU leg page errors: ${gpu.errors.join('; ')}`);
  const gpuHall = await capture(gpu.page, 'hall-gpu');
  const gpuRecut = await doorway(gpu.page);
  const gpuDoor = await capture(gpu.page, 'doorway-gpu', 0.99);
  await gpu.page.close();

  // CPU tier (?relight=cpu unchecks the toggle; same framings).
  const cpu = await openDemo('api=webgpu&relight=cpu');
  if (cpu.report?.relightTier !== 'cpu')
    fail(`CPU leg relightTier=${cpu.report?.relightTier}`);
  if (!cpu.report?.ok) fail(`CPU leg report ok=${cpu.report?.ok}`);
  if (cpu.errors.length) fail(`CPU leg page errors: ${cpu.errors.join('; ')}`);
  const cpuHall = await capture(cpu.page, 'hall-cpu');
  const cpuRecut = await doorway(cpu.page);
  const cpuDoor = await capture(cpu.page, 'doorway-cpu', 0.99);
  await cpu.page.close();

  // WebGL2 labelled fallback: no compute, CPU relight tier.
  const gl = await openDemo('api=webgl2');
  if (gl.report?.relightTier !== 'cpu')
    fail(`WebGL2 leg relightTier=${gl.report?.relightTier} (expected cpu fallback)`);
  if (gl.report?.lane !== 'webgl2') fail(`WebGL2 leg lane=${gl.report?.lane}`);
  if (gl.errors.length) fail(`WebGL2 leg page errors: ${gl.errors.join('; ')}`);
  await gl.page.close();

  const PARITY_BOUND = 12;
  record.views.hall = {
    gpuFile: gpuHall.file, cpuFile: cpuHall.file,
    gpuWhiteFrac: gpuHall.whiteFrac, cpuWhiteFrac: cpuHall.whiteFrac,
    meanAbsDelta: meanAbsDelta(gpuHall.img, cpuHall.img),
  };
  record.views.doorway = {
    gpuFile: gpuDoor.file, cpuFile: cpuDoor.file,
    gpuWhiteFrac: gpuDoor.whiteFrac, cpuWhiteFrac: cpuDoor.whiteFrac,
    meanAbsDelta: meanAbsDelta(gpuDoor.img, cpuDoor.img),
    gpuRecut, cpuRecut,
  };
  if (record.views.hall.meanAbsDelta >= PARITY_BOUND)
    fail(`hall GPU/CPU mean abs delta=${record.views.hall.meanAbsDelta} — bound ${PARITY_BOUND}`);
  if (record.views.doorway.meanAbsDelta >= PARITY_BOUND)
    fail(`doorway GPU/CPU mean abs delta=${record.views.doorway.meanAbsDelta} — bound ${PARITY_BOUND}`);

  record.gpu = {
    adapter: gpu.adapter, report: gpu.report,
  };
  record.cpu = { adapter: cpu.adapter, report: cpu.report };
  record.webgl2 = { adapter: gl.adapter, report: gl.report };
  if (native && gpu.adapter?.isFallbackAdapter)
    fail(`native lane fell back to software adapter (${JSON.stringify(gpu.adapter)})`);
  record.ok = record.failures.length === 0;
} finally {
  await browser.close().catch(() => {});
  await server.close?.();
}
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
