#!/usr/bin/env node
// GPU GI relight proof (#413): Cornell demo on the WebGPU lane.
// Legs, all in actual sampled pixels at one fixed framing:
//  1. GPU tier: light pinned left, settle, sample; teleport right,
//     settle, sample — floor brightness side must flip (compute
//     dispatch relights, no refreshCapture, no CPU update).
//  2. CPU tier parity: same framing/light on ?relight=cpu — mean
//     absolute pixel delta vs the GPU frame bounded (parity target,
//     not a look change).
//  3. Negative control: ?gpuDispatch=off — teleport must NOT flip
//     (stale coefficients), proving leg 1 can fail.
//  4. Moving-emissive sequence: centre light on the GPU tier —
//     floor bias must sit strictly inside both endpoint biases
//     (relight tracks the moving emissive light, no refreshCapture).
// GI_NATIVE=1 switches to the hardware (ANGLE Vulkan) lane for
// the named-hardware dispatch-submit ≤1.5ms assertion.
// SwiftShader is correctness evidence only, never perf; CPU ms
// reported per tier from the demo readout.
//   node scripts/gi-gpu-relight-check.mjs [--out gi-gpu-relight.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'gi-gpu-relight-check.json');
const served = await serveRepo();
const base = served.base;
const record = { ok: false, failures: [], legs: {} };
const fail = (msg) => record.failures.push(msg);

