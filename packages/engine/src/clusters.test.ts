import { describe, expect, it } from "vitest";
import {
  assignLights,
  CLUSTER_TEXTURE_SENTINEL,
  type ClusterGrid,
  clusterAabb,
  clusterAssignmentWgsl,
  clusterBufferSizes,
  clusterCount,
  clusterDemoLights,
  clusterDispatch,
  clusterIndex,
  clusterLights,
  depthSliceBoundaries,
  encodeClusterLights,
  encodeClusterParams,
  encodeClusterTexture,
  encodeSubmissionClusterLights,
  executeClusterAssignment,
  manyLightScene,
  packClusterUniforms,
  validateClusterGrid,
} from "./clusters";
import { mat4Identity } from "./math";

// Small grid so tests can reason exactly: 2x2 cells, 2 slices,
// near 1 far 8 -> boundaries 1, sqrt(8)=2.828..., 8.
// fov 90° (tan=1), aspect 1 => half extent == depth.
const grid: ClusterGrid = {
  clusterX: 2,
  clusterY: 2,
  depthSlices: 2,
  fovY: Math.PI / 2,
  aspect: 1,
  near: 1,
  far: 8,
  maxLightsPerCluster: 2,
};

describe("cluster grid", () => {
  it("counts clusters and indexes depth-major", () => {
    expect(clusterCount(grid)).toBe(8);
    expect(clusterIndex(grid, 1, 0, 0)).toBe(1);
    expect(clusterIndex(grid, 0, 1, 0)).toBe(2);
    expect(clusterIndex(grid, 0, 0, 1)).toBe(4);
  });

  it("exponential depth boundaries are geometric and hit near/far exactly", () => {
    const b = depthSliceBoundaries(grid);
    expect(b).toHaveLength(3);
    expect(b[0]).toBeCloseTo(1);
    expect(b[2]).toBe(8);
    expect(b[1]).toBeCloseTo(Math.sqrt(8));
    expect(b[1]! / b[0]!).toBeCloseTo(b[2]! / b[1]!);
  });

  it("rejects bad grids", () => {
    expect(() => validateClusterGrid({ ...grid, clusterX: 0 })).toThrow();
    expect(() => validateClusterGrid({ ...grid, near: 8, far: 1 })).toThrow();
    expect(() => validateClusterGrid({ ...grid, fovY: 0 })).toThrow();
  });

  it("cluster AABBs tile the frustum wedge and stay in front", () => {
    const left = clusterAabb(grid, 0, 0, 0);
    const right = clusterAabb(grid, 1, 0, 0);
    expect(left.max[2]).toBe(-1); // near face
    expect(left.min[2]).toBeCloseTo(-Math.sqrt(8)); // slice far face
    expect(right.min[0]).toBe(left.max[0]); // x cells abut
    const top = clusterAabb(grid, 0, 0, 0);
    const bottom = clusterAabb(grid, 0, 1, 0);
    expect(bottom.max[1]).toBe(top.min[1]); // y cells abut, y=0 is top
    expect(top.max[1]).toBeCloseTo(Math.sqrt(8)); // top at +half extent
  });
});

