/**
 * Minimal glTF 2.0 reader (issue #40 / M1-2): one mesh, one PBR
 * metallic-roughness material. Interchange proof beyond primitives
 * (docs/M1-CORE-SCOPE.md item 2) — a full loader is explicitly not day
 * one, and the demo-asset default is primitive-only until Brady answers
 * #47 (second textured model is the backlogged B option).
 *
 * Scope, deliberately narrow:
 * - `asset.version` must be "2.0".
 * - First scene (or the first node that carries a mesh), first mesh,
 *   first primitive. Deeper scene-graph traversal is #39's `Node`.
 * - Buffers: embedded `data:application/octet-stream;base64,...` URIs,
 *   or caller-supplied `ArrayBuffer`s by buffer index for `.bin` assets.
 * - POSITION / NORMAL: float32 VEC3 (componentType 5126), tightly packed
 *   or interleaved via `byteStride`. NORMAL is optional — face normals
 *   are computed flat when absent. TEXCOORD_0 float32 VEC2 is optional.
 * - Indices: optional, uint16 (5123) or uint32 (5125) SCALAR; sequential
 *   when absent.
 * - Material: `pbrMetallicRoughness` factors only (no texture maps —
 *   textured models are the backlogged B option). Defaults follow the
 *   spec: baseColorFactor [1,1,1,1], metallicFactor 1, roughnessFactor 1.
 *
 * Output is `GeometryData` (#39 primitives layout) plus a factor-space
 * material, so the result uploads through the M1-1 `RenderDevice` on
 * WebGPU and WebGL2 alike and feeds the M1-3 PBR pair once it lands
 * (see `decodeBaseColor` for the sRGB -> linear step).
 */

import type { Vec3 } from "./math";
import type { GeometryData } from "./primitives";

/** PBR material fields parsed from a glTF material. */
export interface GltfPBRMaterial {
  /** sRGB base colour factor, 4 channels [r, g, b, a] (spec default [1,1,1,1]). */
  baseColorFactor: [number, number, number, number];
  /** Metalness factor, 0..1 (spec default 1). */
  metallicFactor: number;
  /** Roughness factor, 0..1 (spec default 1). */
  roughnessFactor: number;
  /** `alphaMode` string, e.g. "OPAQUE" (spec default "OPAQUE"). */
  alphaMode: string;
  /** Whether both faces are drawn (spec default false). */
  doubleSided: boolean;
}

/** A glTF node's transform (position, rotation, scale). */
export interface GltfNodeTransform {
  /** Node `translation` (default [0,0,0]). */
  position: [number, number, number];
  /** Node `rotation` quaternion [x, y, z, w] (default identity). */
  rotation: [number, number, number, number];
  /** Node `scale` (default [1,1,1]). */
  scale: [number, number, number];
}

/** A mesh imported from glTF: geometry plus its PBR material. */
export interface ImportedGltfMesh {
  /** Geometry in the same layout `createBoxGeometry` returns. */
  geometry: GeometryData;
  /** The primitive's material (or spec defaults when none is referenced). */
  material: GltfPBRMaterial;
  /** Name of the mesh / node the primitive came from. */
  name: string;
  /** Transform of the node carrying the mesh, untouched (apply via `Node`). */
  transform: GltfNodeTransform;
}

/** Decode one sRGB channel to linear (IEC 61966-2-1, D65). */
export function srgbChannelToLinear(c: number): number {
  if (c <= 0.04045) return c / 12.92;
  return ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * sRGB baseColorFactor -> linear RGB `Vec3` for the M1-3 PBR pair.
 * Alpha is dropped: the CPU reference works in RGB, opacity stays in
 * `alphaMode` / the factor's alpha channel.
 */
export function decodeBaseColor(
  factor: readonly [number, number, number, number],
): Vec3 {
  return [
    srgbChannelToLinear(factor[0]),
    srgbChannelToLinear(factor[1]),
    srgbChannelToLinear(factor[2]),
  ];
}

/* ------------------------------------------------------------------ */
/* glTF JSON shape (only the fields this reader touches)               */
/* ------------------------------------------------------------------ */

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface GltfBuffer {
  uri?: string;
  byteLength: number;
}

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
}

