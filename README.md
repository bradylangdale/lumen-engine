# Lumen Engine

A cross-platform 3D engine: **WebGPU primary / WebGL2 fallback**, PBR
rendering with tiered global illumination, rigid-body physics, and a real
**Python interpreter for runtime scripting** — one codebase for
**web, desktop, and mobile**.

Status: **scoping (M0 spike next)** — no engine code yet. Docs site live at
<https://bradylangdale.github.io/lumen-engine/>. Decisions in
[`docs/DECISIONS.md`](docs/DECISIONS.md), plan in
[`docs/ROADMAP.md`](docs/ROADMAP.md), full scope in
[`docs/SCOPE.md`](docs/SCOPE.md), coding standards in
[`docs/CODING-STANDARDS.md`](docs/CODING-STANDARDS.md).

## Quick start (target, once M0 lands)

```sh
# Web (also desktop/mobile shells wrap this same build)
pnpm install
pnpm --filter @lumen/web dev
```

## Layout

| Path | What |
|---|---|
| `packages/engine` | Renderer, scene graph, math, materials, input |
| `packages/python-bridge` | Pyodide host + typed `lumen` Python API |
| `packages/physics` | Rapier (WASM) wrapper, bodies, joints, queries |
| `apps/web` | Browser demo / playground |
| `apps/desktop` | Tauri shell (same web build, native window) |
| `apps/mobile` | Capacitor shell (iOS/Android, same web build) |
| `examples/` | Scripted scenes, one per feature |
| `spikes/` | Throwaway proofs (M0 capability detection) |
| `docs/` | Scope, architecture, ADRs, roadmap, PM notes |

## Guiding rules

1. One render loop, three shells. Platform code never reaches the engine.
2. Python is a guest, not the hot loop: scripts run on events/ticks and
   call typed engine bindings; per-frame math stays in TS/WASM.
3. Every feature ships in three tiers: WebGL2-safe, WebGPU, WebGPU+
   compute. Mobile is the perf budget, desktop is the quality ceiling.
4. Scope is cut in milestones; a milestone is not done until it is
   demonstrable on a phone, a desktop browser, and a real device.
