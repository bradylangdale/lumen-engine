/**
 * M1-3 PBR material math (issue #41): metallic-roughness GGX BRDF with
 * direct lighting, sRGB <-> linear colour management, and the ACES /
 * Neutral / AgX tonemap family.
 *
 * The GPU side of the same pipeline lives in `shaders.ts` (WGSL + GLSL ES
 * 3.0 pair). This module is the CPU reference: the shader constants, the
 * cheat-sheet ranges, and the HDR/LDR target decision are all verified
 * here in unit tests before any renderer (#43) consumes them.
 *
 * Colour flow: decode sRGB -> linear working space -> light -> tonemap ->
 * encode sRGB. ACES is the production default; Neutral and AgX exist
 * behind a debug flag only (`applyTonemap` / `resolveColorTarget`).
 */

import type { Vec3 } from "./math";

/** sRGB <-> linear transfer functions (IEC 61966-2-1, D65). */
export function srgbToLinearChannel(c: number): number {
  if (c <= 0.04045) return c / 12.92;
  return ((c + 0.055) / 1.055) ** 2.4;
}

/** Convert one linear-space channel to sRGB. */
export function linearToSrgbChannel(c: number): number {
  if (c <= 0.0031308) return c * 12.92;
  return 1.055 * c ** (1 / 2.4) - 0.055;
}

/** Convert an sRGB Vec3 to linear space. */
export function srgbToLinear(rgb: Vec3): Vec3 {
  return [
    srgbToLinearChannel(rgb[0]),
    srgbToLinearChannel(rgb[1]),
    srgbToLinearChannel(rgb[2]),
  ];
}

/** Convert a linear-space Vec3 to sRGB. */
export function linearToSrgb(rgb: Vec3): Vec3 {
  return [
    linearToSrgbChannel(rgb[0]),
    linearToSrgbChannel(rgb[1]),
    linearToSrgbChannel(rgb[2]),
  ];
}

/** Clamp a scalar to [0, 1]. */
export function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

function clampNonNegative(x: number): number {
  return Math.max(0, x);
}

/**
 * ACES filmic approximation (Stephen Hill / Narkowicz fit):
 * `x * (2.51x + 0.03) / (x * (2.43x + 0.59) + 0.14)`.
 * Monotonic, 0 -> 0, ~0.80 at 1.0, asymptotic ~1.03 at large x.
 */
export function acesFilmChannel(x: number): number {
  const v = clampNonNegative(x);
  return (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14);
}

/** ACES filmic curve applied per channel (HDR to display range). */
export function acesFilm(rgb: Vec3): Vec3 {
  return [
    acesFilmChannel(rgb[0]),
    acesFilmChannel(rgb[1]),
    acesFilmChannel(rgb[2]),
  ];
}

/**
 * Neutral (Khronos) — debug-flag approximation: a soft-knee grey-ramp
 * curve that is ~identity in the mid-tones and compresses highlights.
 * Production path uses ACES; this exists so the debug flag is honest
 * about being a different curve, not a rename of ACES.
 */
export function neutralTonemapChannel(x: number): number {
  const v = clampNonNegative(x);
  // Soft-knee: identity-ish below 0.5, gentle highlight compression above.
  if (v <= 0.5) return v;
  return 0.5 + (v - 0.5) / (1 + (v - 0.5));
}

/** Neutral tonemap applied per channel. */
export function neutralTonemap(rgb: Vec3): Vec3 {
  return [
    neutralTonemapChannel(rgb[0]),
    neutralTonemapChannel(rgb[1]),
    neutralTonemapChannel(rgb[2]),
  ];
}

/**
 * AgX (Khronos) — debug-flag approximation: log2-domain sigmoid curve
 * with the AgX-style 15-stop input range. Same caveat as Neutral:
 * debug only, ACES is the default.
 */
export function agxTonemapChannel(x: number): number {
  if (x <= 0) return 0;
  const log = Math.log2(x + 1e-4);
  const t = clamp01((log + 15) / 15);
  // Sigmoid-shaped soft clip over the normalised log range.
  return t * t * (3 - 2 * t) * 1.0;
}

/** AgX tonemap applied per channel. */
export function agxTonemap(rgb: Vec3): Vec3 {
  return [
    agxTonemapChannel(rgb[0]),
    agxTonemapChannel(rgb[1]),
    agxTonemapChannel(rgb[2]),
  ];
}

/** Tonemap curve selector: aces, neutral, or agx. */
export type TonemapMode = "aces" | "neutral" | "agx";

/** ACES unless a debug flag selects Neutral/AgX. Unknown modes throw. */
export function applyTonemap(rgb: Vec3, mode: TonemapMode = "aces"): Vec3 {
  switch (mode) {
    case "aces":
      return acesFilm(rgb);
    case "neutral":
      return neutralTonemap(rgb);
    case "agx":
      return agxTonemap(rgb);
    default:
      throw new Error(`unknown tonemap mode: ${String(mode)}`);
  }
}

/** Physical material parameters for the PBR shading model. */
export interface PBRParams {
  /** Linear-space base colour (already sRGB-decoded by the caller). */
  albedo: Vec3;
  /** Metalness factor, 0 (dielectric) .. 1 (metal). */
  metalness: number;
  /** Roughness factor, 0 (mirror) .. 1 (rough). */
  roughness: number;
  /** Ambient occlusion multiplier, 0 .. 1. */
  ao?: number;
}

/** Throw when PBRParams fall outside their physical ranges. */
export function validatePBRParams(p: PBRParams): void {
  for (const [name, v] of [
    ["metalness", p.metalness],
    ["roughness", p.roughness],
  ] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`${name} must be in [0, 1], got ${v}`);
    }
  }
  if (p.ao !== undefined && (!Number.isFinite(p.ao) || p.ao < 0 || p.ao > 1)) {
    throw new Error(`ao must be in [0, 1], got ${p.ao}`);
  }
  for (const c of p.albedo) {
    if (!Number.isFinite(c) || c < 0) {
      throw new Error(`albedo channel must be finite and >= 0, got ${c}`);
    }
  }
}