describe("assignLights", () => {
  it("assigns a central light to many clusters and none behind the camera", () => {
    const a = assignLights(
      [{ position: [0, 0, -2], radius: 0.5 }],
      grid,
      mat4Identity(),
    );
    // Light at depth 2, slice 0 (1..2.828), radius .5 reaches x/y
    // neighbours only where the wedge at depth ~2 is narrow; it must
    // appear in slice 0 clusters and never in slice 1 (depth > 2.828).
    expect(a.total).toBeGreaterThan(0);
    for (let slice = 1; slice < grid.depthSlices; slice++) {
      for (let y = 0; y < grid.clusterY; y++) {
        for (let x = 0; x < grid.clusterX; x++) {
          expect(a.counts[clusterIndex(grid, x, y, slice)]).toBe(0);
        }
      }
    }
    expect(a.indices).toContain(0);
  });

  it("a light behind the camera assigns to nothing", () => {
    const a = assignLights(
      [{ position: [0, 0, 5], radius: 1 }],
      grid,
      mat4Identity(),
    );
    expect(a.total).toBe(0);
    expect(a.counts.every((c) => c === 0)).toBe(true);
  });

  it("a huge-radius light hits every cluster", () => {
    const a = assignLights(
      [{ position: [0, 0, -4], radius: 100 }],
      grid,
      mat4Identity(),
    );
    expect(a.counts.every((c) => c === 1)).toBe(true);
    expect(a.total).toBe(clusterCount(grid));
  });

  it("caps per cluster nearest-first and reports dropped, never silent", () => {
    // Three lights, all hitting the centre cluster; cap is 2.
    const lights = [
      { position: [0, 0, -1.5] as const, radius: 100 },
      { position: [0, 0, -2.5] as const, radius: 100 },
      { position: [0, 0, -3.5] as const, radius: 100 },
    ];
    const a = assignLights(lights, grid, mat4Identity());
    for (let i = 0; i < clusterCount(grid); i++) {
      expect(a.counts[i]).toBeLessThanOrEqual(grid.maxLightsPerCluster);
      expect(a.counts[i]! + a.dropped[i]!).toBe(3);
    }
    // Nearest-first: for slice-0 clusters (centre depth ~1.7), light 0
    // (-1.5) is nearest and is always kept; deeper slices keep the
    // light nearest their own centre instead.
    for (let y = 0; y < grid.clusterY; y++) {
      for (let x = 0; x < grid.clusterX; x++) {
        expect(clusterLights(a, clusterIndex(grid, x, y, 0))).toContain(0);
      }
    }
  });

  it("offsets/counts are a consistent packing of indices", () => {
    const lights = [
      { position: [0, 0, -2] as const, radius: 1 },
      { position: [0.5, 0, -2] as const, radius: 1 },
    ];
    const a = assignLights(lights, grid, mat4Identity());
    let cursor = 0;
    for (let i = 0; i < clusterCount(grid); i++) {
      expect(a.offsets[i]).toBe(cursor);
      cursor += a.counts[i]!;
      const got = clusterLights(a, i);
      expect(got.length).toBe(a.counts[i]);
      expect(new Set(got).size).toBe(got.length); // no duplicate light per cluster
    }
    expect(cursor).toBe(a.total);
    expect(a.indices.length).toBe(a.total);
  });
});

describe("encodeClusterTexture", () => {
  it("lays out width=clusters, height=maxLights, sentinel for unused slots", () => {
    const a = assignLights(
      [{ position: [0, 0, -4], radius: 100 }],
      grid,
      mat4Identity(),
    );
    const tex = encodeClusterTexture(a);
    expect(tex.width).toBe(clusterCount(grid));
    expect(tex.height).toBe(grid.maxLightsPerCluster);
    expect(tex.data.length).toBe(tex.width * tex.height);
    // Slot 0 of every cluster holds light 0; slot 1 is sentinel.
    for (let c = 0; c < tex.width; c++) {
      expect(tex.data[c]).toBe(0);
      expect(tex.data[c + tex.width]).toBe(CLUSTER_TEXTURE_SENTINEL);
    }
    expect(tex.counts).toBe(a.counts);
    expect(tex.offsets).toBe(a.offsets);
  });
});

