# Roadmap

> Companion to [SCOPE.md](SCOPE.md). GitHub Issues/Milestones are
> the live tracker; this doc is the narrative version. Milestone
> numbers on GitHub mirror the M0–M6 below.

## M0 — Spike (exit: capability page works everywhere)
- [ ] WebGPU / WebGL2 detection + feature probe (compute, HDR, MSAA)
- [ ] Triangle via raw WebGPU + raw WebGL2, same scene
- [ ] Pyodide hello: `print`, spawn a Python-side object
- [ ] Perf harness: fps, frame time, memory readout

## M1 — Core renderer
- [ ] Scene graph, transforms, mesh loading (glTF boxes/primitives)
- [ ] Forward+ renderer, PBR materials, HDR env/IBL
- [ ] Orbit + first-person camera, input (mouse/keyboard/touch)
- [ ] CI: typecheck, unit tests, Pages demo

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
