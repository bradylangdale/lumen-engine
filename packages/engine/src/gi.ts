// biome-ignore-all lint/style/noNonNullAssertion: in-bounds typed-array reads in the GI hot loop (see note at giNow)
/**
 * Scene-capture GI (#234) + real-time dynamic-light GI (DDGI-style
 * cached-hit relighting): SH2 probe grid over box capture geometry.
 *
 * The M2 probe pipeline (#143/#146) bakes SH2 from a direction-only
 * radiance sampler (the IBL env), so it can never capture colour
 * bleeding from scene surfaces — a red wall is invisible to it.
 * This module closes that gap, in two modes sharing one capture:
 *
 *   capture (once): raycast every probe x Fibonacci sample against
 *     the box scene and cache the hit (point, normal, albedo,
 *     emissive, box index, distance, miss flag) in flat typed
 *     arrays. Geometry is assumed static between captures.
 *   relight (per frame): shade every cached hit under the current
 *     dynamic point lights — direct irradiance with a shadow ray
 *     per hit per light against the capture boxes, plus indirect
 *     irradiance sampled trilinearly from the previous frame's
 *     probe grid at the hit point (temporal feedback, so bounces
 *     accumulate over frames) — and project onto the same SH2
 *     basis as probes.ts (cosine-convolution factors per band).
 *     A hysteresis blend against history damps flicker; the fixed
 *     point is the full multi-bounce solve, and creation runs that
 *     solve synchronously so frame 1 is already correct.
 *   -> `GIProbeGrid` consumed by the submission layer's `gi`
 *      shading mode with trilinear interpolation per fragment.
 *      Coefficients update in place; `grid.version` increments on
 *      every relight so the renderer re-uploads the data texture
 *      (identity alone would serve a stale texture forever).
 *
 * `bakeGIProbeGrid` is the static-light special case, implemented
 * through the same capture+relight path.
 *
 * Limits, stated plainly: capture geometry is boxes and static
 * between captures — dynamic objects receive GI but do not
 * contribute until `refreshCapture(boxes)` re-raycasts (cost in
 * `stats.captureMs`); point lights only in the relight (the
 * submission direct term is still one point light); SH2 angular
 * blur; probe visibility is a reduced DDGI form (#252 L1): 6
 * soft axis-bin depth moments per probe (mean distance per bin,
 * variance per axis pair, distances clamped to a 2-spacing
 * visibility horizon, env miss = horizon) with a squared
 * Chebyshev weight per trilinear corner, renormalized, in
 * `sampleGIProbeGrid`, both shader mirrors, and folded into the
 * capture hit-corner weights so relight pays nothing per frame.
 * Relight runs on CPU (`update`, both lanes) or, on WebGPU, as a
 * compute dispatch over the packed capture (#413,
 * `gpuRelightState` -> submission `gi.gpuRelight`): same cached
 * hits, same shadow rays, same SH projection, written into the
 * probe texture the fragment shader samples. WebGL2 keeps the
 * CPU relight as its labelled tier fallback.
 *
 * Self-contained (no imports) so scripts/build-engine-web.mjs can
 * transpile it verbatim into apps/web/engine.js alongside
 * submission.ts and scene-helpers.ts.
 */

/** One capture box: axis-aligned, diffuse albedo, optional emissive. */
export interface GIBox {
  /** Minimum corner, world space. */
  min: readonly [number, number, number];
  /** Maximum corner, world space. */
  max: readonly [number, number, number];
  /** Diffuse albedo RGB 0..1. */
  albedo: readonly [number, number, number];
  /** Emissive radiance RGB added to outgoing; black when omitted. */
  emissive?: readonly [number, number, number];
}

/** Point light driving the direct term. */
export interface GILight {
  /** World-space light position. */
  position: readonly [number, number, number];
  /** Light colour RGB. */
  color: readonly [number, number, number];
  /** Intensity multiplier; attenuation matches the `lit` shader. */
  intensity: number;
}

/** Directional sun driving the direct term (#319 slice 2).
 *  `direction` is unit, pointing TOWARD the sun (from a surface
 *  toward the light source). Unlike a point light there is no
 *  distance attenuation: contribution is `ndl * colour * intensity`
 *  when a shadow ray toward the sun is unoccluded. */
export interface GISun {
  /** Unit direction toward the sun. */
  direction: readonly [number, number, number];
  /** Sun colour RGB. */
  color: readonly [number, number, number];
  /** Intensity multiplier. */
  intensity: number;
}

/** Sky radiance for probe rays that miss every box (#319 slice 1).
 *  Miss radiance interpolates horizon -> zenith by the ray's
 *  vertical component (clamp(dirY, 0, 1)): rays at/below the horizon
 *  see `horizon`, straight-up rays see `zenith`. Dynamic: the
 *  gradient is baked per Fibonacci sample, but a changed sky
 *  relights the existing grid via `setSky` + `update` — no new
 *  grid and no capture refresh needed. */
export interface GISkyRadiance {
  /** Radiance for rays at/below the horizon (and all downward rays). */
  horizon: readonly [number, number, number];
  /** Radiance for straight-up rays. */
  zenith: readonly [number, number, number];
}

/** Inputs for one probe-grid bake. */
export interface GIBakeInput {
  /** Capture geometry. */
  boxes: GIBox[];
  /** Direct light. */
  light: GILight;
  /** Directional sun in the direct term (#319 slice 2). */
  sun?: GISun;
  /** Grid origin: position of probe (0,0,0). */
  origin: readonly [number, number, number];
  /** Probe spacing per axis. */
  spacing: readonly [number, number, number];
  /** Probe counts per axis, each >= 2. */
  dims: readonly [number, number, number];
  /** Bounce iterations (1 = direct capture only). Default 3. */
  bounces?: number;
  /** Fibonacci radiance samples per probe. Default 256. */
  samples?: number;
  /** Radiance for rays that miss every box. Default black. */
  envRadiance?: readonly [number, number, number];
  /** Horizon->zenith sky gradient for miss rays (#319); overrides
   *  `envRadiance` when set. */
  skyRadiance?: GISkyRadiance;
}

/** Inputs for a dynamic (relightable) probe grid.
 *  Light optional: set lights later with `setLights`, then call
 *  `update` per frame.
 */
export interface GIProbeGridInput {
  /** Capture geometry (static between `refreshCapture` calls). */
  boxes: GIBox[];
  /** Initial dynamic point lights. Default none. */
  lights?: GILight[];
  /** Single-light shorthand for `lights: [light]`. */
  light?: GILight;
  /** Directional sun in the direct term (#319 slice 2). */
  sun?: GISun;
  /** Grid origin: position of probe (0,0,0). */
  origin: readonly [number, number, number];
  /** Probe spacing per axis. */
  spacing: readonly [number, number, number];
  /** Probe counts per axis, each >= 2 (budget: <= 1024 probes). */
  dims: readonly [number, number, number];
  /** Synchronous bounce iterations at creation/refresh so the
   *  first frame is the converged solve. Default 3. */
  bounces?: number;
  /** Fibonacci radiance samples per probe. Default 256. */
  samples?: number;
  /** Radiance for rays that miss every box. Default black. */
  envRadiance?: readonly [number, number, number];
  /** Horizon->zenith sky gradient for miss rays (#319); overrides
   *  `envRadiance` when set. */
  skyRadiance?: GISkyRadiance;
  /** Temporal history blend 0..0.98 per 60 Hz frame. Default
   *  0.85 (time constant ~6 frames: smooth orbit, no lag smear).
   *  0 = no history, every update is a fresh one-bounce-feedback
   *  solve. The steady state is identical either way. */
  hysteresis?: number;
  /** Amortization: relight only this many probes per `update`,
   *  round-robin. Default all probes every update. */
  probesPerFrame?: number;
}

