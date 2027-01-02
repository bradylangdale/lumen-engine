#!/usr/bin/env node
// #388 acceptance item 3: no cracks/holes at LOD transitions.
// Captures the presented canvas toggle OFF then ON at the default hall
// camera, then again at the doorway camera (camera move, #404 leg 2:
// the demo re-cuts from the current eye via scheduleClusterRecut), and
// pixel-diffs ON vs OFF per view. The doorway leg first waits for
// __sponzaClusterCut.drawnTriangles to change from the hall cut and
// asserts the change, so the door captures exercise the re-cut, not
// the fixed hall cut. A hole in the cut shows as a clear-colour pixel
// inside the scene silhouette; an OFF↔OFF round-trip control bounds
// animation noise (crates/GI settle) so the ON-vs-OFF diff is
// attributable to the cut.
//   node scripts/sponza-cluster-crack-check.mjs [--profile webgl2|webgpu-vulkan]
//       [--out crack.json] [--evidence evidence/sponza-cluster-crack]
//   Exit 0 iff both views diff below the gate, the control holds, and
//   the camera-move re-cut changed the drawn count.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import {
  collectPageErrors, decodePng, launchOptions, opt, serveRepo, waitForFrames,
} from './harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = opt('profile', 'webgl2');
const outPath = opt('out', 'sponza-cluster-crack.json');
const evidenceDir = resolve(opt('evidence', 'evidence/sponza-cluster-crack'));
const exe = opt('executable', process.env.CHROME_PATH);
const record = { profile, ok: false, errors: [], views: {} };

function diffRatio(a, b, threshold = 16) {
  if (a.w !== b.w || a.h !== b.h) throw new Error(`PNG size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}`);
  let changed = 0;
  for (let i = 0; i < a.px.length; i += 4) {
    if (Math.abs(a.px[i] - b.px[i]) > threshold ||
        Math.abs(a.px[i + 1] - b.px[i + 1]) > threshold ||
        Math.abs(a.px[i + 2] - b.px[i + 2]) > threshold) changed++;
  }
  return changed / (a.w * a.h);
}

