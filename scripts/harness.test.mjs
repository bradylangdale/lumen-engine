import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchOptions, resolveExecutable, summarizeAdapter, classifyAdapterNull, isSoftwareAdapter,
  PROFILES } from './harness.mjs';

test('launchOptions: webgl2 keeps SwiftShader, no ignoreDefaultArgs', () => {
  const o = launchOptions('webgl2');
  assert.equal(o.headless, true);
  assert.ok(o.args.includes('--use-angle=swiftshader'));
  assert.ok(o.args.includes('--enable-unsafe-swiftshader'));
  assert.deepEqual(o.ignoreDefaultArgs, []);
});

test('launchOptions: webgpu-vulkan drops puppeteer swiftshader-webgl default', () => {
  const o = launchOptions('webgpu-vulkan');
  assert.ok(o.args.includes('--use-angle=vulkan'));
  assert.ok(o.args.includes('--use-vulkan=swiftshader'));
  assert.deepEqual(o.ignoreDefaultArgs, ['--use-angle=swiftshader-webgl']);
});

test('launchOptions: webgpu preset uses swiftshader adapter, no vulkan angle', () => {
  const o = launchOptions('webgpu');
  assert.ok(o.args.includes('--use-webgpu-adapter=swiftshader'));
  assert.ok(!o.args.includes('--use-angle=vulkan'));
});

test('launchOptions: unknown profile throws', () => {
  assert.throws(() => launchOptions('bogus'), /unknown launch profile/);
});

test('resolveExecutable: explicit path and CHROME_PATH win, bare name falls back to /usr/bin', async () => {
  assert.equal(resolveExecutable('/opt/chrome'), '/opt/chrome');
  const prev = process.env.CHROME_PATH;
  process.env.CHROME_PATH = '/usr/bin/chromium';
  try { assert.equal(resolveExecutable(), '/usr/bin/chromium'); }
  finally { if (prev === undefined) delete process.env.CHROME_PATH; else process.env.CHROME_PATH = prev; }
  // No CHROME_PATH: first existing /usr/bin candidate wins (CI Linux
  // runner has google-chrome-stable installed by the .deb step), else
  // the bare name is kept (Windows host).
  const { existsSync } = await import('node:fs');
  const had = process.env.CHROME_PATH;
  delete process.env.CHROME_PATH;
  try {
    const expected = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']
      .find((c) => existsSync(c)) ?? 'google-chrome-stable';
    assert.equal(resolveExecutable(), expected);
  }
  finally { if (had !== undefined) process.env.CHROME_PATH = had; }
});

test('summarizeAdapter: info + fallback + preference recorded', () => {
  const s = summarizeAdapter(
    { info: { vendor: 'Google LLC', device: 'SwiftShader Device', architecture: 'swiftshader' }, isFallbackAdapter: true },
    'high-performance');
  assert.deepEqual(s, { present: true, powerPreference: 'high-performance',
    vendor: 'Google LLC', device: 'SwiftShader Device', architecture: 'swiftshader', isFallbackAdapter: true });
  assert.equal(isSoftwareAdapter(s), true);
});

test('summarizeAdapter: missing info degrades to nulls, never throws', () => {
  const s = summarizeAdapter({}, undefined);
  assert.deepEqual(s, { present: true, powerPreference: null, vendor: null, device: null,
    architecture: null, isFallbackAdapter: null });
  assert.equal(isSoftwareAdapter(s), false);
  assert.equal(summarizeAdapter(null).present, false);
});

test('classifyAdapterNull: explicit reason, not "no WebGPU"', () => {
  const r = classifyAdapterNull(3);
  assert.match(r, /after 3 attempt/);
  assert.match(r, /Vulkan loader/);
  assert.ok(!r.includes('"no WebGPU"') || r.includes('not "no WebGPU"'));
});

test('PROFILES: every profile has non-empty args and ignoreDefaultArgs', () => {
  for (const [name, p] of Object.entries(PROFILES)) {
    assert.ok(p.args.length > 0, name);
    assert.ok(Array.isArray(p.ignoreDefaultArgs), name);
  }
});