/** Baked/dynamic probe grid: SH2 coefficients per probe, x-fastest. */
export interface GIProbeGrid {
  /** Position of probe (0,0,0). */
  origin: [number, number, number];
  /** Probe spacing per axis. */
  spacing: [number, number, number];
  /** Probe counts per axis. */
  dims: [number, number, number];
  /** dims.x*dims.y*dims.z probes x 27 floats (9 SH2 x RGB).
   *  Dynamic grids mutate this in place on every update. */
  coefficients: Float32Array;
  /** Probe visibility moments (#252 L1), probes x 9 floats:
   *  [0..5] mean capture distance per axis bin in
   *  [-x, +x, -y, +y, -z, +z] order, [6..8] variance per axis
   *  pair (x, y, z). Rides the GI data texture alpha channels
   *  (texel k alpha = visibility[k]); absent on hand-built grids
   *  = no visibility weighting (weight 1, back-compat). Static
   *  per capture; refreshed by `refreshCapture`. */
  visibility?: Float32Array;
  /** Bounce iterations in the synchronous solve. */
  bounces: number;
  /** Incremented whenever coefficients change in place. The
   *  submission layer re-uploads its data texture when this
   *  changes; absent/0 means a static baked grid. */
  version?: number;
}

/** Cost/memory accounting for a dynamic grid. */
export interface DynamicGIStats {
  /** Probes in the grid. */
  probeCount: number;
  /** Cached probe x sample hits. */
  hitCount: number;
  /** Cached hits that struck a box (rest are env misses). */
  solidHits: number;
  /** Bytes held by the capture cache + coefficients. */
  captureBytes: number;
  /** Last capture (raycast) cost, ms. */
  captureMs: number;
  /** Last `update` relight cost, ms (synchronous solve excluded
   *  after creation; creation cost is captureMs + solve). */
  updateMs: number;
  /** Probes relit by the last `update`. */
  probesUpdated: number;
  /** Shadow rays cast by the last `update` (ops-count budget). */
  shadowRays: number;
  /** Hits shaded by the last `update`. */
  hitsShaded: number;
  /** Current dynamic light count. */
  lightCount: number;
  /** Coefficient version (mirrors `grid.version`). */
  version: number;
}

/**
 * Packed capture for GPU-compute relight (#413): the cached hits,
 * SH projection weights, miss radiance, capture boxes and probe
 * fill mapping as flat vec4-major Float32Arrays the WebGPU lane
 * uploads once per `version` (capture / sky / emissive change).
 * Per frame only lights/sun/blend change (see GIRelightState), so
 * the GPU tier pays no CPU relight loop and no probe-texture
 * re-upload. Layout (all vec4s):
 *  hits: 7 vec4/hit — [pos, normalDir], [albedo/pi, boxIndex],
 *    [emissive, 0], [corner0..3], [corner4..7],
 *    [cornerW0..3], [cornerW4..7]; boxIndex < 0 = env miss.
 *  basisW: 3 vec4/sample — SH weights k0..2, k3..5, k6..8 (+pad).
 *  missRad: 1 vec4/sample. boxes: 2 vec4/box — [min,0], [max,0].
 *  probeInfo: 2 vec4/probe — [inside, fillCount, fill0, fill1],
 *    [fill2..5].
 */
export interface GIRelightCapture {
  /** Bumped when capture/sky/emissive changes; re-upload then. */
  version: number;
  probeCount: number;
  samples: number;
  boxCount: number;
  hits: Float32Array;
  basisW: Float32Array;
  missRad: Float32Array;
  boxes: Float32Array;
  probeInfo: Float32Array;
}

/** Per-frame GPU relight inputs (#413): packed capture + the
 *  dynamic terms. `lights` is 2 vec4/light — [position, 0],
 *  [colour x intensity, 0]; `sun` is [direction, hasSun],
 *  [colour x intensity, 0]. `blend` is the hysteresis keep factor
 *  for this frame (all probes dispatch every frame on GPU, so no
 *  amortization scaling). `enabled: false` is the negative-control
 *  switch: the renderer skips dispatch and the grid goes stale. */
export interface GIRelightState {
  capture: GIRelightCapture;
  lights: Float32Array;
  lightCount: number;
  sun: Float32Array;
  blend: number;
  enabled?: boolean;
}

/** A relightable probe grid: capture once, relight per frame. */
export interface DynamicGIProbeGrid {
  /** Live grid; pass to submission `gi` (with intensity added).
   *  Coefficients and `version` update in place. */
  grid: GIProbeGrid;
  /** Replace the dynamic point lights. Takes effect on the next
   *  `update` (call it once per frame after moving lights). */
  setLights(lights: GILight[]): void;
  /** Replace the horizon->zenith sky gradient for miss rays.
   *  Re-bakes the per-sample miss radiance in place (no capture
   *  refresh); takes effect on the next `update`, like `setLights`.
   *  Pass `undefined` to fall back to the `envRadiance` flat value. */
  setSky(sky: GISkyRadiance | undefined): void;
  /** Replace the directional sun. Takes effect on the next
   *  `update` (call it once per frame after moving the sun);
   *  pass `undefined` for no sun. */
  setSun(sun: GISun | undefined): void;
  /** Replace the emissive radiance of the capture box at
   *  `boxIndex` (index into the `boxes` array at capture /
   *  `refreshCapture`). Re-bakes the cached hit emissive in
   *  place — no re-raycast, no `refreshCapture` needed — and
   *  takes effect on the next `update`. Geometry and albedo
   *  stay as captured; only the emissive term is dynamic.
   *  Pass `undefined` for black (non-emissive). */
  setEmissive(
    boxIndex: number,
    emissive: readonly [number, number, number] | undefined,
  ): void;
  /** Relight cached hits under the current lights: direct
   *  (shadow-ray occluded) + previous-grid indirect, SH2-projected
   *  with hysteresis. `dtSeconds` scales hysteresis to the frame
   *  rate (default 1/60). Returns stats. */
  update(dtSeconds?: number): DynamicGIStats;
  /** GPU-compute relight inputs (#413) for the WebGPU lane: call
   *  instead of `update` per frame after setLights/setSun/
   *  setEmissive/setSky, pass the result as submission
   *  `gi.gpuRelight`. The renderer dispatches one compute thread
   *  per probe over the packed capture and writes the SH2 texture
   *  the fragment shader samples; CPU coefficients go stale while
   *  GPU relight runs (switching back to `update` re-converges via
   *  hysteresis). WebGL2 ignores it — CPU `update` is the labelled
   *  fallback there. */
  gpuRelightState(dtSeconds?: number): GIRelightState;
  /** Re-raycast the capture against new/moved boxes, then re-solve
   *  synchronously. This is how a moved object starts contributing
   *  to GI; cost is `stats.captureMs` + solve, so call it on
   *  placement changes, not per frame. Returns stats. */
  refreshCapture(boxes: GIBox[]): DynamicGIStats;
  /** Live cost/memory accounting (same object, mutated). */
  stats: DynamicGIStats;
}

// SH2 basis, same order/normalisation as probes.ts sh2Basis.
function giBasis(x: number, y: number, z: number, out: Float32Array): void {
  out[0] = 0.28209479;
  out[1] = 0.48860252 * y;
  out[2] = 0.48860252 * z;
  out[3] = 0.48860252 * x;
  out[4] = 1.158825 * (x * x - y * y);
  out[5] = 2.31765 * x * y;
  out[6] = 2.31765 * z * x;
  out[7] = 2.31765 * y * z;
  out[8] = 0.15769568 * (3 * z * z - 1);
}

// Cosine-convolution factor per SH band: irradiance coefficients =
// radiance coefficients x A_l (Ramamoorthi & Hanrahan).
const GI_CONVOLUTION = [
  Math.PI,
  (2 * Math.PI) / 3,
  (2 * Math.PI) / 3,
  (2 * Math.PI) / 3,
  Math.PI / 4,
  Math.PI / 4,
  Math.PI / 4,
  Math.PI / 4,
  Math.PI / 4,
];

