# M1 Core Scope — PBR box scene, orbit camera, forward+ renderer, HDR/tonemap

Research note for issue #25. Planning only: no engine code, no build
issues cut yet. M1 exit is defined in [SCOPE.md](SCOPE.md) / ROADMAP
(PBR box scene, orbit camera, forward+ renderer, HDR/tonemap); this
scopes it against existing software so the first M1 build issue is
cut from research instead of guessed. ADR-001 (WebGPU primary, WebGL2
fallback, WGSL primary / GLSL ES 3.0 twin) and ADR-002 (TypeScript
core, WASM for heavy math, no three.js runtime dependency) constrain
every call below: borrow concept/behaviour, build raw WebGPU/WebGL2.

## Sources (fetched live 2026-12-24)

- [iwantcoding — Environment Maps](https://www.iwantcoding.com/threejs/environment):
  HDR + PMREM + ACESFilmicToneMapping + SRGBColorSpace baseline;
  `PMREMGenerator.fromEquirectangular()` pre-blurs per mip; 1k/2k HDR
  usually enough, 4k+ bloats memory; cache PMREM textures, dispose
  the generator; no env map → metals go black.
- [iwantcoding — PBR Materials](https://www.iwantcoding.com/threejs/pbr):
  `MeshStandardMaterial` defaults (metalness/roughness cheat sheet),
  colour textures in sRGB, data maps (normal/roughness/metalness/AO)
  in linear, AO needs a second UV channel, clearcoat/transmission as
  `MeshPhysicalMaterial` extras, KTX2/BasisU for texture compression,
  glTF via `GLTFLoader`.
- [three.js — PMREMGenerator](https://threejs.org/docs/pages/PMREMGenerator.html):
  cube render target whose mip levels store GGX-filtered radiance
  from mirror (level 0) to roughness 1; `lodToRoughness` mapping;
  `fromScene(scene, sigma, near, far)` with optional Gaussian blur.
- [three.jsresources — Environment Maps](https://threejsresources.com/guides/environment-maps)
  and [Colour Management](https://threejsresources.com/guides/color-management):
  WebGL/WebGPU renderers convert equirectangular HDR to PMREM on
  their own; call `fromScene` manually only for scene-based envs
  (e.g. `RoomEnvironment`); linear working space, decode sRGB →
  light → tone-map → encode sRGB; Neutral (Khronos PBR) keeps hue
  true, AgX desaturates bright highlights, ACES is contrasty/filmic.
- Forward+/clustered: [Taos Engine — Rendering Architecture](https://taosengine.com/docs/taos_engine/chapters/03-rendering-architecture.html)
  (clustered = 3D froxel grid of screen cells × exponential depth
  slices; tiled = 2D tiles + per-tile depth slab); [Babylon.js —
  Clustered Lighting](https://doc.babylonjs.com/features/featuresDeepDive/lights/clusteredLighting)
  (WebGPU: atomic-OR bitmasks in storage buffers; WebGL2: blending
  into float render targets, ≤23 lights per batch, no storage
  buffers / atomic writes); [Forge — Lighting and Shadows](https://raw.githubusercontent.com/Forge-Game-Engine/Forge/dev/design/3d/09-lighting-and-shadows.md)
  (WebGL2 builds clusters on the CPU each frame and uploads as
  textures, like Bevy/PlayCanvas; WebGPU moves assignment into a
  compute pass without changing what shaders read).

## What M1 must prove (from SCOPE)

- **tier:1 (WebGPU)** and **tier:0 fallback (WebGL2)**, platform:web —
  desktop + mid-range mobile. Perf budget: desktop ≥60 fps @1080p
  (integrated GPU), mobile ≥30 fps @720p, <100 draw calls (SCOPE).
- Same scene, same script, quality degrades by capability probe, not
  by feature removal (SCOPE fallback rule; #2 probe already merged).
- One PBR box scene: primitive boxes + one glTF import, orbit
  camera, forward+ with clustered lights, HDR env/PMREM-style
  precompute, ACES tonemap + sRGB output, CI smoke demo.

## Borrow-vs-build per item

| Item | Borrow | Build (raw WebGPU/WebGL2, TS) |
|---|---|---|
| Scene graph + transforms | Parent/child node tree, local TRS → world matrix composition (standard; three.js `Object3D` shape is the reference) | Node hierarchy, matrix stack, frustum culling in `packages/engine` |
| Mesh / primitive loading | glTF 2.0 structure (meshes, material `metalness`/`roughness` factors, baseColourFactor) as the interchange; `GLTFLoader` traversal pattern | Minimal glTF reader for embedded/primitive assets + box/sphere primitive generators; no full loader on day one |
| PBR material model | `metalness`/`roughness` + base colour + normal + roughness/metalness/AO maps; cheat-sheet ranges (clean metal 1.0/0.05–0.2, plastic 0.0/0.3–0.7, rust 0.3–0.6/0.8–1.0) | Shader pair (WGSL + GLSL ES 3.0) implementing GGX normal-distribution BRDF + direct lighting; no clearcoat/transmission in M1 (M2+) |
| HDR env / PMREM-style precompute | PMREM idea: GGX-filtered radiance per mip, mirror at level 0 → roughness 1, `lodToRoughness` selection; equirectangular → cubemap → prefilter pipeline | Offline (build-time or first-load, cached) prefilter pass producing a cubemap mip chain; reuse one env texture per scene. Do not ship a runtime PMREM generator in M1 |
| Forward+ + clustered lights | Froxel grid: `CLUSTER_X × CLUSTER_Y` screen cells × exponential depth slices; sphere-vs-AABB light assignment; offset/count cluster index buffers | Compute assignment pass (WebGPU) / CPU assignment uploaded as texture (WebGL2); fragment loop over only its cluster's lights |
| Orbit camera | OrbitControls behaviour: spherical orbit, damping, target/near/far guard | Raw implementation over the existing camera; mouse drag, wheel zoom, touch pinch |
| Input | Pointer events unified for mouse/touch; keyboard for reset keys | `packages/engine` input abstraction, no DOM dependency beyond Pointer Events |
| Colour management | Decode sRGB → linear working space → light → tonemap → encode sRGB at output; ACES filmic as the default (Neutral/AgX are options, not M1) | Single output pipeline: HDR `rgba16float` target (WebGPU) / float render target (WebGL2 where supported) → ACES → sRGB swapchain |

## Tier 0 fallback story

- No compute, no storage buffers: cluster assignment on CPU per frame
  (Forge/Bevy pattern), uploaded as a texture; fragment shader reads
  the same offset/count layout as the WebGPU path.
- Lights per cluster capped (Babylon WebGL2: ≤23 per batch, batches
  expand the float target vertically); excess lights degrade to
  nearest-first, never silently dropped.
- No float render target → render in `rgba8unorm` with tonemap baked
  into the shader and a lower-quality (single-mip) env prefilter.
  HDR path is an enhancement, not a gate: the #2 probe's
  `rgba16float`/`rgba32float` flags decide at boot.
- MSAA via render-target samples where the backend allows; otherwise
  no-MSAA with a note in the demo HUD.

## Scoped build checklist (cut as build issues only after M0 exit)

1. Scene graph + transforms (nodes, world matrices, culling).
2. Primitive generators (box, plane) + minimal glTF import for the
   demo asset (one mesh, one PBR material).
3. PBR shader pair + colour management (sRGB in, ACES out).
4. HDR env precompute (offline equirectangular → prefiltered cubemap
   mip chain, cached, disposed on scene change).
5. Forward+ renderer skeleton (single pass, no culling yet).
6. Clustered light culling: compute pass (WebGPU) + CPU texture path
   (WebGL2), offset/count index buffers.
7. Orbit camera + unified pointer/keyboard input.
8. CI smoke demo: headless render of the box scene, draw-call and
   fps counters in the page (`window.__lumen*__` debug contract),
   `scripts/build-docs.py --check` still green.

Items 1–4 are the tier-1 box-scene minimum; 5–8 are the forward+
proof. Shadows (PCF/CSM), probes, SSAO, and bake tools stay in M2 —
do not pull them forward.

## Nice-to-haves (separate, not folded into M1)

- KTX2/BasisU texture compression for demo assets.
- `RoomEnvironment`-style procedural env (fromScene-style) for a
  second demo scene without an HDR file.
- AgX / Neutral tone-mapping options behind a debug flag.
- Clearcoat / transmission materials (MeshPhysicalMaterial extras).

## Open questions for Brady (not guessed)

1. HDRI source: polyhaven / hdri-skies free 1k–2k set, or a
   procedural studio env generated in code? Affects licence, file
   size, and whether precompute is build-time or first-load.
2. Perf budget device: which mid-range Android model is the M1
   reference for the ≥30 fps @720p gate? SCOPE leaves test devices
   TBD; the cluster budget and env resolution depend on it.
   **Answered by #51 (2026-12-24): no real Android for M1 — iPhone
   smoke is the human perf gate, Android emulator (#57 nightly) is
   availability-only, real devices backlogged. #46 acceptance updated
   accordingly; numbers are labelled iPhone, not a mid-range
   Android proof.**
3. Demo asset: one glTF primitive box scene only, or a second
   textured glTF model to prove the importer beyond primitives?