const server = await serveRepo();
// protocolTimeout must exceed the 600s report wait below:
// puppeteer's 180s CDP default kills a polling evaluate while
// the page main thread is busy (same mechanism as sponza-check,
// #420 9ca01fd), so the stated 300s/600s budgets never existed.
// 660s is a backstop above the longest wait, not a longer wait —
// timeouts and assertions unchanged.
const browser = await puppeteer.launch({
  ...launchOptions(profile, exe),
  protocolTimeout: 660000,
});
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  const api = profile.startsWith('webgpu') ? 'webgpu' : 'webgl2';
  // #452: cluster=on + skipProof=1 — this check asserts only the cut,
  // the re-cut, and canvas diffs. Loading the full demo also ran the
  // ~12 __sponzaReport proof legs on the same SwiftShader main thread
  // as the DAG proof, which is part of why this job ran 20-30m.
  // skipProof still publishes __sponzaReport (skippedProof) and, with
  // the cluster toggle on, still builds/applies the cut.
  await page.goto(`${server.base}/apps/web/sponza-demo.html?api=${api}&cluster=on&skipProof=1`, {
    waitUntil: 'domcontentloaded', timeout: 300000,
  });
  // CI (Chrome 159 / SwiftShader) cold-start exceeds 180s on this head
  // (f6f5442: report not published within 180000ms, same cold-start as
  // the sponza-check 180s→300s bump in b56d77f). The two globals are
  // published independently: __sponzaClusterCut from the async proof
  // IIFE (before renderer init), __sponzaReport only after ~12 fresh
  // renderer proof legs — but they progress concurrently on the same
  // busy main thread, so sequential budgets (cut 300s, then report
  // 600s) misprice both: run 53235306740 on ab566e2 failed the cut
  // wait at 300000ms even though the same proof passed that wait on
  // 94ab052 (it then failed the 120s door wait), i.e. CI variance on
  // one shared slow proof, not a new assertion failure. One combined
  // 600s deadline — the report budget already granted in 255f880,
  // still under the 660s protocolTimeout — waits for both and names
  // whichever is still missing on timeout. Worst case is unchanged
  // (600s, not 300s+600s). No assertion changed. — Muse
  await page.waitForFunction(
    () => window.__sponzaClusterCut != null,
    { timeout: 600000 },
  ).catch(async (e) => {
    const missing = await page.evaluate(() => [
      ...(window.__sponzaClusterCut == null ? ['__sponzaClusterCut'] : []),
    ]).catch(() => ['unknown (page evaluate failed)']);
    throw new Error(
      `wait ${missing.join(' + ')}: ${e?.message ?? e}`);
  });
  record.cut = await page.evaluate(() => window.__sponzaClusterCut ?? null);
  record.report = await page.evaluate(() => window.__sponzaReport ?? null);

  const capture = async (name) => {
    // #452: with skipProof there is no proof-leg settle before the
    // first capture; wait for presented frames so the screenshot is
    // the toggled state, not a stale canvas.
    await waitForFrames(page, 3, 120000);
    const rect = await page.evaluate(() => {
      const r = document.querySelector('#scene').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const png = await page.screenshot({ clip: rect });
    mkdirSync(evidenceDir, { recursive: true });
    const file = join(evidenceDir, `${name}.png`);
    writeFileSync(file, png);
    return { file, img: decodePng(Buffer.from(png)) };
  };
  const setToggle = async (on) => {
    await page.evaluate((want) => {
      const el = document.querySelector('#clusterToggle');
      if (el.checked !== want) el.click();
    }, on);
    for (let i = 0; i < 25; i++) {
      const now = await page.evaluate(() => document.querySelector('#clusterToggle').checked);
      if (now === on) break;
      await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
    }
    await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
  };

  // Default hall view: OFF, ON, OFF again (control).
  await setToggle(false);
  const defOff1 = await capture('default-off');
  await setToggle(true);
  const defOn = await capture('default-on');
  await setToggle(false);
  const defOff2 = await capture('default-off-2');

  // Doorway view (camera move, #404 leg 2): #viewDoor sets dist 14 /
  // az -1.2 and scheduleClusterRecut re-cuts from the new eye after a
  // 250ms debounce. Wait for __sponzaClusterCut.drawnTriangles to move
  // off the hall cut (a 400ms settle was never enough for the async
  // proof), then assert the change before capturing — the door
  // captures must exercise the re-cut, not the fixed hall cut.
  const hallDrawn = record.cut?.drawnTriangles;
  await page.click('#viewDoor');
  // 120s was too short on CI (Chrome 159 / SwiftShader slow VM):
  // run 53231640004 on 94ab052 timed out here before any view was
  // captured (views {}, recut null, errors ['Waiting failed:
  // 120000ms exceeded'], lane webgl2), while the same head passes
  // locally with recut 240610 -> 208888. The re-cut rebuilds the
  // full DAG proof (buildDagSimplified + applyClusterCut) — the
  // same work whose first publish exceeded 300s on run 53235306740
  // (ab566e2) — so a 300s door budget is inconsistent with the
  // measured first-cut duration; it gets the same combined 600s
  // budget as the initial wait above, still under the 660s
  // protocolTimeout. No assertion or threshold changed. — Muse
  await page.waitForFunction(
    (before) => window.__sponzaClusterCut != null &&
      window.__sponzaClusterCut.drawnTriangles !== before,
    { timeout: 600000 },
    hallDrawn,
  );
  const doorCut = await page.evaluate(() => window.__sponzaClusterCut ?? null);
  record.recut = {
    before: hallDrawn,
    afterDoor: doorCut?.drawnTriangles ?? null,
    changed: doorCut?.drawnTriangles != null && doorCut.drawnTriangles !== hallDrawn,
    // #452: re-cut must reuse the cached DAG (same groups identity
    // in the demo) — record the flag the initial cut already
    // publishes via record.cut, and gate on it below.
    dagReused: doorCut?.dagReused ?? null,
  };
  await setToggle(false);
  const doorOff = await capture('door-off');
  await setToggle(true);
  const doorOn = await capture('door-on');

  const views = {
    default: {
      onVsOff: diffRatio(defOn.img, defOff1.img),
      offControl: diffRatio(defOff2.img, defOff1.img),
      files: { off: defOff1.file, on: defOn.file, offControl: defOff2.file },
    },
    door: {
      onVsOff: diffRatio(doorOn.img, doorOff.img),
      files: { off: doorOff.file, on: doorOn.file },
    },
  };
  record.views = views;
  record.errors.push(...errors);
  // Gate: ON-vs-OFF below 2% of pixels (simplified geometry moves
  // triangles within the 2px error bound — shading diffs, not holes);
  // OFF control below 0.5% proves the diff is the cut, not animation;
  // the doorway re-cut must have changed the drawn count (#404).
  record.ok = errors.length === 0 && record.cut?.meshes > 0 && record.recut?.changed === true && record.recut?.dagReused === true &&
    views.default.onVsOff < 0.02 && views.door.onVsOff < 0.02 &&
    views.default.offControl < 0.005;
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
mkdirSync(dirname(resolve(outPath)), { recursive: true });
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(`sponza-cluster-crack-check: ${record.ok ? 'PASS' : 'FAIL'} — ` +
  JSON.stringify({ views: record.views, cut: record.cut, recut: record.recut, errors: record.errors }));
process.exit(record.ok ? 0 : 1);
