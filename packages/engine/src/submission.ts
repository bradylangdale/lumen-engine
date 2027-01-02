/**
 * GPU submission layer (#204): the real dual-lane scene renderer.
 *
 * Architecture principle (Brady, 2026-12-27): demos must demo the
 * engine. Before this module the engine stopped at capability/buffer
 * bookkeeping (`device.ts`) and frame planning (`renderer.ts`
 * `planFrame()`); the actual GPU submission lived inside each demo
 * page, so every demo hand-rolled both lanes (or shipped one lane).
 *
 * `createEngineRenderer(canvas)` is the whole contract a demo needs:
 * WebGPU-preferred with WebGL2 fallback (`?api=` override honoured by
 * the caller passing `api`), then `render(scene)` per frame with
 * meshes + a point light / SH2 probe + camera matrices. Lane
 * selection, pipelines, buffers, depth, and pixel readback are the
 * engine's job, not the demo's.
 *
 * Demos are plain static pages with no bundler, so this file is also
 * transpiled verbatim to `apps/web/engine.js` by
 * `scripts/build-engine-web.mjs` (generated artifact, sync-checked —
 * never hand-edit the JS twin).
 */

import {
  generateMipChain,
  resolveTexture,
  type SubmissionTexture,
} from "./textures";

export type { SubmissionTexture } from "./textures";

import type { ClusterGrid, SubmissionClusterLight } from "./clusters";
import { mat4LookAt, mat4Multiply, mat4Perspective } from "./math";
import type { SDFField } from "./sdf";
import {
  IDENTITY,
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packSubmissionUniforms,
  resolveAlphaMode,
  resolvePointShadow,
} from "./submission-uniforms";
import { hashFloats, type PoolStats, UniformPool } from "./uniform-pool";

export {
  POINT_SHADOW_FACES,
  packPointShadowUniforms,
  pointShadowFaceVPs,
  shadowCasters,
  shadowDrawCalls,
  shadowPlan,
} from "./submission-shadow";
export {
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packSubmissionUniforms,
  type ResolvedPointShadow,
  resolveAlphaMode,
  resolvePointShadow,
  SUBMISSION_UNIFORM_FLOATS,
} from "./submission-uniforms";
export { hashFloats, type PoolStats, UniformPool } from "./uniform-pool";

/** Render backend actually in use. */
export type SubmissionBackend = "webgpu" | "webgl2";

/** Interleaved-ready mesh geometry: position/normal/colour + indices. */
export interface SubmissionGeometry {
  /** Interleaved vertex data, 9 floats per vertex (pos3, normal3, colour3). */
  data: Float32Array;
  /** Triangle indices (or line-segment indices for `lines` meshes). */
  indices: Uint16Array | Uint32Array;
  /** Per-vertex UVs, 2 floats per vertex (#260). Separate buffer;
   *  present together with `tangents` for textured meshes. */
  uvs?: Float32Array;
  /** Per-vertex tangents, 4 floats per vertex [x, y, z, w] (#260).
   *  When absent but `uvs` present, a zero buffer is bound and the
   *  normal map uses a normal-derived tangent frame fallback. */
  tangents?: Float32Array;
}

/** One drawable mesh in a scene. */
export interface SubmissionMesh {
  /** Geometry to draw. */
  geometry: SubmissionGeometry;
  /** Column-major model matrix; identity when omitted. */
  model?: Float32Array;
  /** Base colour multiplier; white when omitted. */
  color?: readonly [number, number, number];
  /** Emissive colour added after lighting; black when omitted. */
  emissive?: readonly [number, number, number];
  /** Draw as line segments instead of triangles. */
  lines?: boolean;
  /**
   * Cast into the point-light shadow map (#250). Default true for
   * triangle meshes; `lines` meshes never cast. Set false for
   * light markers / emissive props that sit at the light.
   */
  castShadow?: boolean;
  /**
   * Receive point-light shadows (#250). Default true; set false
   * for debug overlays that must stay readable in shadow.
   */
  receiveShadow?: boolean;
  /** Geometry contents change every frame (debug lines); re-upload. */
  dynamic?: boolean;
  /** PBR material factors for `pbr` shading. */
  material?: SubmissionMaterial;
}

/** Per-mesh PBR factors (#46 smoke demo materials). */
export interface SubmissionMaterial {
  /** Metalness 0..1. */
  metalness: number;
  /** Roughness 0..1. */
  roughness: number;
  /** Use per-vertex colour as albedo instead of mesh colour. */
  useFaceColor?: boolean;
  /** Textured material slots (#260). Colour-space: baseColor and
   *  emissive are sRGB-decoded on upload; metallicRoughness, normal
   *  and occlusion stay linear. A missing map renders as a 1x1
   *  white fallback (never silently black). */
  textures?: {
    baseColor?: SubmissionTexture;
    metallicRoughness?: SubmissionTexture;
    normal?: SubmissionTexture;
    emissive?: SubmissionTexture;
    occlusion?: SubmissionTexture;
  };
  /** Normal-map strength scale (default 1). */
  normalScale?: number;
  /** Occlusion-map strength (default 1). */
  occlusionStrength?: number;
  /** glTF alphaMode (#261): OPAQUE (default, alpha ignored), MASK
   * (discard below alphaCutoff, depth-writing), BLEND (alpha
   * blend, no depth write, drawn after opaque meshes). */
  alphaMode?: "OPAQUE" | "MASK" | "BLEND";
  /** MASK cutoff threshold 0..1 (default 0.5). */
  alphaCutoff?: number;
  /** doubleSided: no face culling, both faces drawn. */
  doubleSided?: boolean;
}

