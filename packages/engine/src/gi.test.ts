import { describe, expect, it } from "vitest";
import type { GIBox } from "./gi";
import {
  bakeGIProbeGrid,
  createGIProbeGrid,
  packGIProbeTexture,
  sampleGIProbeGrid,
} from "./gi";

// Cornell box: room x[-2,2] y[0,3] z[-2,2], open front (+z),
// red left wall, green right wall, white elsewhere, two blocks.
const T = 0.1;
const white: [number, number, number] = [0.85, 0.85, 0.85];
const CORNELL_BOXES: GIBox[] = [
  { min: [-2 - T, -T, -2], max: [2 + T, 0, 2], albedo: white }, // floor
  { min: [-2 - T, 3, -2], max: [2 + T, 3 + T, 2], albedo: white }, // ceiling
  { min: [-2 - T, 0, -2 - T], max: [2 + T, 3, -2], albedo: white }, // back
  { min: [-2 - T, 0, -2], max: [-2, 3, 2], albedo: [0.75, 0.06, 0.06] }, // red
  { min: [2, 0, -2], max: [2 + T, 3, 2], albedo: [0.06, 0.65, 0.08] }, // green
  { min: [-1.25, 0, -1.1], max: [-0.45, 1.7, -0.3], albedo: white }, // tall
  { min: [0.45, 0, -0.55], max: [1.25, 0.8, 0.25], albedo: white }, // short
  {
    min: [-0.55, 2.94, -0.55],
    max: [0.55, 3, 0.55],
    albedo: white,
    emissive: [1.6, 1.6, 1.6],
  },
];
const LIGHT = {
  position: [0, 2.85, 0] as [number, number, number],
  color: [1, 1, 1] as [number, number, number],
  intensity: 2.4,
};

function bakeCornell(bounces = 3) {
  return bakeGIProbeGrid({
    boxes: CORNELL_BOXES,
    light: LIGHT,
    origin: [-1.75, 0.25, -1.75],
    spacing: [0.5, 0.5, 0.5],
    dims: [8, 6, 8],
    bounces,
    samples: 256,
  });
}