// Hot-loop note: typed-array reads below use `!` (erased at
// transpile) rather than `?? 0` guards — in-bounds typed arrays
// never yield undefined, and a guard per access measurably slows
// the 61k-hit relight.

function giNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function giInsideBox(px: number, py: number, pz: number, box: GIBox): boolean {
  return (
    px > box.min[0] &&
    px < box.max[0] &&
    py > box.min[1] &&
    py < box.max[1] &&
    pz > box.min[2] &&
    pz < box.max[2]
  );
}

/**
 * Chebyshev visibility weight (#252 L1, DDGI reduced form):
 * 1 when the shading point is no farther than the probe's mean
 * capture distance toward it, else var / (var + diff^2), squared
 * to sharpen the coarse 6-bin moment (DDGI's octahedral depth
 * texture needs no sharpening; 6 bins do). Negative mean is the
 * absent-visibility sentinel packed in the texture alpha.
 */
function giVisibilityWeight(
  mean: number,
  variance: number,
  dist: number,
): number {
  if (mean < 0 || dist <= mean) return 1;
  const diff = dist - mean;
  const cheb = variance / (variance + diff * diff);
  return cheb * cheb;
}

/** Visibility weight of `probe` for a point at probe + (tx,ty,tz):
 *  dominant-axis bin mean + that axis pair's variance. Mirrored
 *  in the WGSL/GLSL `giIrradiance` shader functions. */
function giVisibilityFor(
  visibility: Float32Array,
  probe: number,
  tx: number,
  ty: number,
  tz: number,
  dist: number,
): number {
  const ax = Math.abs(tx);
  const ay = Math.abs(ty);
  const az = Math.abs(tz);
  let axis = 0;
  let sign = tx > 0 ? 1 : 0;
  if (ay >= ax && ay >= az) {
    axis = 1;
    sign = ty > 0 ? 1 : 0;
  } else if (az >= ax && az >= ay) {
    axis = 2;
    sign = tz > 0 ? 1 : 0;
  }
  const mean = visibility[probe * 9 + axis * 2 + sign] ?? -1;
  const variance = visibility[probe * 9 + 6 + axis] ?? 0;
  return giVisibilityWeight(mean, variance, dist);
}

/**
 * Create a dynamic GI probe grid: raycast-capture the box scene
 * once, solve synchronously under the initial lights, then relight
 * per frame as lights move. See module header for limits.
 */