/** Point light for the `lit` and `gi` shading modes. */
export interface SubmissionLight {
  /** World-space light position. */
  position: readonly [number, number, number];
  /** Light colour. */
  color: readonly [number, number, number];
  /** Light intensity multiplier. */
  intensity: number;
  /**
   * Point-light shadow mapping (#250): `true` for defaults, or an
   * options object. Opt-in — scenes without it render exactly as
   * before (no shadow passes, no extra draw calls). Applies to
   * the direct term of `lit` and `gi` (the GI probe term and
   * ambient stay unshadowed: probes already integrate occlusion).
   */
  shadow?: boolean | SubmissionPointShadow;
}

/**
 * Point-light cube shadow map options (#250).
 *
 * Design choice — cube map, not dual-paraboloid: the CSM path
 * already owns exactly the infrastructure a cube map needs (a
 * 6-layer depth array on WebGPU / six depth textures on WebGL2,
 * a depth-only pipeline, PCF4 sampling), and the modes are
 * disjoint (`combined`/`pbr` use CSM, `lit`/`gi` use the point
 * light), so the six cube faces reuse the CSM layers, bindings
 * and sampler units verbatim — zero new lane surface, identical
 * behaviour on both lanes. Dual-paraboloid would halve the depth
 * passes (2 vs 6) but needs vertex-distortion shaders, has seam
 * and tessellation artefacts on large triangles (demo floors /
 * Cornell walls are single quads — the worst case), and would be
 * a second shadow system to keep in parity. At demo scale
 * (<= ~10 casters) six depth passes are a handful of extra draw
 * calls; `mapSize` is the knob if fill ever matters.
 */
export interface SubmissionPointShadow {
  /** Cube face resolution; 512 when omitted. */
  mapSize?: number;
  /**
   * Depth bias in shadow-map depth units (0..1), subtracted from
   * the receiver depth before comparison. 0.0015 when omitted.
   * #304: this is a depth-space slack, not a world offset — with
   * near 0.05/far 30 the depth gradient at light-to-floor 3–4 is
   * ~0.005/unit, so 0.0015 is ~0.3 world units of slack. Sweeps
   * over bias 0–0.0015 and normalBias 0–0.02 move no contact
   * sample in scripts/shadow-contact-check.mjs: contact is
   * carried by the PCF texel sampling, not by bias. Keep the
   * default unless a demo's light-to-floor range changes.
   */
  bias?: number;
  /**
   * Normal bias in world units: the receiver position is pushed
   * along its normal before projecting into the shadow map,
   * which kills acne on grazing surfaces without peter-panning
   * contact shadows. 0.02 when omitted. #304: same scene-scale
   * assumption as `bias` — tuned at light-to-floor 3–4 with a
   * 512 cube; the contact-adjacency gate in
   * scripts/shadow-contact-check.mjs is the regression proof.
   */
  normalBias?: number;
  /** Shadow camera near plane; 0.05 when omitted. Keep as large
   *  as the scene allows — depth precision lives near the light. */
  near?: number;
  /** Shadow camera far plane; 30 when omitted. Receivers beyond
   *  it are lit (no shadow), never clamped into shadow. */
  far?: number;
}

/** Shading mode for a scene. */
export type SubmissionShading =
  "lit" | "unlit" | "sh2" | "ibl" | "combined" | "pbr" | "gi" | "merged";

