/**
 * M1-4 HDR environment precompute (issue #42): equirectangular HDR ->
 * prefiltered cubemap mip chain, PMREM-style, cached per scene.
 *
 * The GPU side of the M1 pipeline (WebGPU / WebGL2) uploads this chain
 * once per scene and samples it by roughness; this module is the CPU
 * reference, headless-verifiable like the rest of the engine (see
 * `pbr.ts`): the same GGX lobe, the same `lodToRoughness` mapping, and
 * the same metal/dielectric behaviour a shader would reproduce.
 *
 * Pipeline (offline / first-load, never per-frame):
 *   equirectangular HDR (linear, RGB float, 2:1)
 *     -> for each mip level, GGX-convolve the source over the hemisphere
 *        around each face texel's direction (mirror at level 0,
 *        roughness 1 at the coarsest level)
 *     -> cubemap mip chain, cached by scene in `EnvCache`
 *     -> `samplePrefiltered()` selects a mip by roughness;
 *        `environmentRadiance()` feeds M1-3 PBR (specular reflection
 *        through the prefilter, diffuse through the roughest mip).
 *
 * No float target (Tier 0 `rgba8unorm`, see `resolveColorTarget` in
 * `pbr.ts`) -> single-mip fallback: `maxLevel` 0, no mip chain.
 */

import type { Vec3 } from "./math";
import {
  clamp01,
  dot3,
  PBR_PRESETS,
  type PBRParams,
  schlickFresnel,
  validatePBRParams,
} from "./pbr";

/** Cubemap face index: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z. */
export type CubeFace = 0 | 1 | 2 | 3 | 4 | 5;

/** Face order: +X, -X, +Y, -Y, +Z, -Z. */
export const CUBE_FACE_NAMES = ["+X", "-X", "+Y", "-Y", "+Z", "-Z"] as const;

/** Equirectangular HDR radiance source for prefiltering. */
export interface EquirectSource {
  /** Linear-space HDR radiance, RGB interleaved. */
  data: Float32Array;
  /** Pixel width; must be exactly 2x `height`. */
  width: number;
  /** Pixel height. */
  height: number;
}

/** Options for prefiltering an equirect source into a roughness mip chain. */
export interface PrefilterOptions {
  /** Base (level 0) cubemap face resolution in pixels. Default 32. */
  baseResolution?: number;
  /** GGX samples per texel. Default 64. */
  samples?: number;
  /**
   * False when no float render target is available (Tier 0
   * `rgba8unorm`): produces a single-mip fallback instead of a chain.
   */
  floatTarget?: boolean;
  /** Cap on mip levels (including level 0). Default: from base size. */
  maxLevels?: number;
}

/** One prefiltered mip level: cubemap faces plus the roughness it represents. */
export interface EnvMip {
  level: number;
  /** Roughness this mip represents: 0 at level 0, 1 at the coarsest. */
  roughness: number;
  /** Face resolution in pixels for this mip (1 at the coarsest). */
  size: number;
  /** Six faces, RGB interleaved, in `CUBE_FACE_NAMES` order. */
  faces: Float32Array[];
}

/** Roughness-prefiltered environment: mip chain plus base resolution. */
export interface PrefilteredEnv {
  mips: EnvMip[];
  baseResolution: number;
  maxLevel: number;
  floatTarget: boolean;
  sourceWidth: number;
  sourceHeight: number;
  disposed: boolean;
  /** Release the mip data. Sampling a disposed env throws. */
  dispose(): void;
}

function validateSource(source: EquirectSource): void {
  if (
    !Number.isInteger(source.width) ||
    !Number.isInteger(source.height) ||
    source.width < 2 ||
    source.height < 2
  ) {
    throw new Error(
      `equirect source needs integer width/height >= 2, got ${source.width}x${source.height}`,
    );
  }
  if (source.width !== 2 * source.height) {
    throw new Error(
      `equirect source must be 2:1, got ${source.width}x${source.height}`,
    );
  }
  if (source.data.length !== source.width * source.height * 3) {
    throw new Error(
      `equirect data length ${source.data.length} != ${source.width} * ${source.height} * 3`,
    );
  }
  for (let i = 0; i < source.data.length; i++) {
    const v = source.data[i]!;
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`equirect sample ${i} must be finite and >= 0, got ${v}`);
    }
  }
}

