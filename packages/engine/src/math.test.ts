import { describe, expect, it } from "vitest";
import {
  mat4FromTRS,
  mat4Identity,
  mat4Multiply,
  mat4Perspective,
  mat4Rotation,
  mat4Translation,
  transformDirection,
  transformPoint,
} from "./math";

const EPS = 1e-5;

function near(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) < EPS;
}

function expectPoint(
  actual: readonly [number, number, number],
  expected: [number, number, number],
) {
  expect(near(actual[0], expected[0])).toBe(true);
  expect(near(actual[1], expected[1])).toBe(true);
  expect(near(actual[2], expected[2])).toBe(true);
}

describe("mat4", () => {
  it("identity leaves points unchanged", () => {
    expectPoint(transformPoint(mat4Identity(), [1, 2, 3]), [1, 2, 3]);
  });

  it("translation moves points", () => {
    expectPoint(
      transformPoint(mat4Translation([10, -2, 0]), [1, 1, 1]),
      [11, -1, 1],
    );
  });

  it("multiply applies the right operand first", () => {
    const t = mat4Translation([10, 0, 0]);
    const s = mat4FromTRS([0, 0, 0], [0, 0, 0], [2, 1, 1]);
    // Scale then translate: (1,0,0) -> (2,0,0) -> (12,0,0)
    expectPoint(transformPoint(mat4Multiply(t, s), [1, 0, 0]), [12, 0, 0]);
  });

  it("rotation about X by 90 degrees maps +Y to +Z", () => {
    expectPoint(
      transformPoint(mat4Rotation([Math.PI / 2, 0, 0]), [0, 1, 0]),
      [0, 0, 1],
    );
  });

  it("rotation about Y by 90 degrees maps +Z to +X", () => {
    expectPoint(
      transformPoint(mat4Rotation([0, Math.PI / 2, 0]), [0, 0, 1]),
      [1, 0, 0],
    );
  });

  it("rotation about Z by 90 degrees maps +X to +Y", () => {
    expectPoint(
      transformPoint(mat4Rotation([0, 0, Math.PI / 2]), [1, 0, 0]),
      [0, 1, 0],
    );
  });

  it("TRS applies scale before translation", () => {
    const m = mat4FromTRS([10, 0, 0], [0, 0, 0], [2, 2, 2]);
    expectPoint(transformPoint(m, [1, 1, 1]), [12, 2, 2]);
  });

  it("transformDirection ignores translation", () => {
    const m = mat4FromTRS([100, 0, 0], [0, 0, 0], [1, 1, 1]);
    expectPoint(transformDirection(m, [1, 0, 0]), [1, 0, 0]);
  });

  it("perspective rejects bad ranges", () => {
    expect(() => mat4Perspective(Math.PI / 2, 0, 0.1, 100)).toThrow(RangeError);
    expect(() => mat4Perspective(Math.PI / 2, 1, 100, 0.1)).toThrow(RangeError);
  });
});