describe("clusterAssignmentWgsl", () => {
  it("generates a compute shader with the grid baked in", () => {
    const src = clusterAssignmentWgsl(grid);
    expect(src).toContain("@compute");
    expect(src).toContain("sphereIntersectsAabb");
    expect(src).toContain("Grid: 2x2 cells, 2 exponential depth slices");
    expect(src).toContain("cap 2 lights/cluster");
  });

  it("has count, prefix-sum and fill entry points writing offsets and indices", () => {
    const src = clusterAssignmentWgsl(grid);
    expect(src).toContain("fn countMain");
    expect(src).toContain("fn prefixMain");
    expect(src).toContain("fn fillMain");
    expect(src).toContain("rawCounts[cluster] = raw");
    // Prefix-sum: capped counts -> offsets, then counts.
    expect(src).toContain("offsets[c] = running");
    expect(src).toContain("counts[c] = capped");
    expect(src).toContain("running += capped");
    // Fill writes kept indices at the cluster's offset, nearest-first.
    expect(src).toContain("indices[offsets[cluster] + slot] = keptIdx[slot]");
    expect(src).toContain("const MAX_LIGHTS: u32 = 2u");
    expect(src).toContain("keptDist[pos - 1u] > dist");
  });

  it("dispatch sizes round clusters up to workgroups of 64", () => {
    expect(clusterDispatch(grid)).toEqual({
      workgroupSize: 64,
      count: [1, 1, 1],
      prefix: [1, 1, 1],
      fill: [1, 1, 1],
    });
    // Default grid: 16*9*6 = 864 clusters -> 14 workgroups.
    expect(
      clusterDispatch({ ...grid, clusterX: 16, clusterY: 9, depthSlices: 6 })
        .count,
    ).toEqual([14, 1, 1]);
  });

  it("buffer sizes give indices capacity clusterCount x cap", () => {
    expect(clusterBufferSizes(grid)).toEqual({
      indices: 8 * 2,
      offsets: 8,
      counts: 8,
      rawCounts: 8,
    });
  });

  it("encodes lights and params in the binding layouts", () => {
    const lights = encodeClusterLights([
      { position: [1, 2, -3] as const, radius: 4 },
      { position: [0, 0, -1] as const, radius: 0.5 },
    ]);
    expect(Array.from(lights)).toEqual([1, 2, -3, 4, 0, 0, -1, 0.5]);
    const params = encodeClusterParams(grid);
    expect(Array.from(params.slice(0, 4))).toEqual([2, 2, 2, 2]);
    expect(params[4]).toBeCloseTo(grid.fovY);
    expect(params[5]).toBeCloseTo(grid.aspect);
    expect(params[6]).toBe(grid.near);
    expect(params[7]).toBe(grid.far);
  });

  it("demo scene populates many clusters, with multi-light clusters", () => {
    const lights = clusterDemoLights();
    expect(lights.length).toBeGreaterThan(1);
    const a = assignLights(
      lights,
      {
        clusterX: 16,
        clusterY: 9,
        depthSlices: 6,
        fovY: (Math.PI / 3) * 0.5,
        aspect: 16 / 9,
        near: 0.1,
        far: 100,
        maxLightsPerCluster: 23,
      },
      mat4Identity(),
    );
    const populated = [...a.counts].filter((c) => c > 0).length;
    expect(populated).toBeGreaterThan(1);
    expect(Math.max(...a.counts)).toBeGreaterThan(1);
    expect(new Set(a.indices).size).toBe(lights.length); // every light appears
    const tex = encodeClusterTexture(a);
    expect(tex.width).toBe(864);
    expect(tex.height).toBe(23);
  });
});

