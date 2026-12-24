import { describe, expect, it } from "vitest";
import { OrbitCamera, OrbitInput } from "./camera";
import { transformPoint } from "./math";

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

describe("OrbitCamera", () => {
  it("starts at default distance on the equator, +Z from target", () => {
    const cam = new OrbitCamera();
    expectPoint(cam.getPosition(), [0, 0, 5]);
  });

  it("view matrix maps the camera position to the origin and target to -Z", () => {
    const cam = new OrbitCamera({ distance: 3, azimuth: 1.2, polar: 1.1 });
    const view = cam.getViewMatrix();
    // Camera position is the view-space origin; the target lies straight
    // ahead on -Z at the orbit distance.
    expectPoint(transformPoint(view, cam.getPosition()), [0, 0, 0]);
    expectPoint(transformPoint(view, cam.target), [0, 0, -3]);
  });

  it("rotateBy moves the goal and clamps polar to the guards", () => {
    const cam = new OrbitCamera({ polar: Math.PI / 2 });
    cam.rotateBy(0.5, -Math.PI);
    expect(near(cam.goal.azimuth, 0.5)).toBe(true);
    expect(near(cam.goal.polar, cam.polarEpsilon)).toBe(true);
    cam.rotateBy(0, Math.PI);
    expect(near(cam.goal.polar, Math.PI - cam.polarEpsilon)).toBe(true);
  });

  it("dollyBy clamps distance to min/max", () => {
    const cam = new OrbitCamera({
      distance: 5,
      minDistance: 1,
      maxDistance: 10,
    });
    cam.dollyBy(100);
    expect(cam.goal.distance).toBe(10);
    cam.dollyBy(0.001);
    expect(cam.goal.distance).toBe(1);
    expect(() => cam.dollyBy(0)).toThrow(RangeError);
  });

  it("damping eases live state toward goal; zero damping locks step", () => {
    const damped = new OrbitCamera({ distance: 5, damping: 10 });
    damped.setDistance(10);
    expect(damped.state.distance).toBe(5);
    damped.update(0.1);
    expect(damped.state.distance).toBeGreaterThan(5);
    expect(damped.state.distance).toBeLessThan(10);
    damped.update(10);
    expect(near(damped.state.distance, 10)).toBe(true);

    const rigid = new OrbitCamera({ distance: 5 });
    rigid.setDistance(10);
    rigid.update(1);
    expect(rigid.state.distance).toBe(5);
    rigid.reset(10);
    expect(rigid.state.distance).toBe(10);
  });

  it("constructor rejects bad ranges and clamps initial distance", () => {
    expect(() => new OrbitCamera({ minDistance: 10, maxDistance: 10 })).toThrow(
      RangeError,
    );
    expect(() => new OrbitCamera({ near: 5, far: 5 })).toThrow(RangeError);
    const cam = new OrbitCamera({ distance: 999, maxDistance: 20 });
    expect(cam.state.distance).toBe(20);
  });

  it("projection matrix rejects bad aspect via math.ts guard", () => {
    const cam = new OrbitCamera();
    expect(() => cam.getProjectionMatrix(0)).toThrow(RangeError);
    expect(cam.getProjectionMatrix(16 / 9).length).toBe(16);
  });
});

describe("OrbitInput", () => {
  it("drag orbits by pixel delta scaled to radians", () => {
    const orbits: Array<[number, number]> = [];
    const input = new OrbitInput({ onOrbit: (a, p) => orbits.push([a, p]) });
    input.handlePointerDown({ pointerId: 1, clientX: 0, clientY: 0 });
    input.handlePointerMove({ pointerId: 1, clientX: 200, clientY: -100 });
    expect(orbits).toEqual([[1, -0.5]]);
    input.handlePointerUp({ pointerId: 1, clientX: 200, clientY: -100 });
  });

  it("two-pointer pinch dollies by distance ratio", () => {
    const dollies: number[] = [];
    const input = new OrbitInput({ onDolly: (f) => dollies.push(f) });
    input.handlePointerDown({ pointerId: 1, clientX: 0, clientY: 0 });
    input.handlePointerDown({ pointerId: 2, clientX: 100, clientY: 0 });
    input.handlePointerMove({ pointerId: 2, clientX: 50, clientY: 0 });
    expect(dollies).toEqual([2]);
  });

  it("wheel dollies exponentially and prevents default", () => {
    const dollies: number[] = [];
    let prevented = false;
    const input = new OrbitInput({ onDolly: (f) => dollies.push(f) });
    input.handleWheel({
      deltaY: 100,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    expect(near(dollies[0] ?? 0, Math.exp(0.1))).toBe(true);
  });

  it("reset keys fire onReset only for configured keys", () => {
    let resets = 0;
    const input = new OrbitInput({ onReset: () => resets++ });
    input.handleKeyDown({ key: "r" });
    input.handleKeyDown({ key: "x" });
    expect(resets).toBe(1);
  });

  it("attach/detach registers and removes all handlers", () => {
    const added: string[] = [];
    const removed: string[] = [];
    const target = {
      addEventListener: (type: string) => added.push(type),
      removeEventListener: (type: string) => removed.push(type),
    };
    const input = new OrbitInput();
    input.attach(target);
    expect(added.sort()).toEqual(
      [
        "keydown",
        "pointercancel",
        "pointerdown",
        "pointermove",
        "pointerup",
        "wheel",
      ].sort(),
    );
    input.detach();
    expect(removed.sort()).toEqual(added.sort());
  });
});
