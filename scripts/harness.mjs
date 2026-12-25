#!/usr/bin/env node
import { existsSync } from 'node:fs';

// Launch-profile harness (#93): one launch function for the WebGL2 and
// WebGPU lanes, flag sets as constants. All lanes drive the same
// puppeteer-core driver over the runner's preinstalled Chrome
// (CHROME_PATH override, same as scripts/desktop-nightly.mjs) — no
// second driver. Profiles are Chromium's own presets
// (third_party/blink/web_tests/FlagSpecificConfig: `webgpu-swiftshader`)
// plus the Linux Vulkan variant (agent-browser `--webgpu` preset).
//
// WebGL2 lane: SwiftShader ANGLE, keep `--disable-gpu` (software only).
// WebGPU lane: `--use-webgpu-adapter=swiftshader`, never benchmarked.
// WebGPU-Vulkan lane: `--use-angle=vulkan --use-vulkan=swiftshader`,
// needs a Vulkan loader/ICD on the runner (`libvulkan1
// mesa-vulkan-drivers`); puppeteer injects `--use-angle=swiftshader-webgl`
// by default, so `ignoreDefaultArgs` drops it for the Vulkan lane.
// Hardware lane is explicit and labelled, never the default.
export const WEBGL2_ARGS = [
  '--no-sandbox',
  '--disable-gpu',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--window-size=960,540',
];

export const WEBGPU_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-webgpu',
  '--use-webgpu-adapter=swiftshader',
  '--enable-dawn-features=allow_unsafe_apis',
  '--disable-dawn-features=use_dxc',
  '--enable-webgpu-developer-features',
  '--use-gpu-in-tests',
  '--enable-accelerated-2d-canvas',
  '--window-size=960,540',
];

export const WEBGPU_VULKAN_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--disable-vulkan-surface',
  '--window-size=960,540',
];

export const WEBGPU_NATIVE_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--use-vulkan=native',
  '--use-webgpu-adapter=default',
  '--disable-vulkan-surface',
  '--window-size=960,540',
];

export const PROFILES = {
  webgl2: { args: WEBGL2_ARGS, ignoreDefaultArgs: [] },
  webgpu: { args: WEBGPU_ARGS, ignoreDefaultArgs: [] },
  'webgpu-vulkan': {
    args: WEBGPU_VULKAN_ARGS,
    // Puppeteer's default `--use-angle=swiftshader-webgl` would override
    // `--use-angle=vulkan`; drop it so the Vulkan ANGLE backend wins.
    ignoreDefaultArgs: ['--use-angle=swiftshader-webgl'],
  },
  'webgpu-native': {
    args: WEBGPU_NATIVE_ARGS,
    ignoreDefaultArgs: ['--use-angle=swiftshader-webgl'],
  },
};

export function resolveExecutable(executablePath) {
  if (executablePath) return executablePath;
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  // Puppeteer checks executablePath with existsSync — a bare
  // `google-chrome-stable` resolves relative to cwd and is never found,
  // even when /usr/bin/google-chrome-stable is in PATH.
  for (const candidate of ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'google-chrome-stable';
}

export function launchOptions(profile, executablePath) {
  const p = PROFILES[profile];
  if (!p) throw new Error(`unknown launch profile: ${profile}`);
  return {
    executablePath: resolveExecutable(executablePath),
    headless: true,
    args: [...p.args],
    ignoreDefaultArgs: [...p.ignoreDefaultArgs],
  };
}

// Adapter truth: never assert "WebGPU present" from `'gpu' in navigator`.
// `adapter.info` is present in Chrome 114+; older builds expose only
// isFallbackAdapter. Record what was actually requested and returned.
export function summarizeAdapter(adapter, powerPreference) {
  const info = adapter?.info ?? {};
  return {
    present: Boolean(adapter),
    powerPreference: powerPreference ?? null,
    vendor: info.vendor ?? null,
    device: info.device ?? null,
    architecture: info.architecture ?? null,
    isFallbackAdapter: adapter?.isFallbackAdapter ?? null,
  };
}

// `requestAdapter()` null is conflated in spikes/m0: cold-start GPU
// process, missing Vulkan loader/ICD, and headless-shell flag gaps all
// read the same. Retry once (cold-start), then fail with an explicit
// reason, never a bare "no WebGPU".
export function classifyAdapterNull(attempts) {
  return (
    `requestAdapter() returned null after ${attempts} attempt(s) — ` +
    'cold-start GPU process, missing Vulkan loader/ICD, or missing ' +
    '--enable-unsafe-webgpu / --use-webgpu-adapter flags (not "no WebGPU")'
  );
}

export function isSoftwareAdapter(summary) {
  return summary.isFallbackAdapter === true;
}
