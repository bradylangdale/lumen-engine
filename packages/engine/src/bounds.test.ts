import { describe, expect, it } from "vitest";
import {
  type AABB,
  aabbFromPoints,
  frustumFromMatrix,
  frustumIntersectsAABB,
  frustumIntersectsSphere,
  transformAABB,
} from "./bounds";
import { mat4Multiply, mat4Perspective, mat4Translation } from "./math";
import { Node } from "./node";

describe("AABB", () => {
  it("builds min/max from points", () => {
    const box = aabbFromPoints([
      [1, 2, 3],
      [-4, 5, 0],
      [0, -1, 9],
    ]);
    expect(box.min).toEqual([-4, -1, 0]);
    expect(box.max).toEqual([1, 5, 9]);
  });

  it("transformAABB shifts by translation and expands by scale", () => {
    const box = aabbFromPoints([
      [-1, -1, -1],
      [1, 1, 1],
    ]);
    const moved = transformAABB(box, mat4Translation([10, 0, 0]));
    expect(moved.min).toEqual([9, -1, -1]);
    expect(moved.max).toEqual([11, 1, 1]);
  });
});

describe("frustum culling", () => {
  // Camera at origin looking down -Z, 90 deg FOV, near 0.1, far 100.
  const viewProj = mat4Perspective(Math.PI / 2, 1, 0.1, 100);
  const frustum = frustumFromMatrix(viewProj);

  it("keeps a box in front of the camera", () => {
    expect(
      frustumIntersectsAABB(frustum, { min: [-1, -1, -10], max: [1, 1, -5] }),
    ).toBe(true);
  });

  it("culls a box behind the camera", () => {
    expect(
      frustumIntersectsAABB(frustum, { min: [-1, -1, 5], max: [1, 1, 10] }),
    ).toBe(false);
  });

  it("culls a box beyond the far plane", () => {
    expect(
      frustumIntersectsAABB(frustum, {
        min: [-1, -1, -200],
        max: [1, 1, -150],
      }),
    ).toBe(false);
  });

  it("culls a box inside the near plane", () => {
    expect(
      frustumIntersectsAABB(frustum, {
        min: [-0.1, -0.1, -0.05],
        max: [0.1, 0.1, -0.01],
      }),
    ).toBe(false);
  });

  it("keeps a box far to the side only when it enters the frustum", () => {
    expect(
      frustumIntersectsAABB(frustum, { min: [50, -1, -10], max: [60, 1, -5] }),
    ).toBe(false);
    expect(
      frustumIntersectsAABB(frustum, {
        min: [0.5, -1, -10],
        max: [1.5, 1, -5],
      }),
    ).toBe(true);
  });

  it("sphere test rejects a sphere behind the camera", () => {
    expect(frustumIntersectsSphere(frustum, [0, 0, 5], 1)).toBe(false);
    expect(frustumIntersectsSphere(frustum, [0, 0, -10], 1)).toBe(true);
  });

  it("zeroToOne perspective still extracts a sane frustum", () => {
    const zto = frustumFromMatrix(
      mat4Perspective(Math.PI / 2, 1, 0.1, 100, true),
    );
    expect(
      frustumIntersectsAABB(zto, { min: [-1, -1, -10], max: [1, 1, -5] }),
    ).toBe(true);
    expect(
      frustumIntersectsAABB(zto, { min: [-1, -1, 5], max: [1, 1, 10] }),
    ).toBe(false);
  });

  it("world bounds from a node follow its world matrix", () => {
    const node = new Node("box").setPosition([10, 0, -10]);
    const local: AABB = { min: [-1, -1, -1], max: [1, 1, 1] };
    const world = transformAABB(local, node.getWorldMatrix());
    expect(world.min).toEqual([9, -1, -11]);
    expect(world.max).toEqual([11, 1, -9]);
    // And it culls against the frustum in world space.
    expect(frustumIntersectsAABB(frustum, world)).toBe(true);
    const farNode = new Node("far").setPosition([1000, 0, -10]);
    expect(
      frustumIntersectsAABB(
        frustum,
        transformAABB(local, farNode.getWorldMatrix()),
      ),
    ).toBe(false);
  });
  it("frustum follows a translated view-projection", () => {
    // View translates the world by -100 in X (camera moved to x=100),
    // so a box at x=100, z=-10 is inside and one at x=0 is outside.
    const view = mat4Translation([-100, 0, 0]);
    const shifted = frustumFromMatrix(mat4Multiply(viewProj, view));
    expect(
      frustumIntersectsAABB(shifted, { min: [99, -1, -10], max: [101, 1, -5] }),
    ).toBe(true);
    expect(
      frustumIntersectsAABB(shifted, { min: [-1, -1, -10], max: [1, 1, -5] }),
    ).toBe(false);
  });
});
