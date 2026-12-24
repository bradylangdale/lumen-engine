# Decisions (ADRs)

Decisions are recorded as small ADRs so a future reader (or agent)
can see *why*, not just *what*. Status: **Proposed** = default
chosen, awaiting Brady's sign-off; **Accepted** = locked.

## ADR-001 — Renderer: WebGPU primary, WebGL2 fallback
- **Status:** Accepted
- WebGPU is the future (compute, bind groups, HDR); WebGL2 still
  covers most phones and Safari. One abstract device layer, two
  backends. Shader: WGSL primary, GLSL ES 3.0 twin.
- Alternative rejected: WebGL2-only (no compute → no Tier 2 GI).

## ADR-002 — Language: TypeScript core, WASM for heavy math
- **Status:** Accepted
- TS for engine + shells (one toolchain, web-native). Physics and
  any hot loops in WASM (Rapier). No C++/Rust engine core — shipping
  one build for three platforms wins over a second native renderer.

## ADR-003 — GI: tiered probes/bake, not real-time path tracing
- **Status:** Accepted
- Tier 0 baked lightmaps + probes; Tier 1 SSAO + dynamic probes;
  Tier 2 compute reflections/GI accumulation. Full path tracing is
  a v2 stretch. "Realistic" = PBR + IBL + indirect diffuse, not
  per-pixel rays everywhere.
- Alternative rejected: bake-only (flat on dynamic scenes) and
  full ray-trace (mobile never reaches it).

## ADR-004 — Python: Pyodide (real CPython in WASM)
- **Status:** Accepted
- Real CPython, numpy, real stdlib — scripts feel like Python, not
  a dialect. Cost: bundle + startup; mitigated by worker + lazy load.
- Fallback: MicroPython WASM behind the same bridge interface.
- Alternative rejected: Skulpt (JS-transpiled, slow, no numpy) and
  JS-only scripting (misses the point).

## ADR-005 — Physics: Rapier (Rust → WASM)
- **Status:** Accepted
- Deterministic, CCD, good TS bindings, runs identical on all
  platforms. Fixed-step accumulator in engine, interpolation on render.
- Alternative rejected: cannon-es (pure JS, weaker CCD) and custom
  engine (a whole second project).

## ADR-006 — Shells: PWA + Tauri + Capacitor
- **Status:** Accepted
- One web build wrapped three ways. Tauri over Electron for
  footprint; Capacitor for iOS/Android without a second native
  renderer.
- Alternative rejected: Electron-only (no mobile) and native C++
  (two renderers, two everything).

## ADR-007 — Project management: GitHub only (for now)
- **Status:** Accepted
- Issues + Projects (board) + Milestones + labels + PR templates
  + Actions CI. `docs/` holds the narrative (scope/ADRs/roadmap);
  GitHub holds the tasks. No external PM tool until the team > 1.