/** Presets honouring the M1-3 cheat-sheet ranges. */
export const PBR_PRESETS = {
  /** Clean metal: metalness 1.0, roughness 0.05–0.2. */
  cleanMetal: { metalness: 1.0, roughness: 0.1 },
  /** Plastic: metalness 0.0, roughness 0.3–0.7. */
  plastic: { metalness: 0.0, roughness: 0.5 },
  /** Rust: metalness 0.3–0.6, roughness 0.8–1.0. */
  rust: { metalness: 0.45, roughness: 0.9 },
} as const;

/** GGX / Trowbridge-Reitz NDF. `alpha` is roughness^2 (GGX). */
export function ggxDistribution(nDotH: number, alpha: number): number {
  const a = Math.max(alpha, 1e-4);
  const d = nDotH * nDotH * (a * a - 1) + 1;
  return (a * a) / (Math.PI * d * d);
}

/** Smith geometric attenuation, single-term (GGX, alpha = roughness^2). */
function ggxSmithG1(nDotX: number, alpha: number): number {
  const a = Math.max(alpha, 1e-4);
  return 1 / (nDotX + Math.sqrt(a * a * (1 - nDotX * nDotX) + nDotX * nDotX));
}

/** GGX geometric term (Smith) for direct lighting. */
export function ggxGeometric(
  nDotV: number,
  nDotL: number,
  alpha: number,
): number {
  return (
    ggxSmithG1(Math.max(nDotV, 0), alpha) *
    ggxSmithG1(Math.max(nDotL, 0), alpha)
  );
}

/** Schlick Fresnel. F0 is the reflectance at normal incidence. */
export function schlickFresnel(f0: number, vDotH: number): number {
  return f0 + (1 - f0) * (1 - Math.max(0, Math.min(1, vDotH))) ** 5;
}

/** Dot product of two Vec3s. */
export function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (len === 0) return [0, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

/** A direct light: direction toward the source, colour, intensity. */
export interface DirectLight {
  /** Direction *from* the surface *toward* the light source. */
  direction: Vec3;
  /** Linear-space irradiance colour (already includes intensity). */
  color: Vec3;
}

/**
 * Direct GGX lighting for one light. All vectors are normalised
 * internally; `normal` and `viewDir` are in the same space (world).
 * Returns linear HDR radiance, before tonemapping.
 */
export function directLight(
  normal: Vec3,
  viewDir: Vec3,
  light: DirectLight,
  params: PBRParams,
): Vec3 {
  validatePBRParams(params);
  const n = normalize3(normal);
  const v = normalize3(viewDir);
  const l = normalize3(light.direction);
  const nDotL = dot3(n, l);
  if (nDotL <= 0) return [0, 0, 0];
  const nDotV = Math.max(0, dot3(n, v));
  const h: Vec3 = normalize3([v[0] + l[0], v[1] + l[1], v[2] + l[2]]);
  const nDotH = Math.max(0, dot3(n, h));
  const vDotH = Math.max(0, dot3(v, h));

  const alpha = Math.max(params.roughness * params.roughness, 1e-4);
  const f0: Vec3 = [
    params.albedo[0] * params.metalness + 0.04 * (1 - params.metalness),
    params.albedo[1] * params.metalness + 0.04 * (1 - params.metalness),
    params.albedo[2] * params.metalness + 0.04 * (1 - params.metalness),
  ];
  const f: Vec3 = [
    schlickFresnel(f0[0], vDotH),
    schlickFresnel(f0[1], vDotH),
    schlickFresnel(f0[2], vDotH),
  ];
  const d = ggxDistribution(nDotH, alpha);
  const g = ggxGeometric(nDotV, nDotL, alpha);
  const denom = Math.max(4 * nDotV * nDotL, 1e-6);
  const ao = params.ao ?? 1;

  const out: MutableVec3Out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const diffuse = (1 - params.metalness) * (params.albedo[c]! / Math.PI);
    const specular = (d * g * f[c]!) / denom;
    out[c] = ao * (diffuse + specular) * light.color[c]! * nDotL;
  }
  return out;
}

type MutableVec3Out = [number, number, number];

/** Colour target format: HDR float or 8-bit sRGB. */
export type ColorTargetFormat = "rgba16float" | "rgba8unorm";

/** Chosen colour target format plus whether tonemap is baked in. */
export interface ColorTargetDecision {
  format: ColorTargetFormat;
  /** HDR float target: shader outputs linear HDR, tonemap at display. */
  hdr: boolean;
  /** rgba8unorm: tonemap + sRGB encode baked into the fragment shader. */
  tonemapInShader: boolean;
  /** WebGL2 float targets need EXT_color_buffer_float. */
  requiresColorBufferFloat: boolean;
}

/**
 * HDR target decision from #2 probe flags (issue #41 acceptance):
 * rgba16float (WebGPU) / float render target where supported (WebGL2),
 * rgba8unorm fallback with tonemap baked into the shader.
 */
export function resolveColorTarget(opts: {
  backend: "webgpu" | "webgl2";
  hdr: boolean;
}): ColorTargetDecision {
  if (opts.hdr) {
    return {
      format: "rgba16float",
      hdr: true,
      tonemapInShader: false,
      requiresColorBufferFloat: opts.backend === "webgl2",
    };
  }
  return {
    format: "rgba8unorm",
    hdr: false,
    tonemapInShader: true,
    requiresColorBufferFloat: false,
  };
}