// SwiftShader compute runs ~300ms/frame; sample() mapAsync waits
// behind the queued frames, so protocol calls need real headroom.
// Fresh browser per sampled state: the Dawn GPU process stops
// enumerating adapters after a couple of WebGPU pages.
const launchBrowser = () => {
  // GI_NATIVE=1: hardware lane (ANGLE Vulkan, default adapter) —
  // named-hardware dispatch-submit measurement; SwiftShader
  // (default) stays correctness-only, never perf.
  const launchOpts = launchOptions(
    process.env.GI_NATIVE === '1' ? 'webgpu-native' : 'webgpu');
  launchOpts.protocolTimeout = 300000;
  return puppeteer.launch(launchOpts);
};
try {
  const openDemo = async (query) => {
    const browser = await launchBrowser();
    const page = await browser.newPage();
    const errors = collectPageErrors(page);
    await page.goto(
      `${base}/apps/web/cornell-box-demo.html?sample=1&api=webgpu&animate=0&shadows=0&w=480&h=360&${query}`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Pause as soon as the hook exists: unpaused rAF floods the
    // async GPU queue (SwiftShader compute ~300ms/frame vs 60fps
    // submits) and sample() then waits behind minutes of backlog.
    await page.waitForFunction(
      () => typeof window.__candelaCornellSetPaused === 'function',
      { timeout: 180000, polling: 50 });
    await page.evaluate(() => window.__candelaCornellSetPaused(true));
    await page.waitForFunction(
      () => window.__candelaCornell?.ok === true,
      { timeout: 180000, polling: 100 });
    return { page, errors, browser };
  };
  // Pace frames so the async GPU queue cannot flood ahead of
  // sample(): on SwiftShader one compute dispatch is ~300ms while
  // rAF submits at 60fps, and mapAsync would wait behind a
  // growing backlog. Pause before sampling to drain the queue.
  const settle = (page, frames = 12) => page.evaluate(async (n) => {
    // One unpaused rAF tick per paced frame: the demo loop would
    // otherwise submit at vsync while we sleep.
    for (let i = 0; i < n; i++) {
      window.__candelaCornellSetPaused(false);
      await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(r));
      window.__candelaCornellSetPaused(true);
      await new Promise((r) => setTimeout(r, 400));
    }
  }, frames);
  const sample = async (page) => {
    const s = await page.evaluate(async () => {
      const { px, w, h } = await window.__candelaSample();
      return { px, w, h, state: window.__candelaCornell };
    });
    // Floor band brightness left vs right third.
    let left = 0, right = 0, nl = 0, nr = 0, mean = 0;
    for (let y = Math.floor(s.h * 0.55); y < s.h; y++)
      for (let x = 0; x < s.w; x++) {
        const i = (y * s.w + x) * 4;
        const lum = (s.px[i] + s.px[i + 1] + s.px[i + 2]) / 3;
        mean += lum;
        if (x < s.w / 3) { left += lum; nl++; }
        if (x > (2 * s.w) / 3) { right += lum; nr++; }
      }
    return { ...s, left: left / nl, right: right / nr,
      mean: mean / (s.w * (s.h - Math.floor(s.h * 0.55))) };
  };


  // Fresh page per sampled state: after the first sample() the
  // renderer presents to the swapchain, and getCurrentTexture()
  // poisons later mapAsync on Dawn/SwiftShader.
  const sampleState = async (query, light) => {
    // Adapter enumeration flakes under load; retry the whole
    // state on a fresh browser (never retry a sampled result).
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      console.log('sampleState', query, light, `attempt ${attempt}`);
      let browser;
      try {
        // Start centred, then teleport: creation solves CPU
        // coefficients under the initial light, so a fresh page
        // pinned at the target would make dispatch-off look
        // relit. Teleport is the honest negative control.
        const opened = await openDemo(`${query}&light=0,2.55,0.6`);
        browser = opened.browser;
        console.log('  ready');
        const adapter = await opened.page.evaluate(async () => {
          const a = await navigator.gpu?.requestAdapter();
          const info = a?.info ?? {};
          return { present: Boolean(a), vendor: info.vendor ?? null,
            device: info.device ?? null,
            architecture: info.architecture ?? null,
            isFallbackAdapter: a?.isFallbackAdapter ?? null };
        });
        await settle(opened.page, 4);
        const [lx, ly, lz] = light.split(',').map(Number);
        await opened.page.evaluate(
          (x, y, z) => window.__candelaCornellSetLight(x, y, z), lx, ly, lz);
        await settle(opened.page);
        console.log('  settled');
        const result = await sample(opened.page);
        console.log('  sampled', result.left, result.right);
        return { ...result, errors: opened.errors, adapter };
      } catch (e) {
        lastError = e;
        console.log('  attempt failed:', String(e).slice(0, 160));
      } finally {
        if (browser)
          await Promise.race([browser.close(),
            new Promise((r) => setTimeout(r, 10000))]).catch(() => {});
      }
    }
    throw lastError;
  };

  // Leg 1: GPU teleport flip (fresh page per light position).
  const gpuLeft = await sampleState('relight=gpu', '-1.4,2.55,0.6');
  const gpuRight = await sampleState('relight=gpu', '1.4,2.55,0.6');
  const gpu = { errors: [...gpuLeft.errors, ...gpuRight.errors] };
  record.legs.gpu = {
    tier: gpuRight.state.relightTier, lane: gpuRight.state.lane,
    cpuMs: gpuRight.state.giUpdateMs, frameMs: gpuRight.state.frameMs,
    gpuRelightMs: gpuRight.state.gpuRelightMs ?? null,
    adapter: gpuRight.adapter ?? null,
    probes: gpuRight.state.probeCount,
    leftLight: { left: gpuLeft.left, right: gpuLeft.right },
    rightLight: { left: gpuRight.left, right: gpuRight.right },
  };
  if (process.env.GI_NATIVE === '1') {
    if (gpuRight.adapter?.isFallbackAdapter)
      fail(`native lane fell back to software adapter (${JSON.stringify(gpuRight.adapter)})`);
    if (!(gpuRight.state.gpuRelightMs <= 1.5))
      fail(`native dispatch-submit ${gpuRight.state.gpuRelightMs}ms > 1.5ms budget`);
  }
  if (gpuRight.state.lane !== 'webgpu')
    fail(`lane=${gpuRight.state.lane} — GPU leg not on WebGPU`);
  if (gpuRight.state.relightTier !== 'gpu')
    fail(`relightTier=${gpuRight.state.relightTier} — dispatch tier not active`);
  if (!(gpuLeft.left > gpuLeft.right + 1))
    fail(`GPU light-left floor L=${gpuLeft.left} R=${gpuLeft.right} — no left bias`);
  if (!(gpuRight.right > gpuRight.left + 1))
    fail(`GPU light-right floor L=${gpuRight.left} R=${gpuRight.right} — teleport did not re-light`);
  if (gpu.errors.length) fail(`gpu page errors: ${gpu.errors.join('; ')}`);

  // Leg 2: CPU parity at the right-light framing.
  const cpuRight = await sampleState('relight=cpu', '1.4,2.55,0.6');
  const cpu = { errors: cpuRight.errors };
  let absSum = 0;
  for (let i = 0; i < gpuRight.px.length; i += 4)
    absSum += Math.abs(gpuRight.px[i] - cpuRight.px[i]) +
      Math.abs(gpuRight.px[i + 1] - cpuRight.px[i + 1]) +
      Math.abs(gpuRight.px[i + 2] - cpuRight.px[i + 2]);
  const meanAbsDelta = absSum / (gpuRight.px.length / 4) / 3;
  record.legs.cpuParity = {
    tier: cpuRight.state.relightTier, cpuMs: cpuRight.state.giUpdateMs,
    frameMs: cpuRight.state.frameMs, meanAbsDelta,
    gpuMean: gpuRight.mean, cpuMean: cpuRight.mean,
  };
  if (cpuRight.state.relightTier !== 'cpu')
    fail(`cpu leg tier=${cpuRight.state.relightTier}`);
  if (!(meanAbsDelta < 12))
    fail(`GPU/CPU mean abs delta=${meanAbsDelta} — parity bound 12/255 exceeded`);
  if (cpu.errors.length) fail(`cpu page errors: ${cpu.errors.join('; ')}`);

  // Leg 3: negative control — dispatch disabled, teleport stale.
  const offLeft = await sampleState('relight=gpu&gpuDispatch=off', '-1.4,2.55,0.6');
  const offRight = await sampleState('relight=gpu&gpuDispatch=off', '1.4,2.55,0.6');
  const off = { errors: [...offLeft.errors, ...offRight.errors] };
  record.legs.negativeControl = {
    leftLight: { left: offLeft.left, right: offLeft.right },
    rightLight: { left: offRight.left, right: offRight.right },
  };
  const flipOn = (gpuRight.right - gpuRight.left) -
    (gpuLeft.right - gpuLeft.left);
  const flipOff = (offRight.right - offRight.left) -
    (offLeft.right - offLeft.left);
  record.legs.negativeControl.flipOn = flipOn;
  record.legs.negativeControl.flipOff = flipOff;
  if (!(flipOff < flipOn - 1))
    fail(`negative control flipOff=${flipOff} flipOn=${flipOn} — dispatch-off still relights`);
  if (off.errors.length) fail(`off page errors: ${off.errors.join('; ')}`);

  // Leg 4: moving-emissive sequence — centre light on the GPU tier
  // (emissive light marker follows lightPosition; no refreshCapture
  // between states). The floor bias must track the moving light:
  // centre bias strictly inside both endpoint biases, endpoints
  // already asserted by leg 1.
  const gpuCentre = await sampleState('relight=gpu', '0,2.55,0.6');
  record.legs.movingEmissive = {
    leftBias: gpuLeft.left - gpuLeft.right,
    centreBias: Math.abs(gpuCentre.left - gpuCentre.right),
    rightBias: gpuRight.right - gpuRight.left,
    centre: { left: gpuCentre.left, right: gpuCentre.right },
    gpuRelightMs: gpuCentre.state.gpuRelightMs ?? null,
  };
  if (gpuCentre.state.relightTier !== 'gpu')
    fail(`centre leg tier=${gpuCentre.state.relightTier}`);
  if (!(record.legs.movingEmissive.centreBias <
      Math.min(record.legs.movingEmissive.leftBias,
               record.legs.movingEmissive.rightBias) - 1))
    fail(`moving-emissive centre bias=${record.legs.movingEmissive.centreBias} not inside endpoints — relight did not track the light`);
  if (gpuCentre.errors.length)
    fail(`centre page errors: ${gpuCentre.errors.join('; ')}`);
} finally {
  await served.close?.();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