export function createGIProbeGrid(input: GIProbeGridInput): DynamicGIProbeGrid {
  const [dx, dy, dz] = input.dims;
  if (dx < 2 || dy < 2 || dz < 2)
    throw new Error(`createGIProbeGrid: dims must be >= 2, got ${input.dims}`);
  if (input.boxes.length === 0)
    throw new Error("createGIProbeGrid: no capture boxes");
  const bounces = Math.max(1, Math.floor(input.bounces ?? 3));
  const samples = Math.max(16, Math.floor(input.samples ?? 256));
  const env = input.envRadiance ?? [0, 0, 0];
  const hysteresis = Math.min(0.98, Math.max(0, input.hysteresis ?? 0.85));
  const probeCount = dx * dy * dz;
  const probesPerFrame = Math.min(
    probeCount,
    Math.max(1, Math.floor(input.probesPerFrame ?? probeCount)),
  );
  const origin: [number, number, number] = [
    input.origin[0],
    input.origin[1],
    input.origin[2],
  ];
  const spacing: [number, number, number] = [
    input.spacing[0],
    input.spacing[1],
    input.spacing[2],
  ];

  // Fibonacci directions + weighted SH basis (basis x dOmega x
  // convolution), shared by every probe: projection is then a
  // plain multiply-accumulate per hit.
  const dirs = new Float32Array(samples * 3);
  const basisW = new Float32Array(samples * 9);
  {
    const golden = Math.PI * (3 - Math.sqrt(5));
    const tmp = new Float32Array(9);
    const dOmega = (4 * Math.PI) / samples;
    for (let i = 0; i < samples; i++) {
      const y = 1 - (i / (samples - 1)) * 2;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = golden * i;
      const x = r * Math.cos(theta);
      const z = r * Math.sin(theta);
      dirs[i * 3] = x;
      dirs[i * 3 + 1] = y;
      dirs[i * 3 + 2] = z;
      giBasis(x, y, z, tmp);
      for (let k = 0; k < 9; k++)
        basisW[i * 9 + k] = tmp[k]! * dOmega * GI_CONVOLUTION[k]!;
    }
  }
  // Per-sample miss radiance: horizon->zenith gradient by ray
  // vertical component when a sky gradient is set (#319), else the
  // flat envRadiance. Re-baked in place by `setSky`; relight reads
  // it by s.
  const missRad = new Float32Array(samples * 3);
  const missZero = new Uint8Array(samples);
  function recomputeMissRadiance(sky: GISkyRadiance | undefined): void {
    const horizon = sky?.horizon ?? env;
    const zenith = sky?.zenith ?? env;
    for (let i = 0; i < samples; i++) {
      const t = Math.min(Math.max(dirs[i * 3 + 1]!, 0), 1);
      for (let c = 0; c < 3; c++)
        missRad[i * 3 + c] = horizon[c]! + (zenith[c]! - horizon[c]!) * t;
      missZero[i] =
        missRad[i * 3]! === 0 &&
        missRad[i * 3 + 1]! === 0 &&
        missRad[i * 3 + 2]! === 0
          ? 1
          : 0;
    }
  }
  recomputeMissRadiance(input.skyRadiance);
  // SH basis for the 6 axis normals (box faces): indirect irradiance
  // per probe is precomputed for these once per update, so a hit's
  // indirect term is an 8-corner trilinear blend, not a 27-float
  // coefficient interpolation.
  const axisBasis = new Float32Array(6 * 9);
  {
    const tmp = new Float32Array(9);
    const axes: [number, number, number][] = [
      [-1, 0, 0],
      [1, 0, 0],
      [0, -1, 0],
      [0, 1, 0],
      [0, 0, -1],
      [0, 0, 1],
    ];
    axes.forEach((a, i) => {
      giBasis(a[0], a[1], a[2], tmp);
      axisBasis.set(tmp, i * 9);
    });
  }

  const grid: GIProbeGrid = {
    origin,
    spacing,
    dims: [dx, dy, dz],
    coefficients: new Float32Array(probeCount * 27),
    visibility: new Float32Array(probeCount * 9),
    bounces,
    version: 0,
  };
  const stats: DynamicGIStats = {
    probeCount,
    hitCount: probeCount * samples,
    solidHits: 0,
    captureBytes: 0,
    captureMs: 0,
    updateMs: 0,
    probesUpdated: 0,
    shadowRays: 0,
    hitsShaded: 0,
    lightCount: 0,
    version: 0,
  };

  // ---- capture cache (flat typed arrays, probe-major) ----
  const hitCount = probeCount * samples;
  const hitPos = new Float32Array(hitCount * 3);
  const hitNormal = new Float32Array(hitCount * 3);
  const hitAlbedoOverPi = new Float32Array(hitCount * 3);
  const hitEmissive = new Float32Array(hitCount * 3);
  const hitBox = new Int16Array(hitCount).fill(-1); // -1 = env miss
  const hitDist = new Float32Array(hitCount);
  const hitNormalDir = new Uint8Array(hitCount); // axis*2 + (sign>0)
  // Trilinear corners of the hit point in the probe grid, for the
  // indirect-feedback sample. Misses keep zero weights.
  const hitCorners = new Int32Array(hitCount * 8);
  const hitCornerW = new Float32Array(hitCount * 8);
  const inside = new Uint8Array(probeCount);
  // Neighbour-fill mapping for inside-geometry probes: up to 6
  // valid face neighbours, averaged after every relight.
  const fillNeighbours = new Int32Array(probeCount * 6).fill(-1);
  const fillCount = new Uint8Array(probeCount);
  // Per-probe irradiance for the 6 axis normals, refreshed from the
  // coefficient snapshot at the start of each relight (Jacobi
  // update: every probe reads the same previous grid).
  const probeIrr = new Float32Array(probeCount * 6 * 3);
  let boxFlat = new Float32Array(0); // per box: min xyz, max xyz
  let boxCount = 0;

  // Dynamic lights, flattened: position xyz, colour x intensity rgb.
  let lightFlat = new Float32Array(0);
  let lightCount = 0;
  // Directional sun: [dx, dy, dz, r, g, b] (direction normalised,
  // colour pre-scaled by intensity); hasSun=false when unset.
  const sunFlat = new Float32Array(6);
  let hasSun = false;
  let cursor = 0; // round-robin start for probesPerFrame < all
  // #413: bumped whenever packed GPU capture data changes.
  let captureVersion = 0;
  let packedCapture: GIRelightCapture | null = null;
  let lastGpuCaptureVersion = -1;

  function capture(boxes: GIBox[]): void {
    const t0 = giNow();
    boxCount = boxes.length;
    boxFlat = new Float32Array(boxCount * 6);
    boxes.forEach((b, i) => {
      boxFlat.set(
        [b.min[0], b.min[1], b.min[2], b.max[0], b.max[1], b.max[2]],
        i * 6,
      );
    });
    hitBox.fill(-1);
    hitCornerW.fill(0);
    let solid = 0;
    for (let iz = 0; iz < dz; iz++)
      for (let iy = 0; iy < dy; iy++)
        for (let ix = 0; ix < dx; ix++) {
          const probe = ix + dx * (iy + dy * iz);
          const px = origin[0] + ix * spacing[0];
          const py = origin[1] + iy * spacing[1];
          const pz = origin[2] + iz * spacing[2];
          inside[probe] = boxes.some((b) => giInsideBox(px, py, pz, b)) ? 1 : 0;
          if (inside[probe]!) continue;
          for (let s = 0; s < samples; s++) {
            const dirx = dirs[s * 3]!;
            const diry = dirs[s * 3 + 1]!;
            const dirz = dirs[s * 3 + 2]!;
            // Flat ray-vs-AABB over all boxes; origin inside a box
            // counts as a miss for that box (entry behind origin).
            let bestT = Infinity;
            let bestBox = -1;
            let bestAxis = -1;
            let bestSign = 0;
            for (let b = 0; b < boxCount; b++) {
              const o = b * 6;
              let tMin = 0;
              let tMax = Infinity;
              let axis = -1;
              let sign = 0;
              // x slab
              if (Math.abs(dirx) < 1e-9) {
                if (px < boxFlat[o]! || px > boxFlat[o + 3]!) continue;
              } else {
                let t1 = (boxFlat[o]! - px) / dirx;
                let t2 = (boxFlat[o + 3]! - px) / dirx;
                let sg = -1;
                if (t1 > t2) {
                  const t = t1;
                  t1 = t2;
                  t2 = t;
                  sg = 1;
                }
                if (t1 > tMin) {
                  tMin = t1;
                  axis = 0;
                  sign = sg;
                }
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
              }
              if (Math.abs(diry) < 1e-9) {
                if (py < boxFlat[o + 1]! || py > boxFlat[o + 4]!) continue;
              } else {
                let t1 = (boxFlat[o + 1]! - py) / diry;
                let t2 = (boxFlat[o + 4]! - py) / diry;
                let sg = -1;
                if (t1 > t2) {
                  const t = t1;
                  t1 = t2;
                  t2 = t;
                  sg = 1;
                }
                if (t1 > tMin) {
                  tMin = t1;
                  axis = 1;
                  sign = sg;
                }
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
              }
              if (Math.abs(dirz) < 1e-9) {
                if (pz < boxFlat[o + 2]! || pz > boxFlat[o + 5]!) continue;
              } else {
                let t1 = (boxFlat[o + 2]! - pz) / dirz;
                let t2 = (boxFlat[o + 5]! - pz) / dirz;
                let sg = -1;
                if (t1 > t2) {
                  const t = t1;
                  t1 = t2;
                  t2 = t;
                  sg = 1;
                }
                if (t1 > tMin) {
                  tMin = t1;
                  axis = 2;
                  sign = sg;
                }
                if (t2 < tMax) tMax = t2;
                if (tMin > tMax) continue;
              }
              if (axis < 0 || tMin <= 1e-6 || tMin >= bestT) continue;
              bestT = tMin;
              bestBox = b;
              bestAxis = axis;
              bestSign = sign;
            }
            if (bestBox < 0) continue; // env miss
            solid++;
            const hit = probe * samples + s;
            const hx = px + dirx * bestT;
            const hy = py + diry * bestT;
            const hz = pz + dirz * bestT;
            hitPos[hit * 3] = hx;
            hitPos[hit * 3 + 1] = hy;
            hitPos[hit * 3 + 2] = hz;
            hitNormal[hit * 3] = bestAxis === 0 ? bestSign : 0;
            hitNormal[hit * 3 + 1] = bestAxis === 1 ? bestSign : 0;
            hitNormal[hit * 3 + 2] = bestAxis === 2 ? bestSign : 0;
            const box = boxes[bestBox] as GIBox;
            hitAlbedoOverPi[hit * 3] = box.albedo[0] / Math.PI;
            hitAlbedoOverPi[hit * 3 + 1] = box.albedo[1] / Math.PI;
            hitAlbedoOverPi[hit * 3 + 2] = box.albedo[2] / Math.PI;
            const em = box.emissive ?? [0, 0, 0];
            hitEmissive[hit * 3] = em[0];
            hitEmissive[hit * 3 + 1] = em[1];
            hitEmissive[hit * 3 + 2] = em[2];
            hitBox[hit] = bestBox;
            hitDist[hit] = bestT;
            hitNormalDir[hit] = bestAxis * 2 + (bestSign > 0 ? 1 : 0);
            // Trilinear corners (same clamp as sampleGIProbeGrid).
            const gx = Math.min(
              Math.max((hx - origin[0]) / spacing[0], 0),
              dx - 1,
            );
            const gy = Math.min(
              Math.max((hy - origin[1]) / spacing[1], 0),
              dy - 1,
            );
            const gz = Math.min(
              Math.max((hz - origin[2]) / spacing[2], 0),
              dz - 1,
            );
            const bx = Math.min(Math.floor(gx), dx - 2);
            const by = Math.min(Math.floor(gy), dy - 2);
            const bz = Math.min(Math.floor(gz), dz - 2);
            const fx = gx - bx;
            const fy = gy - by;
            const fz = gz - bz;
            let corner = 0;
            for (let cz = 0; cz < 2; cz++)
              for (let cy = 0; cy < 2; cy++)
                for (let cx = 0; cx < 2; cx++) {
                  hitCorners[hit * 8 + corner] =
                    bx + cx + dx * (by + cy + dy * (bz + cz));
                  hitCornerW[hit * 8 + corner] =
                    (cx ? fx : 1 - fx) *
                    (cy ? fy : 1 - fy) *
                    (cz ? fz : 1 - fz);
                  corner++;
                }
          }
        }
    // Neighbour-fill mapping for inside probes.
    fillCount.fill(0);
    fillNeighbours.fill(-1);
    const offsets: [number, number, number][] = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ];
    for (let iz = 0; iz < dz; iz++)
      for (let iy = 0; iy < dy; iy++)
        for (let ix = 0; ix < dx; ix++) {
          const probe = ix + dx * (iy + dy * iz);
          if (!inside[probe]!) continue;
          let n = 0;
          for (const [ox, oy, oz] of offsets) {
            const nx = ix + ox;
            const ny = iy + oy;
            const nz = iz + oz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= dx || ny >= dy || nz >= dz)
              continue;
            const nProbe = nx + dx * (ny + dy * nz);
            if (!inside[nProbe]!) fillNeighbours[probe * 6 + n++] = nProbe;
          }
          fillCount[probe] = n;
        }
    // Probe visibility moments (#252 L1) from the capture hit
    // distances: soft axis bins (weight = |dir.axis|^4, so a bin
    // is dominated by rays near its axis, not the whole
    // hemisphere), distances clamped to the visibility horizon
    // (2 spacings: a trilinear corner is never farther than
    // ~1.73 spacings, so farther geometry cannot occlude it);
    // env miss = horizon.
    const visibility = grid.visibility as Float32Array;
    const horizon = 2 * Math.max(spacing[0], spacing[1], spacing[2]);
    const binWeight = new Float64Array(6);
    const binSum = new Float64Array(6);
    const binSumSq = new Float64Array(6);
    for (let probe = 0; probe < probeCount; probe++) {
      if (inside[probe]!) continue;
      binWeight.fill(0);
      binSum.fill(0);
      binSumSq.fill(0);
      for (let s = 0; s < samples; s++) {
        const hit = probe * samples + s;
        const dist =
          hitBox[hit]! < 0 ? horizon : Math.min(hitDist[hit]!, horizon);
        for (let axis = 0; axis < 3; axis++) {
          const c = dirs[s * 3 + axis]!;
          const bin = axis * 2 + (c > 0 ? 1 : 0);
          const a = Math.abs(c);
          const w = a * a * a * a;
          binWeight[bin] = binWeight[bin]! + w;
          binSum[bin] = binSum[bin]! + w * dist;
          binSumSq[bin] = binSumSq[bin]! + w * dist * dist;
        }
      }
      for (let axis = 0; axis < 3; axis++) {
        let pairVariance = 0;
        for (let sign = 0; sign < 2; sign++) {
          const bin = axis * 2 + sign;
          const weight = binWeight[bin]!;
          const mean = weight > 0 ? binSum[bin]! / weight : horizon;
          const variance =
            weight > 0 ? Math.max(0, binSumSq[bin]! / weight - mean * mean) : 0;
          visibility[probe * 9 + bin] = mean;
          pairVariance += variance / 2;
        }
        visibility[probe * 9 + 6 + axis] = Math.max(1e-6, pairVariance);
      }
    }
    // Inside-geometry probes inherit neighbour moments, same
    // fill as their coefficients after every relight.
    for (let probe = 0; probe < probeCount; probe++) {
      const n = fillCount[probe]!;
      if (n === 0) continue;
      for (let k = 0; k < 9; k++) {
        let sum = 0;
        for (let j = 0; j < n; j++)
          sum += visibility[fillNeighbours[probe * 6 + j]! * 9 + k]!;
        visibility[probe * 9 + k] = sum / n;
      }
    }
    // Fold visibility into the hit-corner weights once, at
    // capture: the relight indirect-feedback blend then pays
    // zero per-frame cost for occlusion-aware corners.
    // Renormalized so each hit still sums to 1; if every corner
    // is occluded the plain trilinear weights stand.
    const folded = new Float64Array(8);
    for (let hit = 0; hit < hitCount; hit++) {
      if (hitBox[hit]! < 0) continue;
      const hx = hitPos[hit * 3]!;
      const hy = hitPos[hit * 3 + 1]!;
      const hz = hitPos[hit * 3 + 2]!;
      let sum = 0;
      for (let c = 0; c < 8; c++) {
        const corner = hitCorners[hit * 8 + c]!;
        const cx = corner % dx;
        const cy = Math.floor(corner / dx) % dy;
        const cz = Math.floor(corner / (dx * dy));
        const tx = hx - (origin[0] + cx * spacing[0]);
        const ty = hy - (origin[1] + cy * spacing[1]);
        const tz = hz - (origin[2] + cz * spacing[2]);
        const dist = Math.hypot(tx, ty, tz);
        const w =
          hitCornerW[hit * 8 + c]! *
          giVisibilityFor(visibility, corner, tx, ty, tz, dist);
        folded[c] = w;
        sum += w;
      }
      if (sum > 1e-9)
        for (let c = 0; c < 8; c++) hitCornerW[hit * 8 + c] = folded[c]! / sum;
    }
    stats.solidHits = solid;
    stats.captureMs = giNow() - t0;
    stats.captureBytes =
      hitPos.byteLength +
      hitNormal.byteLength +
      hitAlbedoOverPi.byteLength +
      hitEmissive.byteLength +
      hitBox.byteLength +
      hitDist.byteLength +
      hitNormalDir.byteLength +
      hitCorners.byteLength +
      hitCornerW.byteLength +
      inside.byteLength +
      fillNeighbours.byteLength +
      fillCount.byteLength +
      probeIrr.byteLength +
      grid.coefficients.byteLength +
      (grid.visibility?.byteLength ?? 0) +
      boxFlat.byteLength +
      basisW.byteLength +
      dirs.byteLength;
    captureVersion++;
  }

  function refreshProbeIrradiance(useIndirect: boolean): void {
    if (!useIndirect) {
      probeIrr.fill(0);
      return;
    }
    const coeffs = grid.coefficients;
    for (let probe = 0; probe < probeCount; probe++) {
      const cBase = probe * 27;
      for (let dir = 0; dir < 6; dir++) {
        const bBase = dir * 9;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let k = 0; k < 9; k++) {
          const w = axisBasis[bBase + k]!;
          r += w * coeffs[cBase + k * 3]!;
          g += w * coeffs[cBase + k * 3 + 1]!;
          b += w * coeffs[cBase + k * 3 + 2]!;
        }
        const dst = (probe * 6 + dir) * 3;
        probeIrr[dst] = r;
        probeIrr[dst + 1] = g;
        probeIrr[dst + 2] = b;
      }
    }
  }

  // Shadow-ray occlusion against the capture boxes. The hit's own
  // box is skipped by the tMin > eps rule (origin is offset along
  // the normal, so its entry face is behind the ray), matching the
  // bake's giRayBox semantics.
  function occluded(
    ox: number,
    oy: number,
    oz: number,
    invLx: number,
    invLy: number,
    invLz: number,
    maxT: number,
    ownBox: number,
  ): boolean {
    for (let b = 0; b < boxCount; b++) {
      if (b === ownBox) continue;
      const o = b * 6;
      const tx1 = (boxFlat[o]! - ox) * invLx;
      const tx2 = (boxFlat[o + 3]! - ox) * invLx;
      const ty1 = (boxFlat[o + 1]! - oy) * invLy;
      const ty2 = (boxFlat[o + 4]! - oy) * invLy;
      const tz1 = (boxFlat[o + 2]! - oz) * invLz;
      const tz2 = (boxFlat[o + 5]! - oz) * invLz;
      const tMin = Math.max(
        Math.min(tx1, tx2),
        Math.min(ty1, ty2),
        Math.min(tz1, tz2),
      );
      const tMax = Math.min(
        Math.max(tx1, tx2),
        Math.max(ty1, ty2),
        Math.max(tz1, tz2),
      );
      if (tMin > 1e-6 && tMin <= tMax && tMin < maxT) return true;
    }
    return false;
  }

  const acc = new Float64Array(27);

  /** One relight pass over probes [start, start+count) wrapping. */
  function relight(
    start: number,
    count: number,
    blend: number,
    useIndirect: boolean,
  ): void {
    refreshProbeIrradiance(useIndirect);
    const coeffs = grid.coefficients;
    let shadowRays = 0;
    let hitsShaded = 0;
    for (let i = 0; i < count; i++) {
      const probe = (start + i) % probeCount;
      if (inside[probe]!) continue;
      // SH accumulator in locals: 27 multiply-adds per hit is the
      // relight's inner loop, array indexing there costs real ms.
      let a0 = 0,
        a1 = 0,
        a2 = 0,
        a3 = 0,
        a4 = 0,
        a5 = 0,
        a6 = 0,
        a7 = 0,
        a8 = 0,
        a9 = 0,
        a10 = 0,
        a11 = 0,
        a12 = 0,
        a13 = 0,
        a14 = 0,
        a15 = 0,
        a16 = 0,
        a17 = 0,
        a18 = 0,
        a19 = 0,
        a20 = 0,
        a21 = 0,
        a22 = 0,
        a23 = 0,
        a24 = 0,
        a25 = 0,
        a26 = 0;
      const hitBase = probe * samples;
      for (let s = 0; s < samples; s++) {
        const hit = hitBase + s;
        let radR: number;
        let radG: number;
        let radB: number;
        if (hitBox[hit]! < 0) {
          if (missZero[s]!) continue; // zero radiance projects to zero
          radR = missRad[s * 3]!;
          radG = missRad[s * 3 + 1]!;
          radB = missRad[s * 3 + 2]!;
        } else {
          hitsShaded++;
          const hx = hitPos[hit * 3]!;
          const hy = hitPos[hit * 3 + 1]!;
          const hz = hitPos[hit * 3 + 2]!;
          const nx = hitNormal[hit * 3]!;
          const ny = hitNormal[hit * 3 + 1]!;
          const nz = hitNormal[hit * 3 + 2]!;
          // Direct: every dynamic light, shadow-ray occluded.
          // Attenuation matches the submission `lit`/`gi` shader.
          let directR = 0;
          let directG = 0;
          let directB = 0;
          for (let l = 0; l < lightCount; l++) {
            const lo = l * 6;
            const tx = lightFlat[lo]! - hx;
            const ty = lightFlat[lo + 1]! - hy;
            const tz = lightFlat[lo + 2]! - hz;
            const dist2 = tx * tx + ty * ty + tz * tz;
            if (dist2 < 1e-12) continue;
            const dist = Math.sqrt(dist2);
            const lx = tx / dist;
            const ly = ty / dist;
            const lz = tz / dist;
            // Normal is axis-aligned: ndl is one signed component.
            const ndl = nx !== 0 ? nx * lx : ny !== 0 ? ny * ly : nz * lz;
            if (ndl <= 0) continue; // back-facing: no shadow ray
            shadowRays++;
            if (
              occluded(
                hx + nx * 1e-4,
                hy + ny * 1e-4,
                hz + nz * 1e-4,
                // Clamp zero components: branchless slab needs
                // finite reciprocals (parallel ray => huge t).
                lx === 0 ? 1e9 : 1 / lx,
                ly === 0 ? 1e9 : 1 / ly,
                lz === 0 ? 1e9 : 1 / lz,
                dist - 1e-4,
                hitBox[hit]!,
              )
            )
              continue;
            const atten = ndl / (1 + 0.12 * dist2);
            directR += lightFlat[lo + 3]! * atten;
            directG += lightFlat[lo + 4]! * atten;
            directB += lightFlat[lo + 5]! * atten;
          }
          // Directional sun: no distance attenuation, shadow ray
          // to infinity (ndl is the signed axis component, since
          // the normal is axis-aligned).
          if (hasSun) {
            const sx = sunFlat[0]!;
            const sy = sunFlat[1]!;
            const sz = sunFlat[2]!;
            const sundl = nx !== 0 ? nx * sx : ny !== 0 ? ny * sy : nz * sz;
            if (sundl > 0) {
              shadowRays++;
              if (
                !occluded(
                  hx + nx * 1e-4,
                  hy + ny * 1e-4,
                  hz + nz * 1e-4,
                  sx === 0 ? 1e9 : 1 / sx,
                  sy === 0 ? 1e9 : 1 / sy,
                  sz === 0 ? 1e9 : 1 / sz,
                  Number.POSITIVE_INFINITY,
                  hitBox[hit]!,
                )
              ) {
                directR += sunFlat[3]! * sundl;
                directG += sunFlat[4]! * sundl;
                directB += sunFlat[5]! * sundl;
              }
            }
          }
          // Indirect: previous grid at the hit point (temporal
          // feedback). Clamp after the blend, like sampleGIProbeGrid.
          let indR = 0;
          let indG = 0;
          let indB = 0;
          if (useIndirect) {
            const ndir = hitNormalDir[hit]!;
            for (let c = 0; c < 8; c++) {
              const w = hitCornerW[hit * 8 + c]!;
              if (w === 0) continue;
              const src = (hitCorners[hit * 8 + c]! * 6 + ndir) * 3;
              indR += w * probeIrr[src]!;
              indG += w * probeIrr[src + 1]!;
              indB += w * probeIrr[src + 2]!;
            }
            if (indR < 0) indR = 0;
            if (indG < 0) indG = 0;
            if (indB < 0) indB = 0;
          }
          radR =
            hitAlbedoOverPi[hit * 3]! * (directR + indR) +
            hitEmissive[hit * 3]!;
          radG =
            hitAlbedoOverPi[hit * 3 + 1]! * (directG + indG) +
            hitEmissive[hit * 3 + 1]!;
          radB =
            hitAlbedoOverPi[hit * 3 + 2]! * (directB + indB) +
            hitEmissive[hit * 3 + 2]!;
        }
        const bBase = s * 9;
        {
          const w = basisW[bBase + 0]!;
          a0 += radR * w;
          a1 += radG * w;
          a2 += radB * w;
        }
        {
          const w = basisW[bBase + 1]!;
          a3 += radR * w;
          a4 += radG * w;
          a5 += radB * w;
        }
        {
          const w = basisW[bBase + 2]!;
          a6 += radR * w;
          a7 += radG * w;
          a8 += radB * w;
        }
        {
          const w = basisW[bBase + 3]!;
          a9 += radR * w;
          a10 += radG * w;
          a11 += radB * w;
        }
        {
          const w = basisW[bBase + 4]!;
          a12 += radR * w;
          a13 += radG * w;
          a14 += radB * w;
        }
        {
          const w = basisW[bBase + 5]!;
          a15 += radR * w;
          a16 += radG * w;
          a17 += radB * w;
        }
        {
          const w = basisW[bBase + 6]!;
          a18 += radR * w;
          a19 += radG * w;
          a20 += radB * w;
        }
        {
          const w = basisW[bBase + 7]!;
          a21 += radR * w;
          a22 += radG * w;
          a23 += radB * w;
        }
        {
          const w = basisW[bBase + 8]!;
          a24 += radR * w;
          a25 += radG * w;
          a26 += radB * w;
        }
      }
      acc.set([
        a0,
        a1,
        a2,
        a3,
        a4,
        a5,
        a6,
        a7,
        a8,
        a9,
        a10,
        a11,
        a12,
        a13,
        a14,
        a15,
        a16,
        a17,
        a18,
        a19,
        a20,
        a21,
        a22,
        a23,
        a24,
        a25,
        a26,
      ]);
      const cBase = probe * 27;
      if (blend <= 0) {
        for (let i2 = 0; i2 < 27; i2++) coeffs[cBase + i2] = acc[i2]!;
      } else {
        const keep = blend;
        const fresh = 1 - blend;
        for (let i2 = 0; i2 < 27; i2++)
          coeffs[cBase + i2] = keep * coeffs[cBase + i2]! + fresh * acc[i2]!;
      }
    }
    // Inside-geometry probes follow their valid neighbours so
    // trilinear interpolation near surfaces stays sane.
    for (let probe = 0; probe < probeCount; probe++) {
      const n = fillCount[probe]!;
      if (n === 0) continue;
      const cBase = probe * 27;
      for (let i2 = 0; i2 < 27; i2++) {
        let sum = 0;
        for (let j = 0; j < n; j++)
          sum += coeffs[fillNeighbours[probe * 6 + j]! * 27 + i2]!;
        coeffs[cBase + i2] = sum / n;
      }
    }
    stats.shadowRays = shadowRays;
    stats.hitsShaded = hitsShaded;
    stats.version = (grid.version ?? 0) + 1;
    grid.version = stats.version;
  }

  function solveSynchronously(): void {
    for (let bounce = 0; bounce < bounces; bounce++)
      relight(0, probeCount, 0, bounce > 0);
    cursor = 0;
  }

  function setLights(lights: GILight[]): void {
    lightCount = lights.length;
    lightFlat = new Float32Array(lightCount * 6);
    lights.forEach((light, i) => {
      lightFlat.set(
        [
          light.position[0],
          light.position[1],
          light.position[2],
          light.color[0] * light.intensity,
          light.color[1] * light.intensity,
          light.color[2] * light.intensity,
        ],
        i * 6,
      );
    });
    stats.lightCount = lightCount;
  }

  function setSun(sun: GISun | undefined): void {
    if (sun === undefined) {
      hasSun = false;
      return;
    }
    const len = Math.hypot(
      sun.direction[0],
      sun.direction[1],
      sun.direction[2],
    );
    if (!Number.isFinite(len) || len < 1e-12)
      throw new Error("setSun: direction must be finite and non-zero");
    if (!Number.isFinite(sun.intensity) || sun.intensity < 0)
      throw new Error("setSun: intensity must be finite and non-negative");
    if (
      !Number.isFinite(sun.color[0]) ||
      !Number.isFinite(sun.color[1]) ||
      !Number.isFinite(sun.color[2])
    )
      throw new Error("setSun: color must be finite");
    sunFlat.set([
      sun.direction[0] / len,
      sun.direction[1] / len,
      sun.direction[2] / len,
      sun.color[0] * sun.intensity,
      sun.color[1] * sun.intensity,
      sun.color[2] * sun.intensity,
    ]);
    hasSun = true;
  }

  function setSky(sky: GISkyRadiance | undefined): void {
    recomputeMissRadiance(sky);
    captureVersion++;
  }

  function setEmissive(
    boxIndex: number,
    emissive: readonly [number, number, number] | undefined,
  ): void {
    if (!Number.isInteger(boxIndex) || boxIndex < 0 || boxIndex >= boxCount)
      throw new Error(`setEmissive: boxIndex ${boxIndex} out of range`);
    const e: readonly [number, number, number] = emissive ?? [0, 0, 0];
    if (
      !Number.isFinite(e[0]) ||
      !Number.isFinite(e[1]) ||
      !Number.isFinite(e[2])
    )
      throw new Error("setEmissive: emissive must be finite");
    for (let hit = 0; hit < hitCount; hit++) {
      if (hitBox[hit] !== boxIndex) continue;
      hitEmissive[hit * 3] = e[0];
      hitEmissive[hit * 3 + 1] = e[1];
      hitEmissive[hit * 3 + 2] = e[2];
    }
    captureVersion++;
  }

  /** Pack the capture cache for GPU upload (#413); cached until
   *  captureVersion moves. Packing is O(hits) once per capture,
   *  never per frame. */
  function packRelightCapture(): GIRelightCapture {
    if (packedCapture && packedCapture.version === captureVersion)
      return packedCapture;
    const hits = new Float32Array(hitCount * 28);
    for (let hit = 0; hit < hitCount; hit++) {
      const o = hit * 28;
      hits[o] = hitPos[hit * 3]!;
      hits[o + 1] = hitPos[hit * 3 + 1]!;
      hits[o + 2] = hitPos[hit * 3 + 2]!;
      hits[o + 3] = hitNormalDir[hit]!;
      hits[o + 4] = hitAlbedoOverPi[hit * 3]!;
      hits[o + 5] = hitAlbedoOverPi[hit * 3 + 1]!;
      hits[o + 6] = hitAlbedoOverPi[hit * 3 + 2]!;
      hits[o + 7] = hitBox[hit]!;
      hits[o + 8] = hitEmissive[hit * 3]!;
      hits[o + 9] = hitEmissive[hit * 3 + 1]!;
      hits[o + 10] = hitEmissive[hit * 3 + 2]!;
      for (let c = 0; c < 8; c++) {
        hits[o + 12 + c] = hitCorners[hit * 8 + c]!;
        hits[o + 20 + c] = hitCornerW[hit * 8 + c]!;
      }
    }
    const basis = new Float32Array(samples * 12);
    for (let s = 0; s < samples; s++)
      for (let k = 0; k < 9; k++)
        basis[s * 12 + Math.floor(k / 3) * 4 + (k % 3)] = basisW[s * 9 + k]!;
    const miss = new Float32Array(samples * 4);
    for (let s = 0; s < samples; s++) {
      miss[s * 4] = missRad[s * 3]!;
      miss[s * 4 + 1] = missRad[s * 3 + 1]!;
      miss[s * 4 + 2] = missRad[s * 3 + 2]!;
    }
    const boxes = new Float32Array(boxCount * 8);
    for (let b = 0; b < boxCount; b++) {
      boxes.set(boxFlat.subarray(b * 6, b * 6 + 3), b * 8);
      boxes.set(boxFlat.subarray(b * 6 + 3, b * 6 + 6), b * 8 + 4);
    }
    const probeInfo = new Float32Array(probeCount * 8);
    for (let probe = 0; probe < probeCount; probe++) {
      probeInfo[probe * 8] = inside[probe]!;
      probeInfo[probe * 8 + 1] = fillCount[probe]!;
      for (let j = 0; j < 6; j++)
        probeInfo[probe * 8 + 2 + j] = fillNeighbours[probe * 6 + j]!;
    }
    packedCapture = {
      version: captureVersion,
      probeCount,
      samples,
      boxCount,
      hits,
      basisW: basis,
      missRad: miss,
      boxes,
      probeInfo,
    };
    return packedCapture;
  }

  capture(input.boxes);
  setLights(input.lights ?? (input.light ? [input.light] : []));
  setSun(input.sun);
  solveSynchronously();

  return {
    grid,
    stats,
    setLights,
    setSky,
    setSun,
    setEmissive,
    update(dtSeconds?: number): DynamicGIStats {
      const t0 = giNow();
      // Hysteresis is specified per 60 Hz frame; scale to dt so
      // the time constant is frame-rate independent.
      const frames = Math.min(8, Math.max(0.05, (dtSeconds ?? 1 / 60) * 60));
      // With amortization a probe is revisited every
      // probeCount/probesPerFrame frames; scale the blend so its
      // wall-clock time constant is unchanged.
      const blend = hysteresis ** (frames * (probeCount / probesPerFrame));
      relight(cursor, probesPerFrame, blend, true);
      cursor = (cursor + probesPerFrame) % probeCount;
      stats.probesUpdated = probesPerFrame;
      stats.updateMs = giNow() - t0;
      return stats;
    },
    gpuRelightState(dtSeconds?: number): GIRelightState {
      const frames = Math.min(8, Math.max(0.05, (dtSeconds ?? 1 / 60) * 60));
      const lights = new Float32Array(Math.max(1, lightCount) * 8);
      for (let l = 0; l < lightCount; l++) {
        lights.set(lightFlat.subarray(l * 6, l * 6 + 3), l * 8);
        lights.set(lightFlat.subarray(l * 6 + 3, l * 6 + 6), l * 8 + 4);
      }
      const sun = new Float32Array(8);
      if (hasSun) {
        sun.set(sunFlat.subarray(0, 3), 0);
        sun[3] = 1;
        sun.set(sunFlat.subarray(3, 6), 4);
      }
      stats.probesUpdated = probeCount;
      stats.updateMs = 0; // no CPU relight on the GPU tier
      const capture = packRelightCapture();
      const blend =
        captureVersion !== lastGpuCaptureVersion ? 0 : hysteresis ** frames;
      lastGpuCaptureVersion = captureVersion;
      return {
        capture,
        lights,
        lightCount,
        sun,
        // All probes dispatch every frame: plain hysteresis, no
        // amortization scaling (CPU round-robin converges slower
        // per wall-clock frame; steady state identical). A capture
        // change (sky/emissive/refresh) solves fresh (blend 0) so
        // a moving emissive re-lights in one dispatch, not ~6
        // hysteresis frames.
        blend,
      };
    },
    refreshCapture(boxes: GIBox[]): DynamicGIStats {
      if (boxes.length === 0)
        throw new Error("refreshCapture: no capture boxes");
      capture(boxes);
      solveSynchronously();
      stats.probesUpdated = probeCount;
      return stats;
    },
  };
}

