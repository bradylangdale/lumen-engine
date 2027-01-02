#!/usr/bin/env node
// Clustered light assignment proof (#418): serves cluster-demo.html
// exactly as the docs build lays it out (plain static: demo page +
// engine.js sibling, no rewrites) and asserts the dispatch executor
// lights the 16x9 grid (parity with the CPU assignLights reference,
// total > 0), the skipped-dispatch negative control is all zero and
// black, and the toggle flips between the two frames.
//   node scripts/cluster-check.mjs [--out cluster-check.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'cluster-check.json');
const served = await serveRepo();
const base = served.base;

const record = { url: `${base}/apps/web/cluster-demo.html?sample=1`,
  ok: false, failures: [], legs: {} };
const fail = (msg) => record.failures.push(msg);

const browser = await puppeteer.launch(launchOptions('webgl2'));
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(
    () => window.__clusterReport !== undefined, { timeout: 30000, polling: 100 });

  const report = await page.evaluate(() => window.__clusterReport);
  record.legs.report = report;
  if (!report.ok) fail(`demo report not ok: ${JSON.stringify(report)}`);
  if (report.lightCount !== 64) fail(`lightCount=${report.lightCount} — want 64`);
  if (!report.parity) fail('parity=false — executor differs from assignLights reference');
  if (!(report.onTotal > 0)) fail(`onTotal=${report.onTotal} — dispatch assigned nothing`);
  if (report.offTotal !== 0) fail(`offTotal=${report.offTotal} — negative control not zero`);
  if (!(report.onMeanLuminance > report.offMeanLuminance + 1))
    fail(`mean luminance on=${report.onMeanLuminance} off=${report.offMeanLuminance} — no visible delta`);
  if (!Number.isFinite(report.onDropped) || report.onDropped < 0)
    fail(`onDropped=${report.onDropped}`);
  if (!['webgl2', 'no-webgl2'].includes(report.tier))
    fail(`tier=${report.tier} — want webgl2/no-webgl2 label`);
  if (report.cappedLightCount !== report.grid.maxLightsPerCluster)
    fail(`cappedLightCount=${report.cappedLightCount} — want grid cap ${report.grid.maxLightsPerCluster}`);
  const counts = Array.isArray(report.scaling) ? report.scaling.map((s) => s.count) : [];
  if (JSON.stringify(counts) !== JSON.stringify([16, 64, 256]))
    fail(`scaling counts=${JSON.stringify(counts)} — want [16,64,256]`);
  else {
    const totals = report.scaling.map((s) => s.total);
    if (!(totals[0] < totals[1] && totals[1] < totals[2]))
      fail(`scaling totals=${JSON.stringify(totals)} — not strictly increasing`);
    for (const s of report.scaling)
      if (!Number.isFinite(s.ms) || s.ms < 0) fail(`scaling ${s.count}: ms=${s.ms}`);
  }

  const toggled = await page.evaluate(() => window.__clusterToggle());
  record.legs.toggle = toggled;
  if (toggled.dispatchOn !== false) fail(`toggle did not skip dispatch: ${JSON.stringify(toggled)}`);
  if (toggled.total !== 0) fail(`toggle total=${toggled.total} — want 0`);
  if (!(toggled.meanLuminance < report.onMeanLuminance))
    fail(`toggle luminance=${toggled.meanLuminance} not below on=${report.onMeanLuminance}`);
  const status = await page.evaluate(() => document.getElementById('status').textContent);
  if (!status.includes('dispatch OFF')) fail(`status after toggle: ${status}`);
  if (pageErrors.length) fail(`page errors: ${pageErrors.join(' | ')}`);
} catch (e) {
  fail(String(e?.message ?? e));
} finally {
  await browser.close();
  await served.close();
}

record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`cluster-check: ${record.ok ? 'ok' : 'FAILED'} (${record.failures.join('; ')})`);
if (!record.ok) process.exit(1);