interface GltfMesh {
  name?: string;
  primitives: GltfPrimitive[];
}

interface GltfNode {
  name?: string;
  mesh?: number;
  children?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}

interface GltfMaterial {
  name?: string;
  doubleSided?: boolean;
  alphaMode?: string;
  pbrMetallicRoughness?: {
    baseColorFactor?: number[];
    metallicFactor?: number;
    roughnessFactor?: number;
  };
}

interface GltfDocument {
  asset: { version?: string };
  scenes?: { nodes?: number[] }[];
  scene?: number;
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  materials?: GltfMaterial[];
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  accessors?: GltfAccessor[];
}

function fail(message: string): never {
  throw new Error(`gltf: ${message}`);
}

function asVec3(
  values: number[] | undefined,
  fallback: [number, number, number],
): [number, number, number] {
  if (!values || values.length < 3) return [...fallback];
  return [values[0]!, values[1]!, values[2]!];
}

function asQuat(
  values: number[] | undefined,
): [number, number, number, number] {
  if (!values || values.length < 4) return [0, 0, 0, 1];
  return [values[0]!, values[1]!, values[2]!, values[3]!];
}

/** Parse and validate the JSON header; returns the raw document. */
export function parseGltfJson(text: string): GltfDocument {
  let doc: GltfDocument;
  try {
    doc = JSON.parse(text) as GltfDocument;
  } catch (err) {
    fail(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (doc.asset?.version !== "2.0") {
    fail(
      `unsupported glTF version ${doc.asset?.version ?? "(missing)"} (need "2.0")`,
    );
  }
  return doc;
}

function decodeBase64Uri(uri: string): ArrayBuffer {
  const match = /^data:[^,]*;base64,(.*)$/.exec(uri);
  if (!match) fail(`buffer uri is not a base64 data URI: ${uri}`);
  const binary = globalThis.atob(match[1]!);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function resolveBuffers(
  doc: GltfDocument,
  externalBuffers: Record<number, ArrayBuffer>,
): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (let i = 0; i < (doc.buffers?.length ?? 0); i++) {
    const buf = doc.buffers![i]!;
    if (buf.uri !== undefined && buf.uri.startsWith("data:")) {
      out.push(decodeBase64Uri(buf.uri));
    } else if (externalBuffers[i] !== undefined) {
      out.push(externalBuffers[i]!);
    } else if (buf.uri !== undefined) {
      fail(
        `buffer ${i} uri ${buf.uri} is not a data URI and no ArrayBuffer was supplied`,
      );
    } else {
      fail(`buffer ${i} has no uri and no supplied ArrayBuffer`);
    }
  }
  return out;
}

function accessorView(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): {
  view: ArrayBuffer;
  start: number;
  stride: number;
  accessor: GltfAccessor;
} {
  const accessor = doc.accessors?.[accessorIndex];
  if (!accessor) fail(`accessor ${accessorIndex} not found`);
  if (accessor.bufferView === undefined) {
    fail(`accessor ${accessorIndex} has no bufferView (sparse not supported)`);
  }
  const bufferView = doc.bufferViews?.[accessor.bufferView];
  if (!bufferView) fail(`bufferView ${accessor.bufferView} not found`);
  const buffer = buffers[bufferView.buffer];
  if (!buffer) fail(`buffer ${bufferView.buffer} not resolved`);
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  return { view: buffer, start, stride: bufferView.byteStride ?? 0, accessor };
}

function readFloatVec3(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): Float32Array {
  const { view, start, stride, accessor } = accessorView(
    doc,
    buffers,
    accessorIndex,
  );
  if (accessor.componentType !== 5126) {
    fail(
      `accessor ${accessorIndex}: expected float32 (5126), got ${accessor.componentType}`,
    );
  }
  if (accessor.type !== "VEC3") {
    fail(`accessor ${accessorIndex}: expected VEC3, got ${accessor.type}`);
  }
  const step = stride > 0 ? stride : 12;
  const out = new Float32Array(accessor.count * 3);
  const src = new Float32Array(view);
  for (let i = 0; i < accessor.count; i++) {
    const byteOffset = start + i * step;
    if (byteOffset + 12 > view.byteLength) {
      fail(`accessor ${accessorIndex}: out of bounds at vertex ${i}`);
    }
    const base = byteOffset / 4;
    out[i * 3] = src[base]!;
    out[i * 3 + 1] = src[base + 1]!;
    out[i * 3 + 2] = src[base + 2]!;
  }
  return out;
}

function readFloatVec2(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): Float32Array {
  const { view, start, stride, accessor } = accessorView(
    doc,
    buffers,
    accessorIndex,
  );
  if (accessor.componentType !== 5126 || accessor.type !== "VEC2") {
    fail(
      `accessor ${accessorIndex}: expected float32 VEC2, got ${accessor.componentType}/${accessor.type}`,
    );
  }
  const step = stride > 0 ? stride : 8;
  const out = new Float32Array(accessor.count * 2);
  const src = new Float32Array(view);
  for (let i = 0; i < accessor.count; i++) {
    const byteOffset = start + i * step;
    if (byteOffset + 8 > view.byteLength) {
      fail(`accessor ${accessorIndex}: out of bounds at vertex ${i}`);
    }
    const base = byteOffset / 4;
    out[i * 2] = src[base]!;
    out[i * 2 + 1] = src[base + 1]!;
  }
  return out;
}

function readIndices(
  doc: GltfDocument,
  buffers: ArrayBuffer[],
  accessorIndex: number,
): Uint32Array {
  const { view, start, accessor } = accessorView(doc, buffers, accessorIndex);
  if (accessor.type !== "SCALAR") {
    fail(
      `indices accessor ${accessorIndex}: expected SCALAR, got ${accessor.type}`,
    );
  }
  const out = new Uint32Array(accessor.count);
  if (accessor.componentType === 5123) {
    const src = new Uint16Array(view);
    for (let i = 0; i < accessor.count; i++) {
      const byteOffset = start + i * 2;
      if (byteOffset + 2 > view.byteLength) {
        fail(`indices accessor ${accessorIndex}: out of bounds at index ${i}`);
      }
      out[i] = src[byteOffset / 2]!;
    }
  } else if (accessor.componentType === 5125) {
    const src = new Uint32Array(view);
    for (let i = 0; i < accessor.count; i++) {
      const byteOffset = start + i * 4;
      if (byteOffset + 4 > view.byteLength) {
        fail(`indices accessor ${accessorIndex}: out of bounds at index ${i}`);
      }
      out[i] = src[byteOffset / 4]!;
    }
  } else {
    fail(
      `indices accessor ${accessorIndex}: unsupported componentType ${accessor.componentType} (need 5123 or 5125)`,
    );
  }
  return out;
}

function computeFlatNormals(
  positions: Float32Array,
  indices: Uint32Array,
): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t]! * 3;
    const b = indices[t + 1]! * 3;
    const c = indices[t + 2]! * 3;
    const ab: [number, number, number] = [
      positions[b]! - positions[a]!,
      positions[b + 1]! - positions[a + 1]!,
      positions[b + 2]! - positions[a + 2]!,
    ];
    const ac: [number, number, number] = [
      positions[c]! - positions[a]!,
      positions[c + 1]! - positions[a + 1]!,
      positions[c + 2]! - positions[a + 2]!,
    ];
    const n: [number, number, number] = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const len = Math.hypot(n[0], n[1], n[2]);
    const unit: [number, number, number] =
      len > 0 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 0, 0];
    for (const idx of [a, b, c]) {
      normals[idx] = unit[0];
      normals[idx + 1] = unit[1];
      normals[idx + 2] = unit[2];
    }
  }
  return normals;
}