/**
 * Bake a probe grid from scene geometry under one static light.
 * Implemented through the dynamic capture+relight path (capture
 * once, synchronous multi-bounce solve), so bake and real-time
 * relight agree by construction. Deterministic Fibonacci sampling.
 */
export function bakeGIProbeGrid(input: GIBakeInput): GIProbeGrid {
  return createGIProbeGrid({
    boxes: input.boxes,
    light: input.light,
    origin: input.origin,
    spacing: input.spacing,
    dims: input.dims,
    ...(input.bounces !== undefined ? { bounces: input.bounces } : {}),
    ...(input.samples !== undefined ? { samples: input.samples } : {}),
    ...(input.envRadiance !== undefined
      ? { envRadiance: input.envRadiance }
      : {}),
    ...(input.skyRadiance !== undefined
      ? { skyRadiance: input.skyRadiance }
      : {}),
    ...(input.sun !== undefined ? { sun: input.sun } : {}),
    hysteresis: 0,
  }).grid;
}

/**
 * Trilinear probe-grid irradiance for a surface point + normal,
 * with per-corner Chebyshev visibility weighting renormalized
 * (#252 L1; absent `grid.visibility` = plain trilinear).
 * Mirrors the submission `gi` shader exactly (same clamp, same
 * interpolation, same visibility), so CPU checks predict GPU
 * pixels.
 */
