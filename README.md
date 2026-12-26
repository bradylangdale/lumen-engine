# Lumen Engine

A cross-platform 3D engine: **WebGPU primary / WebGL2 fallback**, PBR
rendering with tiered global illumination, rigid-body physics, and a real
**Python interpreter for runtime scripting** — one codebase for
**web, desktop, and mobile**.

Status: **M1 Core in progress** — M0 spikes (#2–#5) and the M1 build
issues (#39–#45) are closed; the engine packages (`packages/engine`,
`packages/physics`, `packages/python-bridge`) and the M1 smoke demo
(`apps/web/demo.html`, issue #46) exist, with CI, visual gate, and docs
site all green on `main`. The milestone gate is #46 (PBR box scene,
orbit camera, forward+, HDR/tonemap on desktop and mobile). Docs site
live at <https://bradylangdale.github.io/lumen-engine/>; demo pages are
embedded there under `demos/` (e.g. the smoke demo at
`demos/smoke/`). Decisions in
[`docs/DECISIONS.md`](docs/DECISIONS.md), plan in
[`docs/ROADMAP.md`](docs/ROADMAP.md), full scope in
[`docs/SCOPE.md`](docs/SCOPE.md), coding standards in
[`docs/CODING-STANDARDS.md`](docs/CODING-STANDARDS.md).

## Quick start

```sh
# Install workspace dependencies
pnpm install

# Docs site (Astro Starlight) — includes the demo/spike pages under demos/
pnpm docs:dev          # local dev server
pnpm docs              # production build

# Validate the docs build + demo/spike embedding without a server
python3 scripts/build-docs.py --check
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
