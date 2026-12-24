# Scope

## Problem

Game/3D tools force a fork: WebGL engines are fast but lighting looks
flat and scripting is bolted-on JS; desktop engines (Unity/Unreal) are
heavy, closed, and not browser-native. Lumen aims at a small engine
where **lighting is the headline** and **Python is a first-class
language**, with a single build that runs everywhere a browser does
plus native shells.

## Goals (v1.0)

- Render a small scene (rooms/props, PBR materials) with convincing
  indirect light on desktop *and* mid-range mobile at 60 fps.
- Rigid-body physics: gravity, collision, stacking, joints, raycasts.
- Runtime Python: load a `.py` file, call engine objects, hot-reload
  during development.
- Ship: web (PWA), desktop (Windows/macOS/Linux, Tauri), mobile
  (Android first, iOS second).

## Non-goals (explicitly out of v1)

- Full game editor (scene graph editing, asset import pipeline).
  v1 is a runtime + examples; editor is v2.
- Soft-body / cloth / fluid physics. Rigid bodies only.
- Multiplayer, networking, audio.
- Vulkan/Metal native (not) renderers — browser APIs only. Native
  shells exist for window/OS integration, not a second renderer.
- Real-time path tracing on WebGL2 / mobile low tier.

## Feature tiers

| Tier | API | GI | Target |
|---|---|---|---|
| 0 — Safe | WebGL2 | Baked lightmaps + light probes (static) | All phones, old browsers |
| 1 — GPU | WebGPU | Tier 0 + SSAO + dynamic probes + clustered lights | Modern mobile/desktop |
| 2 — Compute | WebGPU compute | Tier 1 + ray-traced reflections/GI (progressive accumulation) | Desktop discrete GPU |

Fallback must be *transparent*: same scene, same script, quality
degrades by capability probe, not by feature removal.

## Milestones

| Milestone | Exit criterion (demonstrable) |
|---|---|
| **M0 Spike** | Page reports WebGPU/WebGL2 + Pyodide load, draws a triangle, runs `print` from Python |
| **M1 Core** | PBR box scene, orbit camera, forward+ renderer, HDR/tonemap |
| **M2 Lighting** | Tier 0/1 GI: IBL, probes, SSAO, CSM shadows; light-bake tool |
| **M3 Physics** | Rapier world, rigid bodies, joints, collision events, debug draw |
| **M4 Python** | Pyodide bridge: spawn/move/rotate/animate objects, hot reload, typed API |
| **M5 Platforms** | Tauri desktop + Capacitor Android run the M1–M4 demo; PWA installable |
| **M6 v1.0** | Published demo scene, docs, perf budget met on test devices |

Stretch (post-v1): compute GI pass, editor MVP, iOS, audio.

## Perf budget (v1 target, test devices TBD)

- Mobile (mid-range Android, WebGL2): ≥ 30 fps at 720p, < 100 draw calls
- Desktop (WebGPU, integrated GPU): ≥ 60 fps at 1080p
- Python bridge: script load < 2 s warm; per-tick API < 1 ms overhead
- Cold start web: < 5 s to first frame on desktop broadband

## Risks

| Risk | Mitigation |
|---|---|
| WebGPU missing on mobile Safari / older phones | WebGL2 path is real, not a stub; feature-detect at boot |
| Pyodide bundle (~10–30 MB) kills load time | Lazy-load Python only when a script exists; pre-warm worker |
| GI cost explodes on mobile | Tiering + bake static scenes offline; probes update at low rate |
| Physics at 60 Hz vs render at variable fps | Fixed-step physics accumulator, interpolated render |
| Scope creep to "full engine" | Non-goals above; editor explicitly v2 |

## Open questions (owner: Brady)

1. Name: `lumen-engine` (working) — keep, or rename?
2. Python first: Pyodide (real CPython, heavy) vs MicroPython (light,
   subset)? Recommendation: Pyodide.
3. Desktop shell: Tauri (Rust, ~10 MB) vs Electron (Node, heavier,
   more tooling)? Recommendation: Tauri.
4. Physics: Rapier (Rust→WASM, best bindings) vs cannon-es (JS,
   simpler)? Recommendation: Rapier.
5. License: MIT (default) vs Apache-2.0?