/** Everything needed to submit one frame. */
export interface SubmissionScene {
  /** Meshes to draw, in order. */
  meshes: SubmissionMesh[];
  /** Column-major view-projection matrix. */
  viewProj: Float32Array;
  /** World-space camera position (specular). */
  cameraPosition: readonly [number, number, number];
  /** Clear colour RGBA. */
  clearColor?: readonly [number, number, number, number];
  /** Shading mode; `lit` when omitted. */
  shading?: SubmissionShading;
  /**
   * Scene-level tonemap flag (#356): bake the ACES + sRGB tail into
   * the fragment output for modes that do not already carry one
   * (`lit`, `unlit`, `sh2`, `ibl`, `gi`). `combined` (4), `pbr` (5)
   * and `merged` (7) keep their built-in ACES regardless; the flag is
   * ignored for them. False when omitted — linear output, as before.
   */
  tonemap?: boolean;
  /**
   * Scene exposure (#436): linear multiplier applied pre-ACES in
   * the modes with a baked filmic tail (`combined`, `pbr`,
   * `merged`) and in the scene-tonemap tail. 1 when omitted —
   * exact no-op, so existing scenes/goldens are unchanged.
   * Packed in the free slot 114 (`shadowParams2.z`).
   */
  exposure?: number;
  /** Point light for `lit`/`gi` modes (shadow opt-in, #250). */
  light?: SubmissionLight;
  /**
   * Clustered point lights (#418), WebGPU only: the renderer
   * dispatches count -> prefix -> fill compute passes before the
   * render pass and the fragment shader reads the resulting
   * buffers by screen cell + depth slice. WebGL2 ignores it (the
   * per-material `light` path applies). `view` is the column-major
   * world->view matrix matching the fragment's view-space varying.
   */
  clusters?: SubmissionClusters;
  /** Ambient term for `lit` mode. */
  ambient?: number;
  /** SH2 probe coefficients, 27 floats, for `sh2` mode. */
  shCoefficients?: Float32Array;
  /** Prefiltered env cubemap mip chain [level][face] RGBA, for `ibl`. */
  envChain?: Uint8Array[][];
  /** Surface roughness 0..1 for `ibl` LOD selection. */
  roughness?: number;
  /**
   * Tier 1 SSAO post pass (#145): WebGPU only — scene renders to
   * colour+depth textures, then a fullscreen AO pass reconstructs
   * view-space position from depth and modulates colour. WebGL2
   * (Tier 0) ignores it and renders flat, by design. Counts as
   * +1 draw call / +1 triangle when active.
   */
  ssao?: SubmissionSSAO;
  /** GTAO post pass (#314): both lanes, horizon integration. */
  gtao?: SubmissionGTAO;
  /**
   * Cascaded shadow maps (#144) for `combined` shading: engine
   * renders one depth pass per cascade, then the scene samples
   * PCF4 from the owning cascade. Counts +1 draw per cascade and
   * +scene triangles per cascade.
   */
  csm?: SubmissionCSM;
  /** Clustered point lights + env/fill for `pbr` shading (#44/#42). */
  pbr?: SubmissionPBR;
  /** Scene-capture GI probe grid for `gi` shading (#234). */
  gi?: SubmissionGI;
  /** Baked SDF soft shadow (#415), lit/gi direct term. */
  sdf?: SubmissionSDF;
}

/**
 * SDF soft shadow (#415): a baked field (sdf.ts bakeSDF) uploaded
 * as an r16float 3D texture on both lanes; the fragment shader
 * sphere-traces toward the point light (iq penumbra) and
 * multiplies the lit/gi direct term, augmenting the cube shadow
 * map (#250) — either or both may be on. Cached per field object;
 * bump `version` after re-baking into the same object.
 */
export interface SubmissionSDF {
  /** Baked field; origin/voxelSize/resolution define the volume. */
  field: SDFField;
  /** Penumbra softness k (smaller = harder); 8 when omitted. */
  softness?: number;
  /** March step budget per fragment; 32 when omitted (max 64). */
  maxSteps?: number;
  /** Normal offset in world units before marching; 0.05 default. */
  bias?: number;
  /** Shadow strength 0..1; 1 when omitted, 0 = exact no-op. */
  intensity?: number;
  /** Re-upload version for in-place re-bakes. */
  version?: number;
}

/**
 * Clustered point lights (#418): world-space lights + grid + the
 * world->view matrix the fragment shader uses for depth slices.
 */
export interface SubmissionClusters {
  lights: readonly SubmissionClusterLight[];
  grid: ClusterGrid;
  view: Float32Array;
}

/**
 * GI probe grid (#234 bake / dynamic relight, see gi.ts): direct
 * point light (`light`) plus trilinearly interpolated SH2 probe
 * irradiance. `coefficients` is probes x 27 floats, x-fastest;
 * the renderer packs it into a float data texture per grid object
 * and re-uploads whenever `version` changes (dynamic grids mutate
 * coefficients in place and bump `version` every relight; a static
 * bake leaves it absent and uploads once). Intensity 0 =
 * direct-only (the GI-off comparison).
 */
export interface SubmissionGI {
  /** Position of probe (0,0,0). */
  origin: readonly [number, number, number];
  /** Probe spacing per axis. */
  spacing: readonly [number, number, number];
  /** Probe counts per axis. */
  dims: readonly [number, number, number];
  /** dims.x*dims.y*dims.z probes x 27 SH2 floats. */
  coefficients: Float32Array;
  /** Probe visibility moments (#252 L1), probes x 9 floats:
   *  axis-bin mean distances [-x,+x,-y,+y,-z,+z] then axis-pair
   *  variances (x,y,z), packed into the GI texture alpha
   *  channels. Optional: absent = plain trilinear, no
   *  visibility weighting (hand-built grids keep working). */
  visibility?: Float32Array;
  /** GI intensity multiplier; 1 when omitted. */
  intensity?: number;
  /** Coefficient version: bump after mutating `coefficients` in
   *  place so the renderer re-uploads the data texture. */
  version?: number;
}

/** PBR scene lighting: point-light cluster, env, fill directional. */
export interface SubmissionPBR {
  /** Up to 8 point lights. */
  pointLights: {
    position: readonly [number, number, number];
    color: readonly [number, number, number];
  }[];
  /** Point-light cutoff radius. */
  lightRadius: number;
  /** Uniform HDR env radiance. */
  envRadiance: readonly [number, number, number];
  /** Fill directional light position (unshadowed). */
  fillPosition: readonly [number, number, number];
  /** Fill directional light colour. */
  fillColor: readonly [number, number, number];
}

