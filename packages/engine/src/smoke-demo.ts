/**
 * M1-8 smoke demo scene (issue #46): one primitive PBR box plus the
 * glTF fixture mesh (#40), lit through the forward+ renderer (#43)
 * and viewed through the orbit camera (#45). Headless-verifiable:
 * `createSmokeScene()` registers both renderables on any
 * `ForwardPlusRenderer`; callers drive frames with
 * `renderFrame(viewProj)` from `OrbitCamera` and read draw-call /
 * fps counters via `getStats()` / `installDebugGlobals()`. The
 * integrated M1 scene additionally wires clustered lights (#44/#61,
 * via `smokeDemoLights()` + `RendererOptions.lights`) and the cached
 * HDR env precompute (#42, via `createSmokeEnv()`).
 */

import { clusterDemoLights, type PointLight } from "./clusters";
import type { EnvCache, EquirectSource, PrefilteredEnv } from "./env";
import { decodeBaseColor, importGltf } from "./gltf";
import { Node } from "./node";
import type { PBRParams } from "./pbr";
import { createBoxGeometry } from "./primitives";
import type { ForwardPlusRenderer } from "./renderer";

/** Position of the glTF quad relative to the primitive box. */
export const SMOKE_QUAD_OFFSET: readonly [number, number, number] = [1.6, 0, 0];

/**
 * Register the M1 smoke scene on `renderer`: a unit PBR box at the
 * origin and the imported glTF quad offset beside it. Returns the
 * renderable names (stable for stats / diagnostics).
 */
export function createSmokeScene(
  renderer: ForwardPlusRenderer,
  gltfJson: string,
): string[] {
  const box = new Node("smoke-box");
  renderer.add({
    node: box,
    geometry: createBoxGeometry(1, 1, 1),
    material: {
      albedo: [0.8, 0.2, 0.2],
      metalness: 0.9,
      roughness: 0.4,
    } satisfies PBRParams,
  });

  const imported = importGltf(gltfJson);
  const quad = new Node(imported.name);
  quad.setPosition(SMOKE_QUAD_OFFSET);
  renderer.add({
    node: quad,
    geometry: imported.geometry,
    material: {
      albedo: decodeBaseColor(imported.material.baseColorFactor),
      metalness: imported.material.metallicFactor,
      roughness: imported.material.roughnessFactor,
    } satisfies PBRParams,
  });

  return ["smoke-box", imported.name];
}

/**
 * Demo lights for the integrated smoke scene (#46): the #44/#61
 * `clusterDemoLights()` set — eight view-space point lights at three
 * depths, >1 cluster's worth on both backends. Pass to
 * `ForwardPlusRenderer` via `RendererOptions.lights` (lights are a
 * constructor option, not `add()`-ed, so the smoke scene itself is
 * unchanged). Re-exported here so callers take scene + lights from
 * one place.
 */
export function smokeDemoLights(): PointLight[] {
  return clusterDemoLights();
}

/** Uniform linear radiance 1.0, 4x2 equirect — a tiny smoke env source. */
export function smokeEnvSource(): EquirectSource {
  return {
    data: new Float32Array(4 * 2 * 3).fill(1),
    width: 4,
    height: 2,
  };
}

/**
 * Prefiltered env for the smoke scene (#42), cached per scene in
 * `cache`. Second call with the same cache returns the same env
 * without re-prefiltering; `cache.disposeForScene(sceneId)` releases
 * it on scene change. Base resolution / samples are deliberately
 * small (4 / 4): this proves the cache + metal-vs-dielectric feed
 * headlessly, it is not a visual-quality env.
 */
export function createSmokeEnv(
  cache: EnvCache,
  sceneId = "smoke",
): PrefilteredEnv {
  return cache.get(
    "smoke-uniform-env",
    smokeEnvSource(),
    {
      baseResolution: 4,
      samples: 4,
    },
    sceneId,
  );
}