function materialFromDoc(
  doc: GltfDocument,
  index: number | undefined,
): GltfPBRMaterial {
  const def: GltfPBRMaterial = {
    baseColorFactor: [1, 1, 1, 1],
    metallicFactor: 1,
    roughnessFactor: 1,
    alphaMode: "OPAQUE",
    doubleSided: false,
  };
  if (index === undefined) return def;
  const mat = doc.materials?.[index];
  if (!mat) fail(`material ${index} not found`);
  const pbr = mat.pbrMetallicRoughness;
  const factor = pbr?.baseColorFactor;
  return {
    baseColorFactor:
      factor && factor.length >= 4
        ? [factor[0]!, factor[1]!, factor[2]!, factor[3]!]
        : def.baseColorFactor,
    metallicFactor: pbr?.metallicFactor ?? 1,
    roughnessFactor: pbr?.roughnessFactor ?? 1,
    alphaMode: mat.alphaMode ?? "OPAQUE",
    doubleSided: mat.doubleSided ?? false,
  };
}

function findFirstMeshNode(doc: GltfDocument): {
  node: GltfNode;
  meshIndex: number;
} {
  const rootIds: number[] = [];
  const sceneIndex = doc.scene ?? 0;
  const scene = doc.scenes?.[sceneIndex];
  if (scene?.nodes) rootIds.push(...scene.nodes);
  if (rootIds.length === 0 && doc.nodes) {
    doc.nodes.forEach((node, i) => {
      if (node.mesh !== undefined) rootIds.push(i);
    });
  }
  // Breadth-first from scene roots (children expanded in order).
  const queue = [...rootIds];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = doc.nodes?.[id];
    if (!node) continue;
    if (node.mesh !== undefined) return { node, meshIndex: node.mesh };
    if (node.children) queue.push(...node.children);
  }
  fail("no node with a mesh found in the scene");
}

