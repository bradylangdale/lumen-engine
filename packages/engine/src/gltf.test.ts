import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import fixture from "../fixtures/pbr-quad.gltf?raw";
import suzanneFixture from "../fixtures/suzanne.gltf?raw";
import {
  decodeBaseColor,
  importGltf,
  parseGltfJson,
  srgbChannelToLinear,
} from "./gltf";

describe("importGltf fixture (packages/engine/fixtures/pbr-quad.gltf)", () => {
  const imported = importGltf(fixture as string);

  it("parses the committed fixture as glTF 2.0", () => {
    expect(parseGltfJson(fixture as string).asset.version).toBe("2.0");
  });

  it("decodes the embedded base64 buffer into 4 vertices / 2 triangles", () => {
    expect(imported.geometry.vertexCount).toBe(4);
    expect(imported.geometry.triangleCount).toBe(2);
    expect(imported.geometry.positions.length).toBe(12);
    expect(imported.geometry.indices).toEqual(
      new Uint32Array([0, 1, 2, 0, 2, 3]),
    );
    expect(imported.geometry.positions[0]).toBe(-1);
    expect(imported.geometry.positions[3]).toBe(1);
  });

  it("returns face normals from the NORMAL accessor", () => {
    for (let v = 0; v < 4; v++) {
      expect(imported.geometry.normals[v * 3 + 2]).toBe(1);
    }
  });

  it("reads the PBR material factors (baseColor, metalness, roughness)", () => {
    expect(imported.material.baseColorFactor).toEqual([0.8, 0.2, 0.2, 1]);
    expect(imported.material.metallicFactor).toBe(0.9);
    expect(imported.material.roughnessFactor).toBe(0.3);
    expect(imported.material.alphaMode).toBe("OPAQUE");
    expect(imported.material.doubleSided).toBe(false);
  });

  it("reports mesh name and identity node transform", () => {
    expect(imported.name).toBe("pbr-quad");
    expect(imported.transform.position).toEqual([0, 0, 0]);
    expect(imported.transform.rotation).toEqual([0, 0, 0, 1]);
    expect(imported.transform.scale).toEqual([1, 1, 1]);
  });
});

describe("importGltf Suzanne fixture (#46 demo monkey)", () => {
  const bin = readFileSync(new URL("../fixtures/Suzanne.bin", import.meta.url));
  const imported = importGltf(suzanneFixture as string, { 0: bin.buffer });

  it("loads the Blender monkey from an external .bin buffer", () => {
    expect(imported.name).toBe("Suzanne");
    expect(imported.geometry.vertexCount).toBe(11808);
    expect(imported.geometry.triangleCount).toBe(3936);
    expect(imported.geometry.indices.length).toBe(11808);
    expect(imported.geometry.positions.length).toBe(11808 * 3);
    expect(imported.geometry.normals.length).toBe(11808 * 3);
  });

  it("falls back to spec-default factors (texture-only material)", () => {
    expect(imported.material.baseColorFactor).toEqual([1, 1, 1, 1]);
    expect(imported.material.metallicFactor).toBe(1);
    expect(imported.material.roughnessFactor).toBe(1);
  });
});

describe("importGltf error handling", () => {
  it("rejects non-2.0 assets and invalid JSON", () => {
    expect(() => parseGltfJson('{"asset":{"version":"1.0"}}')).toThrow(/2\.0/);
    expect(() => parseGltfJson("not json")).toThrow(/invalid JSON/);
  });

  it("rejects a document with no mesh-bearing node", () => {
    const doc = JSON.stringify({
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{}],
    });
    expect(() => importGltf(doc)).toThrow(/no node with a mesh/);
  });
});

