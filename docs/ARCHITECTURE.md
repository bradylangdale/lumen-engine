# Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Shells (thin):  PWA / Tauri (desktop) / Capacitor (mobile) │
│  apps/web ───────── apps/desktop ───── apps/mobile          │
└───────────────────────────┬─────────────────────────────────┘
                            │ same HTML/JS/WASM build
┌───────────────────────────┴─────────────────────────────────┐
│  Engine (TypeScript, packages/engine)                       │
│   SceneGraph · Renderer (WebGPU/WebGL2) · Materials/PBR     │
│   Lighting (IBL, probes, SSAO, CSM) · Input · Loop         │
│   Physics (packages/physics → Rapier WASM, fixed-step)     │
│   PythonBridge (packages/python-bridge → Pyodide worker)   │
└─────────────────────────────────────────────────────────────┘
```

## Renderer

- **Abstract device layer**: `RenderDevice` interface with two impls —
  `WebGPUDevice` (preferred) and `WebGL2Device` (fallback). Shaders
  written once in WGSL, transpiled/dual-authored for GLSL ES 3.0.
- Forward+ renderer with clustered lights (Tier 1+), single-pass
  depth pre-pass on mobile.
- PBR: metallic-roughness, HDR env maps (PMREM-style precompute on
  GPU, baked LOD mip chain), ACES tonemap, sRGB output.
- Shadows: cascaded shadow maps, PCF soft, per-tier resolution.

## Lighting / GI (tiered — see SCOPE)

- Tier 0: baked lightmaps (offline bake via compute where available,
  else CPU bake at build time) + static light probes (SH/irradiance
  octogram per probe, GPU-computed from scene).
- Tier 1: dynamic probes updated at 4–10 Hz, SSAO, clustered
  directional + point lights, IBL diffuse irradiance.
- Tier 2: compute GI: ray-traced reflections + progressive GI
  accumulation into a buffer, blended with Tier 1 probes.

No full path tracing in v1 — probes + bake is what survives mobile.

## Physics

- Rapier (`@dimforge/rapier`, WASM) world, fixed-step (60 Hz default)
  accumulator; render interpolates between steps.
- Engine-facing: `Body`, `Collider`, `Joint`, `PhysicsWorld`,
  `CollisionEvent` (subscribe via Python or TS).
- Broadphase: Rapier BVH; narrowphase: sphere/box/capsule/cylinder
  colliders, CCD toggle for fast movers.

## Python bridge

- Pyodide in a dedicated Web Worker; engine exposes a `lumen` module:
  `scene.spawn("box", ...)`, `obj.position`, `physics.add_body(...)`,
  `input.on(...)`, `animate` callbacks registered as tick handlers.
- Scripts run on `load`, `tick`, `event` — never block the render
  thread; bridge uses postMessage + typed-array transfer for vectors.
- Dev: hot-reload `.py` files from `examples/`; production: scripts
  bundled with the scene.
- Fallback story if Pyodide is too heavy: MicroPython WASM build
  behind the same `PythonBridge` interface (ADR-004).

## Platforms

| Target | Shell | Notes |
|---|---|---|
| Web | PWA | Service worker, install prompt, offline cache of engine |
| Desktop | Tauri v2 | Native window, file dialogs, auto-update; same web build |
| Mobile | Capacitor 6 | iOS/Android WebView, touch/gyro, safe-area, haptics |

Desktop/mobile get *capability* differences, not different engines:
`Capabilities` probe (GPU tier, DPR cap, memory) drives quality.

## Monorepo

pnpm workspaces. `packages/*` are publishable libraries; `apps/*`
are thin entry points. CI: typecheck + unit tests + spike smoke test
on every PR; Pages deploy of `apps/web` on `main`.
