import { describe, expect, it } from "vitest";
import { createBoxGeometry, createPlaneGeometry } from "./primitives";

describe("createBoxGeometry", () => {
  const box = createBoxGeometry(2, 2, 2);

  it("produces 24 vertices and 12 triangles", () => {
    expect(box.vertexCount).toBe(24);
    expect(box.triangleCount).toBe(12);
    expect(box.positions.length).toBe(24 * 3);
    expect(box.normals.length).toBe(24 * 3);
    expect(box.uvs.length).toBe(24 * 2);
    expect(box.indices.length).toBe(36);
  });

  it("has unit outward normals, one distinct normal per face", () => {
    const faceNormals = new Set<string>();
    for (let v = 0; v < 24; v++) {
      const n = [
        box.normals[v * 3],
        box.normals[v * 3 + 1],
        box.normals[v * 3 + 2],
      ];
      expect(Math.hypot(n[0]!, n[1]!, n[2]!)).toBeCloseTo(1);
      faceNormals.add(n.join(","));
    }
    expect(faceNormals.size).toBe(6);
    expect([...faceNormals]).toContain("0,0,1");
    expect([...faceNormals]).toContain("1,0,0");
    expect([...faceNormals]).toContain("0,-1,0");
  });

  it("keeps positions inside the requested extents and UVs in 0..1", () => {
    for (let i = 0; i < box.positions.length; i += 3) {
      expect(Math.abs(box.positions[i]!)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.positions[i + 1]!)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.positions[i + 2]!)).toBeLessThanOrEqual(1);
    }
    for (const uv of box.uvs) {
      expect(uv).toBeGreaterThanOrEqual(0);
      expect(uv).toBeLessThanOrEqual(1);
    }
  });

  it("indexes within range and respects non-unit extents", () => {
    const wide = createBoxGeometry(4, 1, 2);
    expect(wide.vertexCount).toBe(24);
    for (let v = 0; v < 24; v++) {
      expect(Math.abs(wide.positions[v * 3]!)).toBeLessThanOrEqual(2);
      expect(Math.abs(wide.positions[v * 3 + 1]!)).toBeLessThanOrEqual(0.5);
    }
    for (const index of wide.indices) expect(index).toBeLessThan(24);
  });

  it("rejects non-positive extents", () => {
    expect(() => createBoxGeometry(0, 1, 1)).toThrow(RangeError);
    expect(() => createBoxGeometry(1, -1, 1)).toThrow(RangeError);
  });
});

describe("createPlaneGeometry", () => {
  const plane = createPlaneGeometry(2, 4);

  it("produces 4 vertices, 2 triangles, all facing +Z", () => {
    expect(plane.vertexCount).toBe(4);
    expect(plane.triangleCount).toBe(2);
    for (let v = 0; v < 4; v++) {
      expect([
        plane.normals[v * 3],
        plane.normals[v * 3 + 1],
        plane.normals[v * 3 + 2],
      ]).toEqual([0, 0, 1]);
      expect(plane.positions[v * 3 + 2]).toBe(0);
    }
  });

  it("spans the requested extents with UV 0..1", () => {
    expect(Math.max(...plane.positions.filter((_, i) => i % 3 === 0))).toBe(1);
    expect(Math.min(...plane.positions.filter((_, i) => i % 3 === 0))).toBe(-1);
    expect(Math.max(...plane.positions.filter((_, i) => i % 3 === 1))).toBe(2);
    expect(Math.min(...plane.positions.filter((_, i) => i % 3 === 1))).toBe(-2);
    expect([...plane.uvs].sort()).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
  });

  it("rejects non-positive extents", () => {
    expect(() => createPlaneGeometry(0, 1)).toThrow(RangeError);
  });
});