function normalize3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len === 0) return [0, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

/** Direction (normalised) -> equirect UV: +Y at the top, longitude from +X. */
function directionToEquirectUV(
  dir: [number, number, number],
): [number, number] {
  const lon = Math.atan2(dir[2], dir[0]);
  const u = lon / (2 * Math.PI) + 0.5;
  const phi = Math.asin(Math.min(1, Math.max(-1, dir[1])));
  const v = 0.5 - phi / Math.PI;
  return [u, v];
}

function sampleEquirect(
  source: EquirectSource,
  dir: [number, number, number],
): [number, number, number] {
  const [u, v] = directionToEquirectUV(dir);
  const x = (((u % 1) + 1) % 1) * source.width - 0.5;
  const y = Math.min(source.height - 1, Math.max(0, v * source.height - 0.5));
  // Wrap x0 into range: x can be -0.5 when u is near 0, so floor(x) is
  // -1; reading d[(-1)*width] would be undefined -> NaN. (Not hit by
  // the 64-wide test source, which is why the 4-wide smoke source
  // exposed it.)
  const x0 = ((Math.floor(x) % source.width) + source.width) % source.width;
  const x1 = (x0 + 1) % source.width;
  const y0 = Math.floor(y);
  const y1 = Math.min(source.height - 1, y0 + 1);
  const fx = x - Math.floor(x);
  const fy = y - y0;
  const d = source.data;
  const read = (px: number, py: number, c: number): number =>
    d[(py * source.width + px) * 3 + c]!;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = read(x0, y0, c) * (1 - fx) + read(x1, y0, c) * fx;
    const bottom = read(x0, y1, c) * (1 - fx) + read(x1, y1, c) * fx;
    out[c] = top * (1 - fy) + bottom * fy;
  }
  return out;
}

/**
 * Face texel -> unit direction. `fx`, `fy` are in [-1, 1] with +1 at the
 * top of the face image. This is the single convention used by both the
 * prefilter and `samplePrefiltered`, so the chain is self-consistent
 * regardless of GPU face-order conventions.
 */
export function faceToDirection(
  face: CubeFace,
  fx: number,
  fy: number,
): [number, number, number] {
  switch (face) {
    case 0:
      return normalize3([1, fy, -fx]);
    case 1:
      return normalize3([-1, fy, fx]);
    case 2:
      return normalize3([fx, 1, fy]);
    case 3:
      return normalize3([fx, -1, -fy]);
    case 4:
      return normalize3([fx, fy, 1]);
    case 5:
      return normalize3([-fx, fy, -1]);
  }
}

/** Unit direction -> [face, fx, fy] (dominant-axis rule). */
export function directionToFace(
  dir: [number, number, number],
): [CubeFace, number, number] {
  const ax = Math.abs(dir[0]);
  const ay = Math.abs(dir[1]);
  const az = Math.abs(dir[2]);
  if (ax >= ay && ax >= az) {
    return dir[0] >= 0
      ? [0, -dir[2] / ax, dir[1] / ax]
      : [1, dir[2] / ax, dir[1] / ax];
  }
  if (ay >= az) {
    return dir[1] >= 0
      ? [2, dir[0] / ay, dir[2] / ay]
      : [3, dir[0] / ay, -dir[2] / ay];
  }
  return dir[2] >= 0
    ? [4, dir[0] / az, dir[1] / az]
    : [5, -dir[0] / az, dir[1] / az];
}

/**
 * Mip level -> roughness. Linear PMREM-style approximation: level 0 is
 * the mirror (roughness 0), the coarsest level is roughness 1.
 */
export function lodToRoughness(level: number, maxLevel: number): number {
  if (maxLevel <= 0) return 0;
  return clamp01(level / maxLevel);
}

/** Roughness -> mip level (inverse of `lodToRoughness`). */
export function roughnessToLod(roughness: number, maxLevel: number): number {
  if (maxLevel <= 0) return 0;
  return Math.round(clamp01(roughness) * maxLevel);
}

/** Deterministic RNG so a prefilter is reproducible headlessly. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** GGX half-vector importance sampling around normal `n`. */
function sampleGGXHalfVector(
  n: [number, number, number],
  alpha: number,
  rand: () => number,
): [number, number, number] {
  const u1 = Math.max(rand(), 1e-6);
  const u2 = rand();
  const phi = 2 * Math.PI * u2;
  const cosTheta = Math.sqrt(
    Math.max(0, (1 - u1) / (1 + (alpha * alpha - 1) * u1)),
  );
  const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
  const local: [number, number, number] = [
    sinTheta * Math.cos(phi),
    sinTheta * Math.sin(phi),
    cosTheta,
  ];
  // Build an orthonormal tangent basis around `n`.
  const helper: [number, number, number] =
    Math.abs(n[1]) < 0.99 ? [0, 1, 0] : [1, 0, 0];
  const t = normalize3([
    helper[1] * n[2] - helper[2] * n[1],
    helper[2] * n[0] - helper[0] * n[2],
    helper[0] * n[1] - helper[1] * n[0],
  ]);
  const b: [number, number, number] = [
    t[1] * n[2] - t[2] * n[1],
    t[2] * n[0] - t[0] * n[2],
    t[0] * n[1] - t[1] * n[0],
  ];
  return normalize3([
    t[0] * local[0] + b[0] * local[1] + n[0] * local[2],
    t[1] * local[0] + b[1] * local[1] + n[1] * local[2],
    t[2] * local[0] + b[2] * local[1] + n[2] * local[2],
  ]);
}