describe("scene-capture GI probe grid (#234)", () => {
  it("Cornell floor bleeds red near the red wall, green near the green wall", () => {
    const grid = bakeCornell();
    const nearRed = sampleGIProbeGrid(grid, [-1.7, 0.02, 0.6], [0, 1, 0]);
    const nearGreen = sampleGIProbeGrid(grid, [1.7, 0.02, 0.6], [0, 1, 0]);
    const centre = sampleGIProbeGrid(grid, [0, 0.02, 0.6], [0, 1, 0]);
    // Red bleed: R clearly above G/B near the red wall.
    expect(nearRed[0]).toBeGreaterThan(nearRed[1] * 1.25);
    expect(nearRed[0]).toBeGreaterThan(nearRed[2] * 1.25);
    // Green bleed mirrored.
    expect(nearGreen[1]).toBeGreaterThan(nearGreen[0] * 1.25);
    expect(nearGreen[1]).toBeGreaterThan(nearGreen[2] * 1.25);
    // Centre is far more neutral than either edge.
    const tint = (v: [number, number, number]) =>
      Math.max(...v) / Math.max(Math.min(...v), 1e-6);
    expect(tint(centre)).toBeLessThan(tint(nearRed));
    expect(tint(centre)).toBeLessThan(tint(nearGreen));
  });

  it("block side faces pick up the wall colour they face", () => {
    const grid = bakeCornell();
    // Tall block's left face (-x normal) faces the red wall.
    const leftFace = sampleGIProbeGrid(grid, [-1.26, 0.9, -0.7], [-1, 0, 0]);
    expect(leftFace[0]).toBeGreaterThan(leftFace[1] * 1.3);
    // Short cube's right face (+x) faces the green wall.
    const rightFace = sampleGIProbeGrid(grid, [1.26, 0.4, -0.15], [1, 0, 0]);
    expect(rightFace[1]).toBeGreaterThan(rightFace[0] * 1.3);
  });

  it("more bounces = more indirect energy (bleeding compounds)", () => {
    const one = bakeCornell(1);
    const three = bakeCornell(3);
    const p: [number, number, number] = [-1.7, 0.02, 0.6];
    const a = sampleGIProbeGrid(one, p, [0, 1, 0]);
    const b = sampleGIProbeGrid(three, p, [0, 1, 0]);
    expect(b[0]).toBeGreaterThan(a[0]);
    expect(b[0] + b[1] + b[2]).toBeGreaterThan(a[0] + a[1] + a[2]);
  });

  it("white room stays neutral (no invented tint)", () => {
    const boxes = CORNELL_BOXES.map((b) => ({ ...b, albedo: white }));
    const grid = bakeGIProbeGrid({
      boxes,
      light: LIGHT,
      origin: [-1.75, 0.25, -1.75],
      spacing: [0.5, 0.5, 0.5],
      dims: [8, 6, 8],
      bounces: 2,
      samples: 192,
    });
    const floor = sampleGIProbeGrid(grid, [-1.7, 0.02, 0.6], [0, 1, 0]);
    expect(Math.abs(floor[0] - floor[1])).toBeLessThan(0.02);
    expect(Math.abs(floor[1] - floor[2])).toBeLessThan(0.02);
    expect(floor[0]).toBeGreaterThan(0.05); // indirect light exists
  });

  it("packGIProbeTexture lays out 9 x probeCount RGBA", () => {
    const grid = bakeCornell(1);
    const data = packGIProbeTexture(grid);
    expect(data.length).toBe(9 * 8 * 6 * 8 * 4);
    // Alpha texel 0 = probe 0 visibility mean distance toward -x
    // (#252 L1), a real capture distance, not the old constant 1.
    expect(data[3]).toBe(grid.visibility?.[0]);
    expect(data[3]).toBeGreaterThan(0);
  });

  it("packGIProbeTexture: exact channel order, stride and values (#255)", () => {
    // Hand-built grid: dims [2,1,1] => 2 probes, coefficient i = i.
    // Each packed RGBA texel is one SH coefficient (k) for one probe
    // (p), in coefficient-major order: RGB = coefficients[p*27 +
    // k*3 .. +2], A = visibility[p*9 + k] (#252 L1), or the -1
    // no-weighting sentinel when the grid has no visibility. A
    // channel swap or off-by-one stride in the packer breaks this
    // even when length/data[3] still pass.
    const coeffs = new Float32Array(2 * 27);
    for (let i = 0; i < coeffs.length; i++) coeffs[i] = i;
    const grid = {
      origin: [0, 0, 0] as [number, number, number],
      spacing: [1, 1, 1] as [number, number, number],
      dims: [2, 1, 1] as [number, number, number],
      coefficients: coeffs,
      bounces: 1,
    };
    const data = packGIProbeTexture(grid);
    expect(data.length).toBe(9 * 2 * 4);
    for (let p = 0; p < 2; p++) {
      for (let k = 0; k < 9; k++) {
        const dst = (p * 9 + k) * 4;
        expect(data[dst]).toBe(p * 27 + k * 3);
        expect(data[dst + 1]).toBe(p * 27 + k * 3 + 1);
        expect(data[dst + 2]).toBe(p * 27 + k * 3 + 2);
        expect(data[dst + 3]).toBe(-1); // absent-visibility sentinel
      }
    }
    // With visibility present the alpha channel is the exact
    // moment layout: texel k alpha = visibility[p*9 + k], k 0..5
    // axis-bin means, k 6..8 axis-pair variances.
    const visibility = new Float32Array(2 * 9);
    for (let i = 0; i < visibility.length; i++) visibility[i] = 100 + i;
    const packed = packGIProbeTexture({ ...grid, visibility });
    for (let p = 0; p < 2; p++)
      for (let k = 0; k < 9; k++)
        expect(packed[(p * 9 + k) * 4 + 3]).toBe(100 + p * 9 + k);
  });

  it("probe visibility cuts the doorway leak (#252 L1)", () => {
    // Two rooms split by a thin divider at x=0 with a doorway at
    // the far (+z) end; light only in the left room. The dark
    // sample sits just behind the divider, far from the doorway,
    // where plain trilinear interpolation pulls the bright-side
    // probe across the wall (the GI glow/leak symptom on #252).
    const wall: [number, number, number] = [0.85, 0.85, 0.85];
    const boxes: GIBox[] = [
      { min: [-2 - T, -T, -2], max: [2 + T, 0, 2], albedo: wall },
      { min: [-2 - T, 3, -2], max: [2 + T, 3 + T, 2], albedo: wall },
      { min: [-2 - T, 0, -2 - T], max: [2 + T, 3, -2], albedo: wall },
      { min: [-2 - T, 0, 2], max: [2 + T, 3, 2 + T], albedo: wall },
      { min: [-2 - T, 0, -2], max: [-2, 3, 2], albedo: wall },
      { min: [2, 0, -2], max: [2 + T, 3, 2], albedo: wall },
      // Divider with doorway gap z in [1, 2], y in [0, 2.1].
      { min: [-0.05, 0, -2], max: [0.05, 3, 1], albedo: wall },
      { min: [-0.05, 2.1, 1], max: [0.05, 3, 2], albedo: wall },
    ];
    const grid = bakeGIProbeGrid({
      boxes,
      light: { position: [-1, 2.5, -0.5], color: [1, 1, 1], intensity: 3 },
      origin: [-1.75, 0.25, -1.75],
      spacing: [0.5, 0.5, 0.5],
      dims: [8, 6, 8],
      bounces: 3,
      samples: 256,
    });
    expect(grid.visibility?.length).toBe(8 * 6 * 8 * 9);
    const total = (v: [number, number, number]) => v[0] + v[1] + v[2];
    const bright = total(sampleGIProbeGrid(grid, [-0.15, 0.02, -1], [0, 1, 0]));
    const dark = total(sampleGIProbeGrid(grid, [0.15, 0.02, -1], [0, 1, 0]));
    const ratio = dark / bright;
    // Mutation leg: the same coefficients sampled without
    // visibility (plain trilinear, the pre-L1 behaviour) must
    // leak materially more. Disabling visibility weighting in
    // sampleGIProbeGrid makes ratio == ratioBefore and fails
    // both assertions below — that is the mutation check.
    const stripped = {
      origin: grid.origin,
      spacing: grid.spacing,
      dims: grid.dims,
      coefficients: grid.coefficients,
      bounces: grid.bounces,
    };
    const darkBefore = total(
      sampleGIProbeGrid(stripped, [0.15, 0.02, -1], [0, 1, 0]),
    );
    const brightBefore = total(
      sampleGIProbeGrid(stripped, [-0.15, 0.02, -1], [0, 1, 0]),
    );
    const ratioBefore = darkBefore / brightBefore;
    expect(
      ratio,
      `doorway leak ratio after=${ratio} before=${ratioBefore}`,
    ).toBeLessThanOrEqual(0.2);
    expect(
      ratioBefore,
      `doorway leak ratio after=${ratio} before=${ratioBefore}`,
    ).toBeGreaterThan(ratio * 2);
    // No black crush on the bright side: renormalization keeps
    // bright-room irradiance at least the plain-trilinear level
    // (occluded dark corners are downweighted, not subtracted).
    expect(bright).toBeGreaterThanOrEqual(brightBefore * 0.9);
  });

  it("no square tiling: floor/ceiling scanlines are smooth (#425)", () => {
    // Brady spotted square tiles on Cornell floor+ceiling (GI on,
    // both lanes). Plain trilinear is C0 (derivative breaks at
    // cell boundaries) and Chebyshev renormalization jumped for
    // receivers below the bottom probe row. Gate: mean luminance
    // second-difference at known x cell boundaries + max adjacent
    // step along floor/ceiling scanlines. Pre-fix measured
    // bndMean 0.00117 / maxStep 1.30 (red); normal bias +
    // smoothstep fractions measure 0.00014 / 0.039 (green).
    const grid = bakeCornell();
    const lum = (v: [number, number, number]) =>
      0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    let bndSum = 0;
    let bndCount = 0;
    let maxStep = 0;
    const planes: [number, [number, number, number]][] = [
      [0, [0, 1, 0]],
      [3, [0, -1, 0]],
    ];
    for (const [y, n] of planes)
      for (const z of [-1.6, -1.1, -0.6, -0.1, 0.4, 0.9, 1.4]) {
        const vs: [number, number][] = [];
        for (let x = -1.9; x <= 1.9001; x += 0.005)
          vs.push([x, lum(sampleGIProbeGrid(grid, [x, y, z], n))]);
        for (let i = 1; i < vs.length - 1; i++) {
          const gx = ((vs[i]?.[0] ?? 0) + 1.75) / 0.5;
          if (Math.abs(gx - Math.round(gx)) < 0.02) {
            bndSum += Math.abs(
              (vs[i - 1]?.[1] ?? 0) -
                2 * (vs[i]?.[1] ?? 0) +
                (vs[i + 1]?.[1] ?? 0),
            );
            bndCount++;
          }
          maxStep = Math.max(
            maxStep,
            Math.abs((vs[i]?.[1] ?? 0) - (vs[i - 1]?.[1] ?? 0)),
          );
        }
      }
    const bndMean = bndSum / bndCount;
    expect(bndMean, `boundary second-diff mean=${bndMean}`).toBeLessThan(
      0.0004,
    );
    expect(maxStep, `max adjacent step=${maxStep}`).toBeLessThan(0.08);
  });

  it("rejects degenerate grids loudly", () => {
    expect(() =>
      bakeGIProbeGrid({
        boxes: CORNELL_BOXES,
        light: LIGHT,
        origin: [0, 0, 0],
        spacing: [1, 1, 1],
        dims: [1, 2, 2],
      }),
    ).toThrow(/dims/);
    expect(() =>
      bakeGIProbeGrid({
        boxes: [],
        light: LIGHT,
        origin: [0, 0, 0],
        spacing: [1, 1, 1],
        dims: [2, 2, 2],
      }),
    ).toThrow(/no capture boxes/);
  });
});

