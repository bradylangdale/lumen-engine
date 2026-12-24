# M0 Prior Art — capability probe + Pyodide worker patterns

Research note for issue #24. Research only: no engine code, no change to
the M0 spikes already merged (#2 capability probe, #3 triangle,
#4 Pyodide hello, #5 frame-time harness). Each pattern below is mapped
to the spike whose acceptance it serves, with tier/platform proof
implications and bundle/load-time notes for ADR-004.

## Sources

- [MDN — WebGPU API](https://developer.mozilla.org/en-US/docs/Web/API/WebGPU_API)
  (adapter/device access, compatibility mode, render vs compute pipelines).
- [WebGPUFundamentals — Optional Features and Limits](https://webgpufundamentals.org/webgpu/lessons/webgpu-limits-and-features.html)
  (`adapter.limits` / `adapter.features`, `requiredLimits` /
  `requiredFeatures`, "don't request everything").
- [Pyodide — Using Pyodide in a web worker](https://pyodide.org/en/stable/usage/webworker.html)
  (module-type worker, `loadPyodide`, `runPythonAsync`, id-tagged
  request/response API).
- [Pyodide — Working with Bundlers](https://pyodide.org/en/stable/usage/working-with-bundlers.html)
  (CDN `indexURL` vs bundling Pyodide files with Webpack/Vite).

## WebGPU / WebGL2 capability probe → #2 (and #3)

Pattern: guard `navigator.gpu`, `requestAdapter()` with optional
`powerPreference` (`high-performance` / `low-power`) and
`featureLevel: "compatibility"`, then `requestDevice()` with an explicit
descriptor. MDN documents the default adapter as "good enough for most
purposes"; compatibility mode restricts to an older-API subset
(OpenGL ES 3.1 / Direct3D 11) and is detected via the
`core-features-and-limits` feature.

Mapping to #2 acceptance:

- **Backend report**: try default, then `high-performance`, then
  forced-fallback / compatibility adapters in order; report which one
  answered, not just "WebGPU: yes". Already done in `spikes/m0/index.html`
  (PR #26).
- **Limits/features**: read `adapter.limits` and `adapter.features`
  directly; do not request everything. WebGPUFundamentals' recommended
  shape is check-then-request: gate on `adapter.features.has(...)` /
  `adapter.limits.maxUniformBufferBindingSize`, then pass only the
  needed entries as `requiredFeatures` / `requiredLimits` to
  `requestDevice()`. Requesting all adapter limits silently hides
  over-limit assumptions (e.g. an `rgba32float` texture filtered with
  `linear` needs `float32-filterable`; without it the device request
  rejects or filtering falls back to `nearest`).
- **Compute**: a compute pipeline is a single compute stage over
  workgroups returning buffers; report presence of a compute pipeline,
  not just render support. Already probed in #26.
- **HDR / MSAA**: check `rgba16float` / `rgba32float` texture creation
  and 4x MSAA render pipeline creation as capability flags — both
  already in #26. These are nice-to-haves, kept separate from the p0
  probe: failure degrades to `rgba8unorm` / no-MSAA, it does not fail
  the spike.
- **WebGL2 fallback**: when `navigator.gpu` is absent, probe
  `getContext("webgl2")` extension list. No `getExtensions()` enum
  exists — enumerate extensions by name. Already done in #26.

Tier/platform proof: platform:web, desktop Chrome + one Android
device (same proof as #2). Compatibility-mode probing is the only
addition that would change proof: it must run on the Android device
too, because compatibility adapters are exactly what older Android
WebViews expose.

## Pyodide worker → #4

Pattern (Pyodide web-worker doc): Pyodide requires a **module-type**
worker (`pyodide.asm.mjs` is an ES module; classic `importScripts()`
workers are not supported). The worker owns `loadPyodide()`, awaits
readiness before handling messages, and executes with
`runPythonAsync(python, { globals })`, building globals from a
`dict(Object.entries(context))`. The main thread wraps the worker in
an id-tagged request/response API (`workerApi.mjs`): each message
carries a unique `id`, a single listener resolves when a response
with the same `id` arrives, then removes itself.

Mapping to #4 acceptance:

- **Isolation**: Python runs off the main thread — long synchronous
  Python blocks UI responsiveness, and a worker cannot touch the DOM.
  Already done in `spikes/m0/pyodide.html` (PR #29): dedicated
  `Blob` worker → `import pyodide.mjs` → `loadPyodide()`, stdout
  captured via `StringIO`, `window.__lumenPyodide__` + `PYODIDE_JSON`
  in `#out`.
- **Context passing**: #4 passes no context today. Future spikes that
  need JS values in Python should adopt the id-tagged API above
  rather than a fire-and-forget `postMessage` — without ids, a slow
  first call and a fast second call can resolve out of order.
- **Packages**: `loadPackagesFromImports(python)` before running is
  the doc's pattern for pulling in pure-Python deps; #4 uses only
  stdlib (`print`, `1+1`), so no package load is exercised yet.

## CDN vs bundling → ADR-004 bundle/load-time implications

Pyodide's bundler doc gives two main approaches:

1. **CDN + `indexURL`** — simplest, recommended for most use cases;
   works with most bundlers without extra config. The worker doc's
   example loads from `https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs`.
   #4 already uses jsDelivr this way. Implication for ADR-004: first
   load is network-bound and version-pinned by URL; load time is
   measurable (already measured in #29) but offline use fails.
2. **Bundle Pyodide files locally** — Webpack plugin, or Vite with
   `vite-plugin-static-copy` and `optimizeDeps.exclude` for `pyodide`.
   Implication: self-hosted/offline, but adds a copy step and a
   version lock between the npm `pyodide` package and the static
   files; the bundle size is no longer "CDN only".

Decision recorded for ADR-004: keep CDN + pinned version for M0
spikes; revisit bundling only if an offline requirement appears.
Any change from CDN to bundled files must re-measure load time and
bundle size in the #4 harness before claiming the same proof.

## Nice-to-haves (captured separately, not folded into p0)

- HDR: `rgba16float` / `rgba32float` texture support (#2).
- MSAA: 4x MSAA render pipeline (#2, #3).
- Compute: compute-pipeline presence / workgroup limits (#2).
- `powerPreference`: `high-performance` vs `low-power` adapter choice
  (#2) — probe, don't assume; a `low-power` adapter may lack HDR
  formats the desktop adapter has.
- Compatibility mode (`featureLevel: "compatibility"`): older-API
  subset detection (#2).
- Pyodide: id-tagged request/response API, `loadPackagesFromImports`
  for non-stdlib Python, bundled-vs-CDN hosting (#4 / ADR-004).

## What would change tier/platform proof

Nothing in this note changes tier or platform proof: all patterns are
platform:web, and the only proof addition is compatibility-mode
probing on the Android device. If a future spike needs `float32-filterable`
or a 128K uniform-buffer limit as a hard requirement, that becomes a
device-gated feature (check-then-request), not a silent assumption —
the probe must report it before the renderer depends on it.