describe("executeClusterAssignment (#418 dispatch executor)", () => {
  it("matches assignLights offsets/counts/indices/dropped on demo lights", () => {
    const lights = clusterDemoLights();
    const ref = assignLights(lights, grid, mat4Identity());
    const got = executeClusterAssignment(lights, grid);
    expect(got.indices.length).toBe(clusterBufferSizes(grid).indices);
    expect(Array.from(got.offsets)).toEqual(Array.from(ref.offsets));
    expect(Array.from(got.counts)).toEqual(Array.from(ref.counts));
    expect(Array.from(got.dropped)).toEqual(Array.from(ref.dropped));
    expect(Array.from(got.indices.subarray(0, ref.total))).toEqual(
      Array.from(ref.indices),
    );
    expect(got.total).toBe(ref.total);
    // Raw counts are the uncapped candidate counts.
    for (let c = 0; c < clusterCount(grid); c++) {
      expect(got.rawCounts[c]!).toBe(ref.counts[c]! + ref.dropped[c]!);
    }
  });

  it("matches assignLights on a 64-light manyLightScene", () => {
    const lights = manyLightScene(64);
    const ref = assignLights(lights, grid, mat4Identity());
    const got = executeClusterAssignment(lights, grid);
    expect(Array.from(got.counts)).toEqual(Array.from(ref.counts));
    expect(Array.from(got.indices.subarray(0, ref.total))).toEqual(
      Array.from(ref.indices),
    );
    expect(got.total).toBe(ref.total);
  });

  it("negative control: dispatch skipped => every buffer zeroed, total 0", () => {
    const lights = clusterDemoLights();
    const got = executeClusterAssignment(lights, grid, { dispatch: false });
    expect(got.total).toBe(0);
    expect(got.counts.every((c) => c === 0)).toBe(true);
    expect(got.offsets.every((o) => o === 0)).toBe(true);
    expect(got.indices.every((v) => v === 0)).toBe(true);
    expect(assignLights(lights, grid, mat4Identity()).total).toBeGreaterThan(0);
  });

  it("manyLightScene is deterministic and scales 16/64/256", () => {
    expect(manyLightScene(16)).toEqual(manyLightScene(16));
    expect(manyLightScene(16).length).toBe(16);
    expect(manyLightScene(64).length).toBe(64);
    expect(manyLightScene(256).length).toBe(256);
    expect(() => manyLightScene(0)).toThrow(RangeError);
    expect(() => manyLightScene(1.5)).toThrow(RangeError);
    const scaleGrid: ClusterGrid = {
      clusterX: 4,
      clusterY: 4,
      depthSlices: 3,
      fovY: Math.PI / 3,
      aspect: 1,
      near: 0.1,
      far: 100,
      maxLightsPerCluster: 23,
    };
    const totals = [16, 64, 256].map(
      (n) => executeClusterAssignment(manyLightScene(n), scaleGrid).total,
    );
    expect(totals[1]).toBeGreaterThan(totals[0]!);
    expect(totals[2]).toBeGreaterThan(totals[1]!);
  });

  it("encodeSubmissionClusterLights packs 32-byte position+radius, colour+intensity", () => {
    const buf = encodeSubmissionClusterLights([
      {
        position: [1, 2, 3],
        color: [0.5, 0.25, 0.125],
        radius: 4,
        intensity: 2,
      },
      { position: [0, 0, 0], color: [1, 1, 1], radius: 1 },
    ]);
    expect(buf.length).toBe(16);
    expect(Array.from(buf.subarray(0, 8))).toEqual([
      1, 2, 3, 4, 0.5, 0.25, 0.125, 2,
    ]);
    expect(Array.from(buf.subarray(8, 16))).toEqual([0, 0, 0, 1, 1, 1, 1, 1]);
  });

  it("packClusterUniforms lays out view, dims, range, viewport", () => {
    const grid: ClusterGrid = {
      clusterX: 4,
      clusterY: 3,
      depthSlices: 2,
      fovY: Math.PI / 3,
      aspect: 2,
      near: 0.5,
      far: 50,
      maxLightsPerCluster: 7,
    };
    const packed = packClusterUniforms(grid, mat4Identity(), [640, 480], true);
    expect(packed.length).toBe(32);
    expect(packed[0]).toBe(1);
    expect(packed[16]).toBe(4);
    expect(packed[18]).toBe(2);
    expect(packed[20]).toBe(0.5);
    expect(packed[22]).toBe(1);
    expect(packed[24]).toBe(640);
    expect(packed[25]).toBe(480);
    expect(packClusterUniforms(grid, mat4Identity(), [1, 1], false)[22]).toBe(
      0,
    );
    expect(() =>
      packClusterUniforms(grid, new Float32Array(3), [1, 1], true),
    ).toThrow(RangeError);
  });
});