describe("sky on probe-ray miss (#319 slice 1)", () => {
  const farBox: GIBox[] = [
    {
      min: [10, 10, 10],
      max: [11, 11, 11],
      albedo: [0.5, 0.5, 0.5] as [number, number, number],
    },
  ];
  const base = {
    boxes: farBox,
    light: LIGHT,
    origin: [0, 0, 0] as [number, number, number],
    spacing: [1, 1, 1] as [number, number, number],
    dims: [2, 2, 2] as [number, number, number],
    samples: 64,
    bounces: 1,
  };
  const sky = {
    horizon: [0.9, 0.7, 0.4] as [number, number, number],
    zenith: [0.2, 0.4, 1.0] as [number, number, number],
  };

  it("upward normal sees zenith blue, downward normal sees horizon warm", () => {
    const grid = bakeGIProbeGrid({ ...base, skyRadiance: sky });
    const up = sampleGIProbeGrid(grid, [0.5, 0.5, 0.5], [0, 1, 0]);
    const down = sampleGIProbeGrid(grid, [0.5, 0.5, 0.5], [0, -1, 0]);
    expect(up[2]).toBeGreaterThan(up[0]); // zenith blue dominates upward
    expect(down[0]).toBeGreaterThan(down[2]); // horizon warm dominates downward
    expect(up[2]).toBeGreaterThan(down[2]);
    expect(down[0]).toBeGreaterThan(up[0]);
  });

  it("flat sky (horizon == zenith) matches flat envRadiance exactly", () => {
    const flat: [number, number, number] = [0.3, 0.5, 0.8];
    const viaSky = bakeGIProbeGrid({
      ...base,
      skyRadiance: { horizon: flat, zenith: flat },
    });
    const viaEnv = bakeGIProbeGrid({ ...base, envRadiance: flat });
    expect(viaSky.coefficients.length).toBe(viaEnv.coefficients.length);
    for (let i = 0; i < viaSky.coefficients.length; i++)
      expect(viaSky.coefficients[i]).toBeCloseTo(
        viaEnv.coefficients[i] ?? 0,
        6,
      );
  });

  it("setSky relights the same grid without a capture refresh", () => {
    const gi = createGIProbeGrid({
      ...base,
      skyRadiance: sky,
      hysteresis: 0,
    });
    const upBefore = sampleGIProbeGrid(gi.grid, [0.5, 0.5, 0.5], [0, 1, 0]);
    expect(upBefore[2]).toBeGreaterThan(upBefore[0]); // zenith blue up
    const swapped = { horizon: sky.zenith, zenith: sky.horizon };
    gi.setSky(swapped);
    gi.update(1 / 60);
    const upAfter = sampleGIProbeGrid(gi.grid, [0.5, 0.5, 0.5], [0, 1, 0]);
    expect(upAfter[0]).toBeGreaterThan(upAfter[2]); // now horizon warm up
    // Same as a fresh bake under the swapped sky, coefficient-for-coefficient.
    const fresh = bakeGIProbeGrid({ ...base, skyRadiance: swapped });
    expect(gi.grid.coefficients.length).toBe(fresh.coefficients.length);
    for (let i = 0; i < fresh.coefficients.length; i++)
      expect(gi.grid.coefficients[i]).toBeCloseTo(
        fresh.coefficients[i] ?? 0,
        6,
      );
  });
});

