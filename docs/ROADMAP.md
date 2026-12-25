# Roadmap

> Companion to [SCOPE.md](SCOPE.md). GitHub Issues/Milestones are
> the live tracker; this doc is the narrative version. Milestone
> numbers on GitHub mirror the M0–M6 below.

## M0 — Spike (exit: capability page works everywhere) — met per-spike, closed 2026-12-24
- [x] WebGPU / WebGL2 detection + feature probe (compute, HDR, MSAA) — #2/PR #26
- [x] Triangle via raw WebGPU + raw WebGL2, same scene — #3/PR #28
- [x] Pyodide hello: `print`, spawn a Python-side object — #4/PR #29
- [x] Perf harness: fps, frame time, memory readout — #5/PR #31
- Caveat: proof is four separate pages in `spikes/m0/`, not one unified demo; see docs/PLANNING.md.

## M1 — Core renderer — scoped (#25 → docs/M1-CORE-SCOPE.md), build issues #39–#47, see docs/PLANNING.md
- [x] Scene graph, transforms, mesh loading (glTF boxes/primitives) — #39/PR #49, #40/PR #54 (2026-12-24)
- [x] Forward+ renderer, PBR materials, HDR env/IBL — #41/PR #50, #43/PR #53, #42/PR #63, #44/PR #60, #61 (2026-12-24)
- [x] Orbit + first-person camera, input (mouse/keyboard/touch) — #45/PR #58 (2026-12-24)
- [x] CI: typecheck, unit tests, Pages demo — #18, #30, #32
- [ ] Smoke demo proving the exit criterion — #46 (M1 gate; browser demo page merged #67, headless fps 60/drawCalls 2 indicative only; needs manual desktop Chrome + iPhone verification + perf note). Nightly Android emulator closed via #66 + #69 (#57; live runs green 51698264128 / 51700704055)

## M2 — Lighting & GI
- [ ] Cascaded shadow maps + PCF
- [ ] Light probes + offline bake (lightmaps)
- [ ] SSAO + clustered lights (WebGPU), dynamic probes
- [ ] Tier 2 compute reflections (WebGPU, desktop)

## M3 — Physics
- [ ] Rapier world, fixed-step accumulator, interpolation
- [ ] Bodies/colliders/joints, collision events
- [ ] Debug draw + physics-driven camera demo

## M4 — Python scripting
- [ ] `lumen` Python API (spawn, transform, physics, input, animate)
- [ ] Hot reload in dev, worker isolation, error overlay
- [ ] Example scripts: physics sandbox, light playground

## M5 — Platforms
- [ ] PWA (installable, offline)
- [ ] Tauri desktop (Windows first, then macOS/Linux)
- [ ] Capacitor Android, then iOS; touch + safe-area pass

## M6 — v1.0
- [ ] Published demo scene + docs site
- [ ] Perf budget verified on test devices
- [ ] v1.0.0 release notes, changelog

## Post-v1 stretch
- Editor MVP, compute GI accumulation, audio, iOS polish, multiplayer spike