/** Cascaded shadow map parameters (6 cascades, #144). */
export interface SubmissionCSM {
  /** World-space key light position. */
  keyPosition: readonly [number, number, number];
  /** Key light colour. */
  keyColor: readonly [number, number, number];
  /** Light view matrix (cascade selection depth). */
  shadowView: Float32Array;
  /** Cascade split depths, 7 entries (near..far). */
  splits: readonly number[];
  /** Per-cascade shadow view-projection matrices (6). */
  cascadeVPs: Float32Array[];
  /** Per-cascade depth bias (6). */
  cascadeBias: readonly number[];
  /**
   * Normal bias in world units: the receiver position is pushed
   * along its normal before projecting into the shadow map, which
   * keeps shadow edges attached to the caster's footprint (no
   * peter-panning) without inflating depth bias. 0.02 when omitted —
   * same default as the point-light shadow (#250).
   */
  normalBias?: number;
  /** Shadow map resolution; 512 when omitted. */
  resolution?: number;
  /** PCF texel step in UV; 1/1024 when omitted. */
  texel?: number;
}

/** GTAO post-pass parameters (#314): horizon integration, both
 *  lanes. No kernel — directions are golden-angle generated in
 *  the shader. `ssao` is the legacy alias: on WebGPU it drives
 *  the same GTAO pass (kernel ignored); on WebGL2 only `gtao`
 *  triggers the pass, `ssao` is ignored as before. */
export interface SubmissionGTAO {
  /** Inverse projection matrix (view-space reconstruction). */
  invProj: Float32Array;
  /** Projection matrix (sample re-projection). */
  proj: Float32Array;
  /** Sample radius in view units. */
  radius: number;
  /** World-space height bias above tangent plane (view units). */
  bias: number;
  /** AO intensity 0..1. */
  intensity: number;
  /** Multi-bounce correction from colour luminance (default true). */
  multiBounce?: boolean;
  /** Half-res AO buffer + bilateral upsample (default false). */
  halfRes?: boolean;
}

/** SSAO post-pass parameters (kernel from `ssaoKernel` helper).
 *  Legacy alias for SubmissionGTAO on WebGPU; kernel is ignored
 *  since the GTAO horizon pass replaced the kernel test (#314). */
export interface SubmissionSSAO extends SubmissionGTAO {
  /** Hemisphere kernel, 32 vec3 (96 floats), view-space oriented. */
  kernel?: Float32Array;
  /** View-space up vector the kernel was oriented on. */
  upView?: readonly [number, number, number];
}

/** Options for `createEngineRenderer`. */
export interface EngineRendererOptions {
  /** Force a lane; omitted = WebGPU-preferred with WebGL2 fallback. */
  api?: SubmissionBackend;
  /**
   * WebGPU only: draw to the canvas swapchain (default true), from
   * the first frame — a visitor must see the demo without anything
   * calling sample() first.
   */
  present?: boolean;
  /**
   * WebGPU only, explicit opt-in for sample-based gates: defer
   * presentation until the first sample() completes, because any
   * getCurrentTexture() call permanently breaks later mapAsync on
   * Dawn/SwiftShader. Demos enable this only via ?sample=1, which
   * gate scripts pass when they will read pixels back; the default
   * visitor path presents immediately.
   */
  deferPresentUntilSample?: boolean;
}

/**
 * Pixel readback result, RGBA rows top-to-bottom.
 *
 * Orientation contract (#408): `px` is row-major from the top of the
 * frame — row 0 is the top row, matching the presented canvas. Both
 * lanes honour it: WebGL2 `sample()` reverses the bottom-up
 * `readPixels` rows, and the WebGPU `frameTex` readback is already
 * top-down. Consumers must not flip rows again; a second flip makes
 * the capture upside down (the WebGL2 phone golden inherited exactly
 * that double flip).
 */
export interface SubmissionSample {
  /** Sample width in pixels. */
  w: number;
  /** Sample height in pixels. */
  h: number;
  /** RGBA bytes, row-major from the top (row 0 = top of frame). */
  px: number[];
}

/** The dual-lane scene renderer demos consume. */
export interface EngineRenderer {
  /** Lane actually in use. */
  readonly backend: SubmissionBackend;
  /** Canvas colour format in use (WebGPU preferred format; WebGL2: rgba8). */
  format: string;
  /** Frames successfully presented to the canvas. */
  readonly presentCount: number;
  /**
   * Submit one frame; returns total draw calls + triangles
   * (shadow/AO passes included), main-pass-only counts, and
   * whether it was presented to the canvas.
   */
  render(scene: SubmissionScene): {
    drawCalls: number;
    triangles: number;
    mainDrawCalls: number;
    mainTriangles: number;
    presented: boolean;
  };
  /** Backend info strings (version/vendor/renderer when known). */
  info(): {
    backend: SubmissionBackend;
    version?: string;
    vendor?: string;
    renderer?: string;
  };
  /** Read back the last rendered scene's pixels. */
  sample(): Promise<SubmissionSample>;
  /**
   * Release the deferPresentUntilSample gate without a successful
   * sample(): presentation resumes on the next render() even if the
   * proof sample() threw. WebGL2 always presents, so this is a no-op
   * there. A failed proof must not trap a deferred renderer drawing
   * forever to the offscreen frameTex with a blank canvas.
   */
  releasePresentGate(): void;
  /** Last backend error string, or null. */
  error(): string | null;
  /**
   * Uniform/bind-group pool accounting (#257): allocations in the
   * last frame, cumulative creations, cache hits/misses, entries
   * held. WebGL2 uploads uniforms immediately (no per-draw
   * buffers/bind groups) and reports zeros.
   */
  poolStats(): PoolStats;
}