describe("directional sun in the GI direct term (#319 slice 2)", () => {
  const white: [number, number, number] = [0.85, 0.85, 0.85];
  const floor: GIBox = {
    min: [-2, -0.1, -2],
    max: [2, 0, 2],
    albedo: white,
  };
  const blocker: GIBox = {
    min: [0.5, 0.5, -1],
    max: [1.5, 2, 1],
    albedo: white,
  };
  const base = {
    boxes: [floor, blocker],
    light: LIGHT,
    origin: [-2, 0, -2] as [number, number, number],
    spacing: [1, 1, 1] as [number, number, number],
    dims: [4, 2, 4] as [number, number, number],
    samples: 64,
    bounces: 1,
  };
  const sun = {
    direction: [0, 1, 0] as [number, number, number],
    color: [1, 0.8, 0.5] as [number, number, number],
    intensity: 2,
  };

  it("sun from above lights the floor, sun from below does not", () => {
    const lit = bakeGIProbeGrid({ ...base, sun });
    const below = bakeGIProbeGrid({
      ...base,
      sun: { ...sun, direction: [0, -1, 0] as [number, number, number] },
    });
    const upLit = sampleGIProbeGrid(lit, [0, 0.02, 0], [0, 1, 0]);
    const upBelow = sampleGIProbeGrid(below, [0, 0.02, 0], [0, 1, 0]);
    expect(upLit[0]).toBeGreaterThan(upBelow[0]);
    expect(upLit[0]).toBeGreaterThan(upLit[2]); // warm sun dominates
  });

  it("a blocker casts a sun shadow on the floor below it", () => {
    const lit = bakeGIProbeGrid({ ...base, sun });
    const open = sampleGIProbeGrid(lit, [0, 0.02, 0], [0, 1, 0]);
    const shadowed = sampleGIProbeGrid(lit, [1, 0.02, 0], [0, 1, 0]);
    expect(open[0]).toBeGreaterThan(shadowed[0]);
    expect(shadowed[0]).toBeLessThan(open[0] * 0.5);
  });

  it("setSun relights the same grid without a capture refresh", () => {
    const gi = createGIProbeGrid({ ...base, hysteresis: 0 });
    const before = sampleGIProbeGrid(gi.grid, [0, 0.02, 0], [0, 1, 0]);
    gi.setSun(sun);
    gi.update(1 / 60);
    const after = sampleGIProbeGrid(gi.grid, [0, 0.02, 0], [0, 1, 0]);
    expect(after[0]).toBeGreaterThan(before[0]);
    expect(after[0]).toBeGreaterThan(after[2]); // warm sun dominates
    // No capture refresh needed: the same grid lights up in place.
  });

  it("setSun rejects a zero direction", () => {
    const gi = createGIProbeGrid({ ...base, hysteresis: 0 });
    expect(() =>
      gi.setSun({ ...sun, direction: [0, 0, 0] as [number, number, number] }),
    ).toThrow(/non-zero/);
  });

  it("setSun rejects NaN/Infinity directions and bad intensity", () => {
    const gi = createGIProbeGrid({ ...base, hysteresis: 0 });
    expect(() =>
      gi.setSun({
        ...sun,
        direction: [Number.NaN, 1, 0] as [number, number, number],
      }),
    ).toThrow(/finite/);
    expect(() =>
      gi.setSun({
        ...sun,
        direction: [Number.POSITIVE_INFINITY, 1, 0] as [number, number, number],
      }),
    ).toThrow(/finite/);
    expect(() => gi.setSun({ ...sun, intensity: -1 })).toThrow(/intensity/);
    expect(() => gi.setSun({ ...sun, intensity: Number.NaN })).toThrow(
      /intensity/,
    );
  });

  it("setSun rejects NaN/Infinity color", () => {
    const gi = createGIProbeGrid({ ...base, hysteresis: 0 });
    expect(() =>
      gi.setSun({
        ...sun,
        color: [Number.NaN, 0.8, 0.5] as [number, number, number],
      }),
    ).toThrow(/color/);
    expect(() =>
      gi.setSun({
        ...sun,
        color: [1, Number.POSITIVE_INFINITY, 0.5] as [number, number, number],
      }),
    ).toThrow(/color/);
    expect(() =>
      gi.setSun({
        ...sun,
        color: [1, 0.8, Number.NEGATIVE_INFINITY] as [number, number, number],
      }),
    ).toThrow(/color/);
  });
});

