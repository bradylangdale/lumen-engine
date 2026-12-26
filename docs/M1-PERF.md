# M1 perf note — #46 M1-8 smoke demo

Budget (docs/SCOPE.md): desktop ≥60 fps @1080p, mobile ≥30 fps @720p,
<100 draw calls. The gate is manual and infrequent (PM, 2026-12-24):
Brady runs it himself at the end of the milestone; no nightly
real-device gate, no per-PR perf check. PM hands over a testable demo
page + `window.__lumen*__` counters; Brady reports fps/draw-calls on
iPhone (and desktop if useful); PM records the numbers here and
closes the milestone.

## Headless-verified (this branch, 2026-12-26)

- `apps/web/demo.html` in headless Chrome (SwiftShader, WebGL 2.0):
  30 frames via `scripts/demo-check.mjs` (2026-12-26, main `656fda7`,
  `--profile webgpu`): `__lumen = {fps: 55, drawCalls: 3, frame: 30,
  triangles: 16, ok: true, shadow: true, error: null, errors: []}`;
  pixelCheck 353,766 non-clear pixels / 288 distinct colours; WebGPU
  lane probe present (SwiftShader fallback, high-performance, readback
  [1,2,3,4], no errors). `DEMO_JSON`/`PERF_JSON` published at frame 30.
  A repeat run gave fps 60 with identical pixelCheck (353,766 / 288) —
  fps varies run-to-run under SwiftShader; the render itself is
  deterministic. The `--profile webgpu-vulkan` CI profile is
  Linux-only (Vulkan loader/ICD); on this Windows host it exits 23
  with no artifact, so the default `webgpu` profile is the local proof.
  SwiftShader fps is a software-render sanity number, not a device
  measurement — it proves the page runs, draws, and publishes the
  contract; it does not prove the ≥60 fps desktop budget.
- Headless engine tests (`packages/engine/src/smoke-demo.test.ts`):
  Tier 1 WebGPU single pass, HDR `rgba16float`, 2 draw calls;
  Tier 0 WebGL2 depth pre-pass + main, LDR ACES, 2 draw calls each;
  clustered lights over >1 cluster on both backends with identical
  assignment; cached #42 env feeds metal vs dielectric.
- Draw calls: **3** (box 12 + glTF quad 2 + ground 2 = 16 triangles,
main pass only; shadow pass excluded) — well under the <100
budget on both tiers, headless-verified 2026-12-26.

## Pending Brady manual run (M1 sign-off)

| Device | Resolution | fps | draw calls | Date / notes |
|---|---|---|---|---|
| Desktop Chrome | 1080p | — | 3 (expected) | pending |
| iPhone smoke | — | — | 3 (expected) | pending — labelled iPhone, not a mid-range Android proof |

Open `apps/web/demo.html`, wait for `PERF_JSON` in `#out`, then
record `fps`/`drawCalls` from `window.__lumen` (fps, drawCalls,
frame, triangles) in the table above. Android is deferred (#51,
Backlog); device VMs / GitHub Actions emulator evaluation is M2.