/** Sentinel key for the shared 1x1 fallback texture in WebGPU caches. */
export const FALLBACK_TEX_KEY = { fallback: true };

import { AO_WGSL, GLSL_FRAG, GLSL_VERT, WGSL } from "./submission-shaders";

import { WebGL2Renderer } from "./submission-webgl2";
import { WebGPURenderer } from "./submission-webgpu";

/**
 * Create the engine renderer for a canvas: WebGPU-preferred with
 * WebGL2 fallback, or the forced lane when `options.api` is set
 * (gates use this; a forced lane that is unavailable throws instead
 * of silently falling back, so lane claims stay honest).
 */
export async function createEngineRenderer(
  canvas: any,
  options: EngineRendererOptions = {},
): Promise<EngineRenderer> {
  if (options.api === "webgl2") return new WebGL2Renderer(canvas);
  if (options.api === "webgpu")
    return WebGPURenderer.create(
      canvas,
      undefined,
      options.present ?? true,
      options.deferPresentUntilSample ?? false,
    );
  // Probe for an adapter before claiming the canvas: once a canvas
  // has a WebGPU context it can never vend a WebGL2 one, so fallback
  // must be decided before getContext('webgpu').
  const nav = (globalThis as any).navigator;
  const adapter = nav?.gpu
    ? await nav.gpu.requestAdapter().catch(() => null)
    : null;
  if (!adapter) return new WebGL2Renderer(canvas);
  return WebGPURenderer.create(
    canvas,
    adapter,
    options.present ?? true,
    options.deferPresentUntilSample ?? false,
  );
}

/**
 * WebGPU adapter probe (#93): adapter truth + error honesty.
 * requestAdapter() null is retried (cold-start GPU process), then
 * fails with an explicit reason. Moved from the M1 demo page into
 * the engine (#204) — demos must not hand-roll lane code.
 */
/**
 * WebGL2 availability probe (#418): throwaway canvas feature-detect
 * moved into the engine so demos don't hand-roll lane code (#204 gate).
 */
export function probeWebGL2(): { present: boolean; reason?: string } {
  try {
    const probe = document.createElement("canvas");
    return probe.getContext("webgl2")
      ? { present: true }
      : { present: false, reason: "getContext('webgl2') returned null" };
  } catch {
    return { present: false, reason: "getContext('webgl2') threw" };
  }
}

