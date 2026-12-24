/**
 * M1-8 smoke demo scene (issue #46): one primitive PBR box plus the
 * glTF fixture mesh (#40), lit through the forward+ renderer (#43)
 * and viewed through the orbit camera (#45). Headless-verifiable:
 * `createSmokeScene()` registers both renderables on any
 * `ForwardPlusRenderer`; callers drive frames with
 * `renderFrame(viewProj)` from `OrbitCamera` and read draw-call /
 * fps counters via `getStats()` / `installDebugGlobals()`.
 */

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