export function sampleGIProbeGrid(
  grid: GIProbeGrid,
  positionIn: readonly [number, number, number],
  normal: readonly [number, number, number],
): [number, number, number] {
  const [dx, dy] = grid.dims;
  // #425 anti-tiling, measured on the Cornell grid (floor+ceiling
  // scanlines): plain trilinear is only C0, so derivative breaks
  // at every cell boundary printed square tiles on flat surfaces,
  // and receivers sitting 0.25 below the bottom probe row made
  // the Chebyshev renormalization jump discontinuously (max
  // adjacent-sample luminance step 1.30). Two changes, mirrored
  // in both giIrradiance shaders: sample from a normal-biased
  // point (0.25 x min spacing, DDGI practice; kills the jump,
  // max step 0.04) and smoothstep the trilinear fractions (C1;
  // boundary second-difference 0.00117 -> 0.00014). Colour bleed
  // moves ~1%; cheb^2 kept for doorway-leak strength.
  const nLen = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const bias =
    0.25 *
    Math.min(grid.spacing[0] ?? 1, grid.spacing[1] ?? 1, grid.spacing[2] ?? 1);
  const position: [number, number, number] = [
    (positionIn[0] ?? 0) + (normal[0] / nLen) * bias,
    (positionIn[1] ?? 0) + (normal[1] / nLen) * bias,
    (positionIn[2] ?? 0) + (normal[2] / nLen) * bias,
  ];
  const g = [0, 1, 2].map((i) => {
    const dim = grid.dims[i] ?? 2;
    const raw =
      ((position[i] ?? 0) - (grid.origin[i] ?? 0)) / (grid.spacing[i] ?? 1);
    return Math.min(Math.max(raw, 0), dim - 1);
  });
  const base = g.map((v, i) =>
    Math.min(Math.floor(v), (grid.dims[i] ?? 2) - 2),
  );
  const frac = g.map((v, i) => {
    const f = v - (base[i] ?? 0);
    return f * f * (3 - 2 * f);
  });
  const visibility = grid.visibility;
  const rawWeights = new Float64Array(8);
  const cornerWeights = new Float64Array(8);
  const cornerIndex = new Int32Array(8);
  let weightSum = 0;
  let corner = 0;
  for (let cz = 0; cz < 2; cz++)
    for (let cy = 0; cy < 2; cy++)
      for (let cx = 0; cx < 2; cx++) {
        const w =
          (cx ? (frac[0] ?? 0) : 1 - (frac[0] ?? 0)) *
          (cy ? (frac[1] ?? 0) : 1 - (frac[1] ?? 0)) *
          (cz ? (frac[2] ?? 0) : 1 - (frac[2] ?? 0));
        const index =
          (base[0] ?? 0) +
          cx +
          dx * ((base[1] ?? 0) + cy + dy * ((base[2] ?? 0) + cz));
        let vis = 1;
        if (visibility && w > 0) {
          const tx =
            (position[0] ?? 0) -
            ((grid.origin[0] ?? 0) +
              ((base[0] ?? 0) + cx) * (grid.spacing[0] ?? 1));
          const ty =
            (position[1] ?? 0) -
            ((grid.origin[1] ?? 0) +
              ((base[1] ?? 0) + cy) * (grid.spacing[1] ?? 1));
          const tz =
            (position[2] ?? 0) -
            ((grid.origin[2] ?? 0) +
              ((base[2] ?? 0) + cz) * (grid.spacing[2] ?? 1));
          vis = giVisibilityFor(
            visibility,
            index,
            tx,
            ty,
            tz,
            Math.hypot(tx, ty, tz),
          );
        }
        rawWeights[corner] = w;
        cornerWeights[corner] = w * vis;
        cornerIndex[corner] = index;
        weightSum += w * vis;
        corner++;
      }
  const coeffs = new Float64Array(27);
  for (let c = 0; c < 8; c++) {
    // Renormalize visibility weights; every corner occluded
    // (sum ~ 0) falls back to plain trilinear, never black.
    const w =
      weightSum > 1e-9
        ? (cornerWeights[c] ?? 0) / weightSum
        : (rawWeights[c] ?? 0);
    if (w === 0) continue;
    const index = cornerIndex[c] ?? 0;
    for (let i = 0; i < 27; i++)
      coeffs[i] =
        (coeffs[i] ?? 0) + w * (grid.coefficients[index * 27 + i] ?? 0);
  }
  const len = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const basis = new Float32Array(9);
  giBasis(normal[0] / len, normal[1] / len, normal[2] / len, basis);
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 9; k++)
    for (let c = 0; c < 3; c++)
      out[c] = (out[c] ?? 0) + (coeffs[k * 3 + c] ?? 0) * (basis[k] ?? 0);
  return [Math.max(out[0], 0), Math.max(out[1], 0), Math.max(out[2], 0)];
}

/**
 * Pack grid coefficients for the submission data texture:
 * width 9 (SH coefficient), height probeCount, RGBA float32.
 * Alpha carries the visibility moments (#252 L1): texel k alpha
 * = visibility[probe * 9 + k] (k 0..5 axis-bin mean distance,
 * k 6..8 axis-pair variance); absent visibility packs -1, the
 * no-weighting sentinel the shaders check.
 */
export function packGIProbeTexture(grid: GIProbeGrid): Float32Array {
  const probeCount = grid.dims[0] * grid.dims[1] * grid.dims[2];
  const data = new Float32Array(9 * probeCount * 4);
  for (let p = 0; p < probeCount; p++)
    for (let k = 0; k < 9; k++) {
      const dst = (p * 9 + k) * 4;
      data[dst] = grid.coefficients[p * 27 + k * 3] ?? 0;
      data[dst + 1] = grid.coefficients[p * 27 + k * 3 + 1] ?? 0;
      data[dst + 2] = grid.coefficients[p * 27 + k * 3 + 2] ?? 0;
      data[dst + 3] = grid.visibility?.[p * 9 + k] ?? -1;
    }
  return data;
}
