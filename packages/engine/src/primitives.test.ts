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

  it("winds every triangle CCW from outside: cross product aligns with stored normal (#116)", () => {
    // Per-face check: for each of the 12 triangles, the geometric
    // normal (v1-v0) x (v2-v0) must point along the face's stored
    // normal (dot > 0). Catches the +Y/-Y faces that were wound
    // opposite their normals (dot -4 at unit extents).
    const pos = (i: number) => [
      box.positions[i * 3]!,
      box.positions[i * 3 + 1]!,
      box.positions[i * 3 + 2]!,
    ];
    const nor = (i: number) => [
      box.normals[i * 3]!,
      box.normals[i * 3 + 1]!,
      box.normals[i * 3 + 2]!,
    ];
    const cross = (a: number[], b: number[]) => [
      a[1]! * b[2]! - a[2]! * b[1]!,
      a[2]! * b[0]! - a[0]! * b[2]!,
      a[0]! * b[1]! - a[1]! * b[0]!,
    ];
    const sub = (a: number[], b: number[]) => [
      a[0]! - b[0]!,
      a[1]! - b[1]!,
      a[2]! - b[2]!,
    ];
    const facesSeen = new Set<string>();
    for (let t = 0; t < box.triangleCount; t++) {
      const [i0, i1, i2] = [
        box.indices[t * 3]!,
        box.indices[t * 3 + 1]!,
        box.indices[t * 3 + 2]!,
      ] as [number, number, number];
      const cr = cross(sub(pos(i1), pos(i0)), sub(pos(i2), pos(i0)));
      const n = nor(i0);
      expect(cr[0]! * n[0]! + cr[1]! * n[1]! + cr[2]! * n[2]!).toBeGreaterThan(
        0,
      );
      facesSeen.add(n.join(","));
    }
    expect(facesSeen.size).toBe(6);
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