function ggxD(nDotH: number, alpha: number): number {
  const a = Math.max(alpha, 1e-4);
  const d = nDotH * nDotH * (a * a - 1) + 1;
  return (a * a) / (Math.PI * d * d);
}

function prefilterFace(
  source: EquirectSource,
  face: CubeFace,
  size: number,
  roughness: number,
  samples: number,
  seedBase: number,
): Float32Array {
  const out = new Float32Array(size * size * 3);
  const alpha = Math.max(roughness * roughness, 1e-3);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const fx = ((px + 0.5) / size) * 2 - 1;
      // py=0 is the top of the face image, where fy=+1.
      const fy = 1 - ((py + 0.5) / size) * 2;
      const n = faceToDirection(face, fx, fy);
      const rand = mulberry32(seedBase + py * size + px);
      let r = 0;
      let g = 0;
      let b = 0;
      let weightSum = 0;
      for (let s = 0; s < samples; s++) {
        const h = sampleGGXHalfVector(n, alpha, rand);
        // Reflect `n` about `h`: the direction radiance is fetched from.
        const ndh = Math.max(0, dot3(n, h));
        const w: [number, number, number] = normalize3([
          2 * ndh * h[0] - n[0],
          2 * ndh * h[1] - n[1],
          2 * ndh * h[2] - n[2],
        ]);
        const ndw = Math.max(0, dot3(n, w));
        if (ndw <= 0) continue;
        const weight = ggxD(ndh, alpha) * ndw;
        const sample = sampleEquirect(source, w);
        r += sample[0] * weight;
        g += sample[1] * weight;
        b += sample[2] * weight;
        weightSum += weight;
      }
      const idx = (py * size + px) * 3;
      if (weightSum > 0) {
        out[idx] = r / weightSum;
        out[idx + 1] = g / weightSum;
        out[idx + 2] = b / weightSum;
      }
    }
  }
  return out;
}

/**
 * Prefilter an equirectangular HDR source into a cubemap mip chain.
 * `floatTarget: false` returns a single-mip fallback (level 0 only).
 */
export function prefilterEquirectangular(
  source: EquirectSource,
  options: PrefilterOptions = {},
): PrefilteredEnv {
  validateSource(source);
  const baseResolution = options.baseResolution ?? 32;
  if (!Number.isInteger(baseResolution) || baseResolution < 1) {
    throw new Error(
      `baseResolution must be an integer >= 1, got ${baseResolution}`,
    );
  }
  const samples = options.samples ?? 64;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new Error(`samples must be an integer >= 1, got ${samples}`);
  }
  const floatTarget = options.floatTarget ?? true;
  const maxLevels = floatTarget
    ? Math.min(
        options.maxLevels ?? Math.floor(Math.log2(baseResolution)) + 1,
        Math.floor(Math.log2(baseResolution)) + 1,
      )
    : 1;
  if (!Number.isInteger(maxLevels) || maxLevels < 1) {
    throw new Error(`maxLevels must be an integer >= 1, got ${maxLevels}`);
  }

  const mips: EnvMip[] = [];
  for (let level = 0; level < maxLevels; level++) {
    const size = Math.max(1, Math.floor(baseResolution / 2 ** level));
    const roughness = lodToRoughness(level, maxLevels - 1);
    const faces: Float32Array[] = [];
    for (let face = 0; face < 6; face++) {
      faces.push(
        prefilterFace(
          source,
          face as CubeFace,
          size,
          roughness,
          samples,
          level * 1_000_003 + face * 97,
        ),
      );
    }
    mips.push({ level, roughness, size, faces });
  }

  const env: PrefilteredEnv = {
    mips,
    baseResolution,
    maxLevel: maxLevels - 1,
    floatTarget,
    sourceWidth: source.width,
    sourceHeight: source.height,
    disposed: false,
    dispose(): void {
      this.disposed = true;
      for (const mip of this.mips) mip.faces = [];
    },
  };
  return env;
}