/**
 * Import the first mesh / first primitive of a glTF 2.0 document.
 * `externalBuffers` supplies non-URI buffers by index (e.g. a `.bin`
 * file read with `fs` / `fetch`); embedded base64 buffers need none.
 */
export function importGltf(
  jsonText: string,
  externalBuffers: Record<number, ArrayBuffer> = {},
): ImportedGltfMesh {
  const doc = parseGltfJson(jsonText);
  const buffers = resolveBuffers(doc, externalBuffers);
  const { node, meshIndex } = findFirstMeshNode(doc);
  const mesh = doc.meshes?.[meshIndex];
  if (!mesh || mesh.primitives.length === 0) {
    fail(`mesh ${meshIndex} has no primitives`);
  }
  const primitive = mesh.primitives[0]!;
  const positionAccessor = primitive.attributes["POSITION"];
  if (positionAccessor === undefined)
    fail("primitive has no POSITION attribute");
  const positions = readFloatVec3(doc, buffers, positionAccessor);
  const vertexCount = positions.length / 3;

  let indices: Uint32Array;
  if (primitive.indices !== undefined) {
    indices = readIndices(doc, buffers, primitive.indices);
    if (indices.length % 3 !== 0) {
      fail(
        `indexed primitive has ${indices.length} indices (not a multiple of 3)`,
      );
    }
  } else {
    indices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = i;
    if (vertexCount % 3 !== 0) {
      fail(
        `non-indexed primitive has ${vertexCount} vertices (not a multiple of 3)`,
      );
    }
  }

  let normals: Float32Array;
  const normalAccessor = primitive.attributes["NORMAL"];
  if (normalAccessor !== undefined) {
    normals = readFloatVec3(doc, buffers, normalAccessor);
    if (normals.length !== positions.length) {
      fail("NORMAL count does not match POSITION count");
    }
  } else {
    normals = computeFlatNormals(positions, indices);
  }

  const uvAccessor = primitive.attributes["TEXCOORD_0"];
  const uvs =
    uvAccessor !== undefined
      ? readFloatVec2(doc, buffers, uvAccessor)
      : new Float32Array(vertexCount * 2);

  return {
    geometry: {
      positions,
      normals,
      uvs,
      indices,
      vertexCount,
      triangleCount: indices.length / 3,
    },
    material: materialFromDoc(doc, primitive.material),
    name: mesh.name ?? node.name ?? `mesh_${meshIndex}`,
    transform: {
      position: asVec3(node.translation, [0, 0, 0]),
      rotation: asQuat(node.rotation),
      scale: asVec3(node.scale, [1, 1, 1]),
    },
  };
}