export async function probeWebGPU(): Promise<any> {
  const navigator: any = (globalThis as any).navigator;
  const GPUBufferUsage: any = (globalThis as any).GPUBufferUsage;
  const GPUMapMode: any = (globalThis as any).GPUMapMode;
  if (!("gpu" in navigator))
    return { present: false, reason: "navigator.gpu missing" };
  const powerPreference = "high-performance";
  let adapter = null;
  for (let attempt = 1; attempt <= 3 && !adapter; attempt++) {
    try {
      adapter = await navigator.gpu.requestAdapter({ powerPreference });
    } catch (e: any) {
      adapter = null;
    }
    if (!adapter && attempt < 3) await new Promise((r) => setTimeout(r, 250));
  }
  if (!adapter)
    return {
      present: false,
      powerPreference,
      reason: `requestAdapter() returned null after 3 attempts — cold-start GPU process, missing Vulkan loader/ICD, or missing --enable-unsafe-webgpu / --use-webgpu-adapter flags (not "no WebGPU")`,
    };
  const info = adapter.info ?? {};
  const summary = {
    present: true,
    powerPreference,
    vendor: info.vendor ?? null,
    device: info.device ?? null,
    architecture: info.architecture ?? null,
    isFallbackAdapter: adapter.isFallbackAdapter ?? null,
  };
  let device: any;
  try {
    device = await adapter.requestDevice();
  } catch (e: any) {
    return { ...summary, device: false, error: `requestDevice: ${e.message}` };
  }
  const errors = [];
  let lostReason = null;
  device.lost.then((info: any) => {
    lostReason = info.reason ?? "device lost";
  });
  device.addEventListener("uncaptured-error", (e: any) =>
    errors.push(`uncaptured-error: ${e.error.message}`),
  );
  device.pushErrorScope("validation");
  let buffer: any;
  try {
    buffer = device.createBuffer({
      size: 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buffer, 0, new Uint8Array([1, 2, 3, 4]));
  } catch (e: any) {
    errors.push(`setup: ${e.message}`);
  }
  const scopeError = await device.popErrorScope();
  if (scopeError) errors.push(`validation: ${scopeError.message}`);
  let readback = null;
  if (buffer && !errors.length) {
    try {
      await device.queue.onSubmittedWorkDone();
      await buffer.mapAsync(GPUMapMode.READ);
      readback = [...new Uint8Array(buffer.getMappedRange())];
      buffer.unmap();
    } catch (e: any) {
      errors.push(`readback: ${e.message}`);
    }
  }
  if (buffer) buffer.destroy();
  return { ...summary, device: true, errors, readback, deviceLost: lostReason };
}
/**
 * WebGPU shadow proof (#144): renders ground + occluder cube
 * through the engine WGSL shadow path into an offscreen target
 * (depth texture shadow pass, PCF4 sample on the ground), copies
 * back and counts shadowed/lit/cube pixels. Moved from the M1
 * demo page into the engine (#204).
 */

function boxPositions(h: number): { data: Float32Array; indices: Uint16Array } {
  const faces: [number[], number[][]][] = [
    [
      [0, 0, 1],
      [
        [-h, -h, h],
        [h, -h, h],
        [h, h, h],
        [-h, h, h],
      ],
    ],
    [
      [0, 0, -1],
      [
        [h, -h, -h],
        [-h, -h, -h],
        [-h, h, -h],
        [h, h, -h],
      ],
    ],
    [
      [1, 0, 0],
      [
        [h, -h, h],
        [h, -h, -h],
        [h, h, -h],
        [h, h, h],
      ],
    ],
    [
      [-1, 0, 0],
      [
        [-h, -h, -h],
        [-h, -h, h],
        [-h, h, h],
        [-h, h, -h],
      ],
    ],
    [
      [0, 1, 0],
      [
        [-h, h, h],
        [h, h, h],
        [h, h, -h],
        [-h, h, -h],
      ],
    ],
    [
      [0, -1, 0],
      // Perimeter order, CCW from below — same -Y fix as
      // scene-helpers cubeGeometry (non-perimeter order wound the
      // second triangle +Y, backface-culled from below).
      [
        [-h, -h, -h],
        [h, -h, -h],
        [h, -h, h],
        [-h, -h, h],
      ],
    ],
  ];
  const pos: number[] = [],
    idx: number[] = [];
  for (const [, corners] of faces) {
    const base = pos.length / 3;
    for (const c of corners) pos.push(...c);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { data: new Float32Array(pos), indices: new Uint16Array(idx) };
}
export async function webgpuShadowProof(): Promise<any> {
  const navigator: any = (globalThis as any).navigator;
  const GPUBufferUsage: any = (globalThis as any).GPUBufferUsage;
  const GPUMapMode: any = (globalThis as any).GPUMapMode;
  const GPUShaderStage: any = (globalThis as any).GPUShaderStage;
  const GPUTextureUsage: any = (globalThis as any).GPUTextureUsage;
  if (!("gpu" in navigator))
    return { present: false, reason: "navigator.gpu missing" };
  let adapter = null;
  for (let attempt = 1; attempt <= 3 && !adapter; attempt++) {
    try {
      adapter = await navigator.gpu.requestAdapter({
        powerPreference: "high-performance",
      });
    } catch (e: any) {
      adapter = null;
    }
    if (!adapter && attempt < 3) await new Promise((r) => setTimeout(r, 250));
  }
  if (!adapter)
    return {
      present: false,
      reason: "requestAdapter() returned null after 3 attempts",
    };
  const info = adapter.info ?? {};
  let device: any;
  try {
    device = await adapter.requestDevice();
  } catch (e: any) {
    return {
      present: true,
      device: false,
      error: `requestDevice: ${e.message}`,
    };
  }
  const errors = [];
  device.addEventListener("uncaptured-error", (e: any) =>
    errors.push(`uncaptured-error: ${e.error.message}`),
  );
  device.pushErrorScope("validation");
  try {
    const W = 256,
      H = 144,
      SHADOW_RES = 256;
    const orthoLocal = (
      l: number,
      r: number,
      b: number,
      t: number,
      n: number,
      f: number,
    ) => {
      const m = new Float32Array(16);
      m[0] = 2 / (r - l);
      m[5] = 2 / (t - b);
      m[10] = -2 / (f - n);
      m[12] = -(r + l) / (r - l);
      m[13] = -(t + b) / (t - b);
      m[14] = -(f + n) / (f - n);
      m[15] = 1;
      return m;
    };
    const identity = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    const translation = (x: number, y: number, z: number) => {
      const m = identity.slice();
      m[12] = x;
      m[13] = y;
      m[14] = z;
      return m;
    };
    const flipY = (m: any) => {
      const o = m.slice();
      for (const i of [1, 5, 9, 13]) o[i] = -o[i];
      return o;
    };
    const shadowVP = mat4Multiply(
      orthoLocal(-5, 5, -5, 5, 0.1, 20),
      mat4LookAt([4, 6, 4], [0, 0, 0], [0, 1, 0]),
    );
    const viewProj = flipY(
      mat4Multiply(
        mat4Perspective(Math.PI / 3, W / H, 0.1, 100),
        mat4LookAt([0, 4.5, 7], [0, 0, 0], [0, 1, 0]),
      ),
    );
    // Positions-only cube (cubeGeometry from shared.js is interleaved
    // pos+normal+faceColor, stride 9 — .data alias).
    const box = boxPositions(0.7);
    const cubePos = box.data;
    const groundPos = new Float32Array([
      -4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4,
    ]);
    const groundIdx = new Uint16Array([0, 2, 1, 0, 3, 2]);
    const mkBuf = (data: any, usage: any) =>
      device.createBuffer({
        size: data.byteLength,
        usage,
        mappedAtCreation: true,
      });
    const put = (buf: any, data: any) =>
      new Float32Array(buf.getMappedRange()).set(data);
    const cubeVB = mkBuf(
      cubePos,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    put(cubeVB, cubePos);
    cubeVB.unmap();
    const groundVB = mkBuf(
      groundPos,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    put(groundVB, groundPos);
    groundVB.unmap();
    const cubeIB = mkBuf(
      new Uint16Array(box.indices),
      GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    );
    new Uint8Array(cubeIB.getMappedRange()).set(
      new Uint8Array(new Uint16Array(box.indices).buffer),
    );
    cubeIB.unmap();
    const groundIB = mkBuf(
      groundIdx,
      GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    );
    new Uint8Array(groundIB.getMappedRange()).set(
      new Uint8Array(groundIdx.buffer),
    );
    groundIB.unmap();
    const uniformBuffer = (
      viewProjMat: any,
      shadowVPMat: any,
      model: any,
      isShadow: any,
    ) => {
      const data = new Float32Array(52); // padded to a multiple of 16 bytes
      data.set(viewProjMat, 0);
      data.set(shadowVPMat, 16);
      data.set(model, 32);
      data[48] = isShadow ? 1 : 0;
      const buf = device.createBuffer({
        size: 208,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      });
      new Float32Array(buf.getMappedRange()).set(data);
      buf.unmap();
      return buf;
    };
    const shadowUniforms = uniformBuffer(
      shadowVP,
      shadowVP,
      translation(0, 0.7, 0),
      true,
    );
    const groundUniforms = uniformBuffer(viewProj, shadowVP, identity, false);
    const cubeUniforms = uniformBuffer(
      viewProj,
      shadowVP,
      translation(0, 0.7, 0),
      false,
    );
    const vs = `
      struct Uniforms { viewProj: mat4x4f, shadowVP: mat4x4f, model: mat4x4f, isShadow: f32 };
      @group(0) @binding(0) var<uniform> u: Uniforms;
      struct VOut { @builtin(position) clipPos: vec4<f32>, @location(0) world: vec3<f32>, @location(1) shadowDepth: f32 };
      @vertex fn vs(@location(0) position: vec3<f32>) -> VOut {
        let w = (u.model * vec4<f32>(position, 1.0)).xyz;
        let sdRaw = (u.shadowVP * vec4<f32>(w, 1.0)).z;
        let sd = sdRaw * 0.5 + 0.5; // GL ortho z is [-1,1]; WebGPU clip z is [0,1]
        var clip = u.viewProj * vec4<f32>(w, 1.0);
        clip.z = mix(clip.z, clip.z * 0.5 + 0.5, u.isShadow);
        return VOut(clip, w, sd);
      }`;
    const depthFs = `
      struct VOut { @builtin(position) clipPos: vec4<f32>, @location(0) world: vec3<f32>, @location(1) shadowDepth: f32 };
      @fragment fn depthFS(v: VOut) -> @location(0) vec4<f32> { return vec4<f32>(v.shadowDepth, 0.0, 0.0, 1.0); }`;
    const groundFs = `
      struct Uniforms { viewProj: mat4x4f, shadowVP: mat4x4f, model: mat4x4f, isShadow: f32 };
      @group(0) @binding(0) var<uniform> u: Uniforms;
      @group(0) @binding(1) var shadowTex: texture_2d<f32>;
      @group(0) @binding(2) var shadowSampler: sampler;
      struct VOut { @builtin(position) clipPos: vec4<f32>, @location(0) world: vec3<f32>, @location(1) shadowDepth: f32 };
      @fragment fn groundFS(v: VOut) -> @location(0) vec4<f32> {
        let clip = (u.shadowVP * vec4<f32>(v.world, 1.0)).xyz;
        let uv = clip.xy * 0.5 + 0.5;
        var lit = 1.0;
        if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
          // textureLoad: sampling from non-uniform varying control flow is
          // not allowed for textureSample in WGSL; texel coords are exact.
          let base = vec2<i32>(vec2<f32>(uv * 256.0));
          var acc = 0.0;
          for (var k = 0; k < 4; k++) {
            let off = vec2<i32>(select(-1, 1, k % 2 == 1), select(-1, 1, k >= 2));
            let tc = clamp(base + off, vec2<i32>(0), vec2<i32>(255));
            let d = textureLoad(shadowTex, tc, 0).r;
            acc += select(1.0, 0.0, d < clip.z * 0.5 + 0.5 - 0.002);
          }
          lit = acc / 4.0;
        }
        let litCol = vec4<f32>(0.2, 0.8, 0.2, 1.0);
        let shadCol = vec4<f32>(0.05, 0.2, 0.05, 1.0);
        return mix(shadCol, litCol, lit);
      }`;
    const cubeFs = `@fragment fn cubeFS() -> @location(0) vec4<f32> { return vec4<f32>(0.9, 0.2, 0.2, 1.0); }`;
    const vertexState = {
      module: device.createShaderModule({ code: vs }),
      entryPoint: "vs",
      buffers: [
        {
          arrayStride: 12,
          attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }],
        },
      ],
    };
    const depthLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: {},
        },
      ],
    });
    const groundLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: {},
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    const depthPipeline = device.createRenderPipeline({
      label: "depth",
      layout: device.createPipelineLayout({ bindGroupLayouts: [depthLayout] }),
      vertex: vertexState,
      fragment: {
        module: device.createShaderModule({ code: depthFs }),
        entryPoint: "depthFS",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    const groundPipeline = device.createRenderPipeline({
      label: "ground",
      layout: device.createPipelineLayout({ bindGroupLayouts: [groundLayout] }),
      vertex: vertexState,
      fragment: {
        module: device.createShaderModule({ code: groundFs }),
        entryPoint: "groundFS",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    const cubePipeline = device.createRenderPipeline({
      label: "cube",
      layout: device.createPipelineLayout({ bindGroupLayouts: [depthLayout] }),
      vertex: vertexState,
      fragment: {
        module: device.createShaderModule({ code: cubeFs }),
        entryPoint: "cubeFS",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
    const shadowTex = device.createTexture({
      size: { width: SHADOW_RES, height: SHADOW_RES },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const target = device.createTexture({
      size: { width: W, height: H },
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const sampler = device.createSampler({
      magFilter: "nearest",
      minFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    const shadowGroup = device.createBindGroup({
      layout: depthLayout,
      entries: [{ binding: 0, resource: { buffer: shadowUniforms } }],
    });
    const groundGroup = device.createBindGroup({
      layout: groundLayout,
      entries: [
        { binding: 0, resource: { buffer: groundUniforms } },
        { binding: 1, resource: shadowTex.createView() },
        { binding: 2, resource: sampler },
      ],
    });
    const cubeGroup = device.createBindGroup({
      layout: depthLayout,
      entries: [{ binding: 0, resource: { buffer: cubeUniforms } }],
    });
    const enc = device.createCommandEncoder();
    const shadowPass = enc.beginRenderPass({
      label: "shadow",
      colorAttachments: [
        {
          view: shadowTex.createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: [1, 0, 0, 1],
        },
      ],
    });
    shadowPass.setPipeline(depthPipeline);
    shadowPass.setBindGroup(0, shadowGroup);
    shadowPass.setVertexBuffer(0, cubeVB);
    shadowPass.setIndexBuffer(cubeIB, "uint16");
    shadowPass.drawIndexed(36, 1, 0);
    shadowPass.end();
    const mainPass = enc.beginRenderPass({
      label: "main",
      colorAttachments: [
        {
          view: target.createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: [0, 0, 0, 1],
        },
      ],
    });
    mainPass.setPipeline(groundPipeline);
    mainPass.setBindGroup(0, groundGroup);
    mainPass.setVertexBuffer(0, groundVB);
    mainPass.setIndexBuffer(groundIB, "uint16");
    mainPass.drawIndexed(6, 1, 0);
    mainPass.setPipeline(cubePipeline);
    mainPass.setBindGroup(0, cubeGroup);
    mainPass.setVertexBuffer(0, cubeVB);
    mainPass.setIndexBuffer(cubeIB, "uint16");
    mainPass.drawIndexed(36, 1, 0);
    mainPass.end();
    const readback = device.createBuffer({
      size: W * H * 4,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    enc.copyTextureToBuffer(
      { texture: target, mipLevel: 0 },
      {
        buffer: readback,
        offset: 0,
        bytesPerRow: W * 4,
        rowsPerBlock: 1,
        rowsPerImage: H,
        dataLayout: {
          offset: 0,
          bytesPerRow: W * 4,
          rowsPerBlock: 1,
          rowsPerImage: H,
        },
      },
      { width: W, height: H },
    );
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readback.mapAsync(GPUMapMode.READ);
    const px = new Uint8Array(readback.getMappedRange());
    const near = (a: number, b: number, t: number) => Math.abs(a - b) <= t;
    let shadowed = 0,
      lit = 0,
      cubePx = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (
        near(px[i]!, 13, 3) &&
        near(px[i + 1]!, 51, 3) &&
        near(px[i + 2]!, 13, 3)
      )
        shadowed++;
      else if (
        near(px[i]!, 51, 3) &&
        near(px[i + 1]!, 204, 3) &&
        near(px[i + 2]!, 51, 3)
      )
        lit++;
      else if (
        near(px[i]!, 229, 3) &&
        near(px[i + 1]!, 51, 3) &&
        near(px[i + 2]!, 51, 3)
      )
        cubePx++;
    }
    readback.unmap();
    readback.destroy();
    const scopeError = await device.popErrorScope();
    if (scopeError) errors.push(`validation: ${scopeError.message}`);
    return {
      present: true,
      device: true,
      vendor: info.vendor ?? null,
      architecture: info.architecture ?? null,
      isFallbackAdapter: adapter.isFallbackAdapter ?? null,
      width: W,
      height: H,
      shadowedPixels: shadowed,
      litPixels: lit,
      cubePixels: cubePx,
      shadowedFraction: +(shadowed / (W * H)).toFixed(4),
      litFraction: +(lit / (W * H)).toFixed(4),
      errors,
    };
  } catch (e: any) {
    try {
      const se = await device.popErrorScope();
      if (se) errors.push(`validation: ${se.message}`);
    } catch (_) {}
    return { present: true, device: true, error: String(e), errors };
  }
}