describe("emissive relight without refreshCapture (#319 slice 3)", () => {
  const white: [number, number, number] = [0.85, 0.85, 0.85];
  const floor: GIBox = {
    min: [-2, -0.1, -2],
    max: [2, 0, 2],
    albedo: white,
  };
  // Panel hovering over the floor centre: captures as an emissive
  // ceiling light. Box index 1 in every scene below.
  const panel: GIBox = {
    min: [-0.5, 1.5, -0.5],
    max: [0.5, 1.6, 0.5],
    albedo: white,
    emissive: [1.6, 1.6, 1.6] as [number, number, number],
  };
  const base = {
    boxes: [floor, panel],
    origin: [-2, 0, -2] as [number, number, number],
    spacing: [1, 1, 1] as [number, number, number],
    dims: [4, 2, 4] as [number, number, number],
    samples: 64,
    bounces: 1,
  };
  const total = (v: [number, number, number]) => v[0] + v[1] + v[2];
  const floorUp = (gi: ReturnType<typeof createGIProbeGrid>) =>
    sampleGIProbeGrid(gi.grid, [0, 0.02, 0], [0, 1, 0]);

  it("setEmissive relights the same grid without a capture refresh", () => {
    const gi = createGIProbeGrid({ ...base, hysteresis: 0 });
    const before = floorUp(gi);
    expect(total(before)).toBeGreaterThan(0.1); // panel bleeds onto floor
    gi.setEmissive(1, undefined);
    gi.update(1 / 60);
    const dark = floorUp(gi);
    expect(total(dark)).toBeLessThan(total(before) * 0.5);
    // Colour change: red panel tints the floor red, not just brighter.
    gi.setEmissive(1, [2.4, 0.2, 0.2]);
    gi.update(1 / 60);
    const red = floorUp(gi);
    expect(total(red)).toBeGreaterThan(total(dark));
    expect(red[0]).toBeGreaterThan(red[1] * 1.5);
    expect(red[0]).toBeGreaterThan(red[2] * 1.5);
  });

  it("setEmissive rejects out-of-range index and non-finite colour", () => {
    const gi = createGIProbeGrid({ ...base, hysteresis: 0 });
    expect(() => gi.setEmissive(-1, [1, 1, 1])).toThrow(/out of range/);
    expect(() => gi.setEmissive(2, [1, 1, 1])).toThrow(/out of range/);
    expect(() => gi.setEmissive(1.5, [1, 1, 1])).toThrow(/out of range/);
    expect(() => gi.setEmissive(1, [Number.NaN, 1, 1])).toThrow(/finite/);
    expect(() => gi.setEmissive(1, [1, Number.POSITIVE_INFINITY, 1])).toThrow(
      /finite/,
    );
  });
});