/** Sample a prefiltered env along `direction` at `roughness` (nearest texel). */
export function samplePrefiltered(
  env: PrefilteredEnv,
  direction: Vec3,
  roughness: number,
): [number, number, number] {
  if (env.disposed) throw new Error("samplePrefiltered: env is disposed");
  const n = normalize3([direction[0], direction[1], direction[2]]);
  if (n[0] === 0 && n[1] === 0 && n[2] === 0) {
    throw new Error("samplePrefiltered: zero direction");
  }
  const mip = env.mips[roughnessToLod(roughness, env.maxLevel)] ?? env.mips[0];
  if (!mip) throw new Error("samplePrefiltered: env has no mips");
  const [face, fx, fy] = directionToFace(n);
  const px = Math.min(
    mip.size - 1,
    Math.max(0, Math.floor(((fx + 1) / 2) * mip.size)),
  );
  const py = Math.min(
    mip.size - 1,
    Math.max(0, Math.floor(((1 - fy) / 2) * mip.size)),
  );
  const data = mip.faces[face];
  if (!data) throw new Error("samplePrefiltered: missing face");
  const idx = (py * mip.size + px) * 3;
  return [data[idx]!, data[idx + 1]!, data[idx + 2]!];
}

/**
 * Feed M1-3 PBR with environment lighting. Specular: reflect the view
 * direction about `normal` and sample the prefilter at the material's
 * roughness, scaled by Schlick F0. Diffuse: sample the roughest mip
 * along the normal, scaled by `(1 - metalness) * albedo / PI`.
 * Returns linear HDR radiance, before tonemapping.
 */
export function environmentRadiance(
  normal: Vec3,
  viewDir: Vec3,
  params: PBRParams,
  env: PrefilteredEnv,
): [number, number, number] {
  validatePBRParams(params);
  const n = normalize3([normal[0], normal[1], normal[2]]);
  const v = normalize3([viewDir[0], viewDir[1], viewDir[2]]);
  const ndv = Math.max(0, dot3(n, v));
  const reflectDir: [number, number, number] = normalize3([
    -v[0] + 2 * ndv * n[0],
    -v[1] + 2 * ndv * n[1],
    -v[2] + 2 * ndv * n[2],
  ]);
  const specular = samplePrefiltered(env, reflectDir, params.roughness);
  const diffuse = samplePrefiltered(env, n, 1);
  const ao = params.ao ?? 1;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const f0 =
      params.albedo[c]! * params.metalness + 0.04 * (1 - params.metalness);
    const f = schlickFresnel(f0, ndv);
    const spec = specular[c]! * f;
    const diff =
      (1 - params.metalness) * (params.albedo[c]! / Math.PI) * diffuse[c]!;
    out[c] = ao * (spec + diff);
  }
  return out;
}

/** Preset materials for the metal-vs-dielectric visual check. */
export const ENV_PRESETS = {
  /** Clean metal: metalness 1.0, roughness 0.1 (PBR_PRESETS.cleanMetal). */
  metal: PBR_PRESETS.cleanMetal,
  /** Plastic dielectric: metalness 0.0, roughness 0.5. */
  dielectric: PBR_PRESETS.plastic,
} as const;

interface CacheEntry {
  env: PrefilteredEnv;
  sceneId?: string | undefined;
}

/**
 * Per-scene cache for prefiltered envs. Keyed by caller-supplied key
 * (e.g. HDRI asset id + options); a second `get()` with the same key
 * returns the same object without re-prefiltering. `disposeForScene`
 * releases every env recorded for a scene, e.g. on scene change.
 */
export class EnvCache {
  private readonly entries = new Map<string, CacheEntry>();

  get(
    key: string,
    source: EquirectSource,
    options: PrefilterOptions = {},
    sceneId?: string,
  ): PrefilteredEnv {
    const hit = this.entries.get(key);
    if (hit && !hit.env.disposed) {
      if (sceneId !== undefined) hit.sceneId = sceneId;
      return hit.env;
    }
    const env = prefilterEquirectangular(source, options);
    this.entries.set(key, { env, sceneId });
    return env;
  }

  has(key: string): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && !entry.env.disposed;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Dispose and drop one cached env. Returns true if it existed. */
  dispose(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    entry.env.dispose();
    this.entries.delete(key);
    return true;
  }

  /** Dispose and drop every env recorded for `sceneId` (scene change). */
  disposeForScene(sceneId: string): number {
    let disposed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.sceneId === sceneId) {
        entry.env.dispose();
        this.entries.delete(key);
        disposed += 1;
      }
    }
    return disposed;
  }

  /** Dispose and drop all cached envs. */
  disposeAll(): void {
    for (const entry of this.entries.values()) entry.env.dispose();
    this.entries.clear();
  }
}