/** Build a minimal inline glTF with a caller-supplied binary buffer. */
function inlineDoc(opts: {
  positions: number[];
  normals?: number[];
  indices?: number[];
  indexType?: 5123 | 5125;
  material?: Record<string, unknown>;
}): { text: string; buffer: ArrayBuffer } {
  const parts: ArrayBuffer[] = [];
  const posBytes = new Uint8Array(
    Float32Array.from(opts.positions).buffer as ArrayBuffer,
  );
  parts.push(posBytes.buffer);
  let offset = posBytes.byteLength;
  const views: Record<string, number> = {};
  const accessors: Record<string, unknown>[] = [];
  views.POSITION = accessors.length;
  accessors.push({
    bufferView: 0,
    byteOffset: 0,
    componentType: 5126,
    count: opts.positions.length / 3,
    type: "VEC3",
  });
  const normalOffset = offset;
  if (opts.normals) {
    const n = new Uint8Array(
      Float32Array.from(opts.normals).buffer as ArrayBuffer,
    );
    parts.push(n.buffer);
    offset += n.byteLength;
    views.NORMAL = accessors.length;
    accessors.push({
      bufferView: 1,
      byteOffset: 0,
      componentType: 5126,
      count: opts.normals.length / 3,
      type: "VEC3",
    });
  }
  let indexView: number | undefined;
  if (opts.indices) {
    const type = opts.indexType ?? 5123;
    const arr =
      type === 5123
        ? new Uint16Array(opts.indices)
        : new Uint32Array(opts.indices);
    parts.push(arr.buffer);
    indexView = 2 + (opts.normals ? 0 : -1) + 1;
    // bufferView index: 0=positions, 1=normals (if any), last=indices
    const bufferViewIndex = opts.normals ? 2 : 1;
    accessors.push({
      bufferView: bufferViewIndex,
      byteOffset: 0,
      componentType: type,
      count: opts.indices.length,
      type: "SCALAR",
    });
    void indexView;
    void normalOffset;
  }
  const bufferViews: Record<string, unknown>[] = [
    { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength },
  ];
  if (opts.normals) {
    const nLen = opts.normals.length * 4;
    bufferViews.push({
      buffer: 0,
      byteOffset: posBytes.byteLength,
      byteLength: nLen,
    });
  }
  if (opts.indices) {
    const idxLen =
      opts.indices.length * ((opts.indexType ?? 5123) === 5123 ? 2 : 4);
    const idxOffset =
      posBytes.byteLength + (opts.normals ? opts.normals.length * 4 : 0);
    bufferViews.push({ buffer: 0, byteOffset: idxOffset, byteLength: idxLen });
  }
  const blob = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let cursor = 0;
  for (const p of parts) {
    blob.set(new Uint8Array(p), cursor);
    cursor += p.byteLength;
  }
  const primitive: Record<string, unknown> = { attributes: views };
  if (opts.indices) primitive.indices = accessors.length - 1;
  if (opts.material) primitive.material = 0;
  const doc: Record<string, unknown> = {
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [primitive] }],
    buffers: [{ byteLength: blob.byteLength }],
    bufferViews,
    accessors,
  };
  if (opts.material) doc.materials = [opts.material];
  return { text: JSON.stringify(doc), buffer: blob.buffer };
}

describe("importGltf with supplied buffers", () => {
  const triPositions = [0, 0, 0, 1, 0, 0, 0, 1, 0];

  it("imports a non-indexed triangle and computes flat normals", () => {
    const { text, buffer } = inlineDoc({ positions: triPositions });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.geometry.vertexCount).toBe(3);
    expect(imported.geometry.triangleCount).toBe(1);
    expect(imported.geometry.indices).toEqual(new Uint32Array([0, 1, 2]));
    // CCW triangle in XY plane -> +Z face normal.
    expect(imported.geometry.normals[2]).toBeCloseTo(1);
  });

  it("defaults material factors per spec when no material is referenced", () => {
    const { text, buffer } = inlineDoc({ positions: triPositions });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.material.baseColorFactor).toEqual([1, 1, 1, 1]);
    expect(imported.material.metallicFactor).toBe(1);
    expect(imported.material.roughnessFactor).toBe(1);
  });

  it("reads uint32 indices", () => {
    const { text, buffer } = inlineDoc({
      positions: [...triPositions, 1, 1, 0],
      indices: [0, 1, 2, 0, 2, 3],
      indexType: 5125,
    });
    const imported = importGltf(text, { 0: buffer });
    expect(imported.geometry.triangleCount).toBe(2);
    expect(imported.geometry.indices).toEqual(
      new Uint32Array([0, 1, 2, 0, 2, 3]),
    );
  });
});

describe("decodeBaseColor / srgbChannelToLinear", () => {
  it("decodes sRGB to linear (0 -> 0, 1 -> 1, 0.5 above the linear value)", () => {
    expect(srgbChannelToLinear(0)).toBe(0);
    expect(srgbChannelToLinear(1)).toBeCloseTo(1);
    expect(srgbChannelToLinear(0.5)).toBeCloseTo(0.214, 3);
  });

  it("converts the fixture red factor to linear RGB", () => {
    const linear = decodeBaseColor([0.8, 0.2, 0.2, 1]);
    expect(linear[0]).toBeCloseTo(0.6, 1);
    expect(linear[1]).toBeCloseTo(0.033, 3);
    expect(linear[2]).toBeCloseTo(0.033, 3);
  });
});