describe("real-time dynamic-light GI (cached-hit relighting)", () => {
  const base = {
    boxes: CORNELL_BOXES,
    origin: [-1.75, 0.25, -1.75] as [number, number, number],
    spacing: [0.5, 0.5, 0.5] as [number, number, number],
    dims: [8, 6, 8] as [number, number, number],
    samples: 96,
    bounces: 3,
  };
  const floor = (grid: Parameters<typeof sampleGIProbeGrid>[0], x: number) =>
    sampleGIProbeGrid(grid, [x, 0.02, 0.6], [0, 1, 0]);
  const total = (v: [number, number, number]) => v[0] + v[1] + v[2];
  function settle(gi: ReturnType<typeof createGIProbeGrid>, frames = 90): void {
    for (let i = 0; i < frames; i++) gi.update(1 / 60);
  }

  it("relight under the bake light matches bakeGIProbeGrid", () => {
    const baked = bakeGIProbeGrid({ ...base, light: LIGHT });
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    // Same capture + synchronous solve: frame 1 is the bake.
    for (const x of [-1.7, 0, 1.7]) {
      const a = floor(baked, x);
      const b = floor(gi.grid, x);
      for (let c = 0; c < 3; c++)
        expect(Math.abs((a[c] ?? 0) - (b[c] ?? 0))).toBeLessThan(0.02);
    }
    // Temporal feedback keeps accumulating past the bake's 3
    // truncated bounces toward the converged infinite-bounce
    // solve: brighter than the bake, but bounded (convergence is
    // asserted separately below).
    settle(gi);
    const a = floor(baked, -1.7);
    const b = floor(gi.grid, -1.7);
    expect(total(b)).toBeGreaterThan(total(a));
    expect(total(b)).toBeLessThan(total(a) * 2.5);
    expect(gi.stats.hitCount).toBe(384 * 96);
    expect(gi.stats.captureBytes).toBeGreaterThan(0);
    expect(gi.grid.version).toBeGreaterThan(0);
  });

  it("relight bumps grid.version (submission re-upload signal) (#255)", () => {
    const gi = createGIProbeGrid({
      boxes: CORNELL_BOXES,
      light: LIGHT,
      origin: [-1.75, 0.25, -1.75] as [number, number, number],
      spacing: [0.5, 0.5, 0.5] as [number, number, number],
      dims: [2, 2, 2] as [number, number, number],
      samples: 16,
      bounces: 1,
    });
    const v0 = gi.grid.version ?? 0;
    gi.update(1 / 60);
    const v1 = gi.grid.version ?? 0;
    expect(v1).toBeGreaterThan(v0);
    expect(gi.stats.version).toBe(v1);
    // A further relight advances again — not a one-shot flag.
    gi.update(1 / 60);
    expect(gi.grid.version ?? 0).toBeGreaterThan(v1);
  });

  it("moving the light left/right flips which floor side is brighter", () => {
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    gi.setLights([
      { position: [-1.5, 2.4, 0.6], color: [1, 1, 1], intensity: 2 },
    ]);
    settle(gi);
    const leftLight = { l: floor(gi.grid, -1.7), r: floor(gi.grid, 1.7) };
    expect(total(leftLight.l)).toBeGreaterThan(total(leftLight.r) * 1.2);
    // Red channel near the red wall is fed by the nearby light.
    gi.setLights([
      { position: [1.5, 2.4, 0.6], color: [1, 1, 1], intensity: 2 },
    ]);
    settle(gi);
    const rightLight = { l: floor(gi.grid, -1.7), r: floor(gi.grid, 1.7) };
    expect(total(rightLight.r)).toBeGreaterThan(total(rightLight.l) * 1.2);
    expect(leftLight.l[0]).toBeGreaterThan(rightLight.l[0]);
    expect(rightLight.r[1]).toBeGreaterThan(leftLight.r[1]);
  });

  it("light colour tints the bleed", () => {
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    gi.setLights([
      { position: [0, 2.4, 0.6], color: [1, 0.15, 0.1], intensity: 2.4 },
    ]);
    settle(gi);
    const centre = floor(gi.grid, 0);
    expect(centre[0]).toBeGreaterThan(centre[1] * 1.8);
    expect(centre[0]).toBeGreaterThan(centre[2] * 1.8);
  });

  it("temporal feedback converges: repeated update is stable", () => {
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    gi.setLights([
      { position: [-1.2, 2.2, 0.8], color: [1, 0.9, 0.8], intensity: 2 },
    ]);
    settle(gi, 120);
    const before = floor(gi.grid, -1.7);
    settle(gi, 30);
    const after = floor(gi.grid, -1.7);
    for (let c = 0; c < 3; c++)
      expect(Math.abs((after[c] ?? 0) - (before[c] ?? 0))).toBeLessThan(0.005);
  });

  it("multiple lights add energy; removing lights leaves emissive only", () => {
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    const one = total(floor(gi.grid, 0));
    gi.setLights([
      LIGHT,
      { position: [-1.4, 1.2, 1.2], color: [0.4, 0.6, 1], intensity: 1.6 },
    ]);
    settle(gi);
    expect(total(floor(gi.grid, 0))).toBeGreaterThan(one * 1.1);
    expect(gi.stats.lightCount).toBe(2);
    gi.setLights([]);
    settle(gi, 150);
    const dark = total(floor(gi.grid, 0));
    // Ceiling panel emissive still bleeds a little; far below lit.
    expect(dark).toBeGreaterThan(0);
    expect(dark).toBeLessThan(one * 0.6);
  });

  it("amortized update relights a round-robin subset within ops budget", () => {
    const gi = createGIProbeGrid({
      ...base,
      light: LIGHT,
      probesPerFrame: 96,
    });
    const stats = gi.update(1 / 60);
    expect(stats.probesUpdated).toBe(96);
    // Ops-count budget (not a flaky timing assert): a quarter of
    // the probes shades ~a quarter of the 384x96 cached hits,
    // and shadow rays never exceed hits x lights.
    expect(stats.hitsShaded).toBeLessThanOrEqual(96 * 96);
    expect(stats.hitsShaded).toBeGreaterThan(96 * 96 * 0.5);
    expect(stats.shadowRays).toBeLessThanOrEqual(stats.hitsShaded);
    // Measured on head d7bb7f6 (local, full 384-probe grid, 96
    // samples): captureMs 67.10 (incl. the #313 moments pass),
    // full-grid updateMs 15.28. The bound here is a sanity check,
    // not a timing gate — CI runners vary.
    expect(stats.updateMs).toBeLessThan(1000); // generous sanity bound
    // Four amortized frames cover the grid and track a light move.
    gi.setLights([
      { position: [1.5, 2.4, 0.6], color: [1, 1, 1], intensity: 2 },
    ]);
    settle(gi, 120);
    expect(total(floor(gi.grid, 1.7))).toBeGreaterThan(
      total(floor(gi.grid, -1.7)) * 1.2,
    );
  });

  it("refreshCapture picks up a moved blocker", () => {
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    const before = total(floor(gi.grid, 0));
    // A slab hovering over the floor centre blocks the ceiling
    // light's bounce contribution there once captured.
    const slab: GIBox = {
      min: [-0.8, 1.1, -0.2],
      max: [0.8, 1.25, 1.4],
      albedo: [0.05, 0.05, 0.05],
    };
    const stats = gi.refreshCapture([...CORNELL_BOXES, slab]);
    expect(stats.captureMs).toBeGreaterThanOrEqual(0);
    expect(total(floor(gi.grid, 0))).toBeLessThan(before);
  });

  it("gpuRelightState packs the capture for compute dispatch (#413)", () => {
    const gi = createGIProbeGrid({ ...base, light: LIGHT });
    const state = gi.gpuRelightState(1 / 60);
    const cap = state.capture;
    expect(cap.probeCount).toBe(gi.stats.probeCount);
    expect(cap.boxCount).toBe(CORNELL_BOXES.length);
    expect(cap.hits.length).toBe(cap.probeCount * cap.samples * 28);
    expect(cap.basisW.length).toBe(cap.samples * 12);
    expect(cap.missRad.length).toBe(cap.samples * 4);
    expect(cap.boxes.length).toBe(cap.boxCount * 8);
    expect(cap.probeInfo.length).toBe(cap.probeCount * 8);
    // Corner weights of a solid hit renormalize to 1.
    let solid = -1;
    for (let hit = 0; hit < cap.probeCount * cap.samples; hit++)
      if ((cap.hits[hit * 28 + 7] ?? -1) >= 0) {
        solid = hit;
        break;
      }
    expect(solid).toBeGreaterThanOrEqual(0);
    let wSum = 0;
    for (let c = 0; c < 8; c++) wSum += cap.hits[solid * 28 + 20 + c] ?? 0;
    expect(wSum).toBeCloseTo(1, 5);
    // Lights pack as [position,0],[colour x intensity,0].
    expect(state.lightCount).toBe(1);
    expect(state.lights[0]).toBeCloseTo(LIGHT.position[0]);
    expect(state.lights[4]).toBeCloseTo(LIGHT.intensity);
    // First dispatch after capture solves fresh; steady state
    // blends at hysteresis; emissive change re-solves fresh and
    // bumps the capture version (buffer re-upload trigger).
    expect(state.blend).toBe(0);
    expect(gi.gpuRelightState(1 / 60).blend).toBeCloseTo(0.85, 5);
    const v = cap.version;
    gi.setEmissive(7, [3, 0.2, 0.2]);
    const after = gi.gpuRelightState(1 / 60);
    expect(after.capture.version).toBeGreaterThan(v);
    expect(after.blend).toBe(0);
    // Packed emissive carries the new value on hits of box 7.
    let sawEmissive = false;
    for (let hit = 0; hit < cap.probeCount * cap.samples; hit++)
      if (
        after.capture.hits[hit * 28 + 7] === 7 &&
        (after.capture.hits[hit * 28 + 8] ?? 0) > 2.9
      )
        sawEmissive = true;
    expect(sawEmissive).toBe(true);
    // No CPU relight cost is reported on the GPU tier.
    expect(gi.stats.updateMs).toBe(0);
    expect(gi.stats.probesUpdated).toBe(cap.probeCount);
  });
});
