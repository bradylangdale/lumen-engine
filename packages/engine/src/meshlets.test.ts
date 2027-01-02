import { describe, expect, it } from "vitest";
import { frustumFromMatrix } from "./bounds";
import {
  mat4Multiply,
  mat4Perspective,
  mat4Translation,
  type Vec3,
} from "./math";
import {
  buildDag,
  buildDagSimplified,
  buildPagedAsset,
  buildPagedAssetFromGltf,
  clusterToggleProof,
  cutIndexLists,
  cutLeaves,
  type DagNode,
  dagRoots,
  decodeQuantizedAabb,
  detectWebGL2MultiDraw,
  drawSubmissionReport,
  encodeIndirectArgs,
  executeWebGL2Submissions,
  executeWebGPUSubmissions,
  GL_TRIANGLES,
  GL_UNSIGNED_INT,
  GL_UNSIGNED_SHORT,
  meshletReport,
  pageDrawCounters,
  parsePagedAsset,
  partitionMeshlets,
  planDrawBatches,
  planDrawSubmissions,
  selectCut,
  simplifyMeshlet,
  validateDag,
} from "./meshlets";

/** Flat XY grid of quads (two tris each), normals +Z. */
function gridMesh(
  nx: number,
  ny: number,
  materialId = "flat",
): { positions: Vec3[]; indices: number[] } {
  const positions: Vec3[] = [];
  for (let y = 0; y <= ny; y++)
    for (let x = 0; x <= nx; x++) positions.push([x, y, 0]);
  const indices: number[] = [];
  const idx = (x: number, y: number) => y * (nx + 1) + x;
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      indices.push(idx(x, y), idx(x + 1, y), idx(x + 1, y + 1));
      indices.push(idx(x, y), idx(x + 1, y + 1), idx(x, y + 1));
    }
  return { positions, indices };
}

const TRI_COUNT = (nx: number, ny: number) => 2 * nx * ny;

describe("partitionMeshlets", () => {
  it("splits into <=128-tri ranges covering every triangle exactly once", () => {
    const { positions, indices } = gridMesh(10, 10); // 200 tris
    const meshlets = partitionMeshlets(positions, [
      { materialId: "flat", indices },
    ]);
    expect(meshlets).toHaveLength(2);
    expect(meshlets[0]!.triCount).toBe(128);
    expect(meshlets[1]!.triCount).toBe(72);
    expect(meshlets[0]!.triStart).toBe(0);
    expect(meshlets[1]!.triStart).toBe(128);
    const report = meshletReport(meshlets, 128);
    expect(report.triangleTotal).toBe(TRI_COUNT(10, 10));
    expect(report.atCap).toBe(1);
  });

  it("keeps materials separate and honours a smaller cap", () => {
    const { positions, indices } = gridMesh(4, 4); // 32 tris
    const half = indices.slice(0, 48); // 16 tris
    const rest = indices.slice(48);
    const meshlets = partitionMeshlets(
      positions,
      [
        { materialId: "a", indices: half },
        { materialId: "b", indices: rest },
      ],
      { maxTriangles: 8 },
    );
    expect(meshlets.every((m) => m.triCount <= 8)).toBe(true);
    expect(meshlets.filter((m) => m.materialId === "a")).toHaveLength(2);
    expect(meshlets.filter((m) => m.materialId === "b")).toHaveLength(2);
    expect(new Set(meshlets.map((m) => m.id)).size).toBe(meshlets.length);
    // All four meshlets sit at the custom cap of 8, not the 128 default.
    expect(meshletReport(meshlets, 8).atCap).toBe(4);
    // A lone sub-cap meshlet is not atCap under the cap it was built to.
    const subCap = partitionMeshlets(positions, [
      { materialId: "flat", indices: indices.slice(0, 6) },
    ]);
    expect(subCap).toHaveLength(1);
    expect(subCap[0]!.triCount).toBe(2);
    expect(meshletReport(subCap, 128).atCap).toBe(0);
    expect(meshletReport(subCap, 2).atCap).toBe(1);
  });

  it("is deterministic and computes bounds + cone for a flat plane", () => {
    const { positions, indices } = gridMesh(3, 3);
    const groups = [{ materialId: "flat", indices }] as const;
    const first = partitionMeshlets(positions, groups);
    const second = partitionMeshlets(positions, groups);
    expect(second.map((m) => [m.id, m.triStart, m.triCount])).toEqual(
      first.map((m) => [m.id, m.triStart, m.triCount]),
    );
    for (const m of first) {
      expect(m.bounds.min[0]).toBeGreaterThanOrEqual(0);
      expect(m.bounds.max[0]).toBeLessThanOrEqual(3);
      expect(m.bounds.min[2]).toBe(0);
      expect(m.bounds.max[2]).toBe(0);
      // Flat plane: all normals +Z, so the cone is degenerate-tight.
      expect(m.cone.cosAngle).toBeCloseTo(1);
      expect(m.cone.axis).toEqual([0, 0, 1]);
      expect(m.sphere.radius).toBeGreaterThan(0);
    }
  });

  it("does not report a tight cone for opposite normals", () => {
    const positions: Vec3[] = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ];
    const meshlets = partitionMeshlets(positions, [
      // Same triangle twice, opposite winding: normals +Z and -Z.
      { materialId: "x", indices: [0, 1, 2, 0, 2, 1] },
    ]);
    expect(meshlets).toHaveLength(1);
    // Sum cancels to zero; the cone must stay wide (half-angle 180°),
    // not claim cosAngle 1 around a fallback axis.
    expect(meshlets[0]!.cone.cosAngle).toBeCloseTo(-1);
    expect(Math.abs(meshlets[0]!.cone.axis[2])).toBeCloseTo(1);
  });

  it("rejects non-triple index buffers, bad caps, out-of-range indices, and non-finite positions", () => {
    const { positions } = gridMesh(1, 1);
    expect(() =>
      partitionMeshlets(positions, [{ materialId: "x", indices: [0, 1] }]),
    ).toThrow(RangeError);
    expect(() => partitionMeshlets(positions, [], { maxTriangles: 0 })).toThrow(
      RangeError,
    );
    // Bogus / negative index: RangeError, not a raw TypeError.
    expect(() =>
      partitionMeshlets(positions, [{ materialId: "x", indices: [0, 1, 99] }]),
    ).toThrow(RangeError);
    expect(() =>
      partitionMeshlets(positions, [{ materialId: "x", indices: [0, -1, 2] }]),
    ).toThrow(RangeError);
    // NaN position must throw, not silently yield NaN bounds/sphere.
    const nanPositions: Vec3[] = [
      [0, 0, 0],
      [Number.NaN, 0, 0],
      [1, 0, 0],
    ];
    expect(() =>
      partitionMeshlets(nanPositions, [
        { materialId: "x", indices: [0, 1, 2] },
      ]),
    ).toThrow(RangeError);
  });

  it("reports atCap against a custom cap of 2", () => {
    const { positions, indices } = gridMesh(2, 2); // 8 tris
    const meshlets = partitionMeshlets(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 2 },
    );
    expect(meshlets).toHaveLength(4);
    expect(meshlets.every((m) => m.triCount === 2)).toBe(true);
    expect(meshletReport(meshlets, 2).atCap).toBe(4);
    expect(() => meshletReport(meshlets, 0)).toThrow(RangeError);
  });
});

describe("buildDag", () => {
  it("builds a per-material DAG with monotone error and valid bounds", () => {
    const { positions, indices } = gridMesh(6, 6); // 72 tris
    const meshlets = partitionMeshlets(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 8 }, // 9 meshlets -> DAG of depth >= 3
    );
    const nodes = buildDag(meshlets);
    expect(nodes.length).toBeGreaterThan(meshlets.length);
    expect(validateDag(nodes)).toBe(true);
    const roots = dagRoots(nodes);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.children.length).toBeGreaterThan(0);
    // Every leaf is reachable from the root exactly once.
    const seen = new Set<string>();
    const walk = (id: string): void => {
      const node = nodes.find((n) => n.id === id)!;
      if (node.children.length === 0) seen.add(node.meshletId!);
      for (const c of node.children) walk(c);
    };
    walk(roots[0]!.id);
    expect(seen.size).toBe(meshlets.length);
  });

  it("keeps materials in separate DAGs", () => {
    const { positions, indices } = gridMesh(2, 2); // 8 tris
    const meshlets = partitionMeshlets(
      positions,
      [
        { materialId: "a", indices: indices.slice(0, 12) },
        { materialId: "b", indices: indices.slice(12) },
      ],
      { maxTriangles: 2 },
    );
    const roots = dagRoots(buildDag(meshlets));
    expect(roots).toHaveLength(2);
    expect(new Set(roots.map((r) => r.materialId))).toEqual(
      new Set(["a", "b"]),
    );
  });
});

describe("selectCut", () => {
  const fovY = Math.PI / 3;
  function frustumFor(cameraZ: number) {
    // Camera on +Z looking toward -Z: view translation -cameraZ.
    const view = mat4Translation([0, 0, -cameraZ]);
    const proj = mat4Perspective(fovY, 1, 0.1, 100);
    return frustumFromMatrix(mat4Multiply(proj, view));
  }
  function build() {
    const { positions, indices } = gridMesh(6, 6);
    const meshlets = partitionMeshlets(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 8 },
    );
    return { meshlets, nodes: buildDag(meshlets) };
  }

  it("emits the root for a generous threshold and leaves for zero", () => {
    const { nodes } = build();
    const at = {
      cameraPosition: [0, 0, 10] as Vec3,
      fovY,
      viewportHeight: 480,
    };
    const coarse = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 1e9,
    });
    expect(coarse).toHaveLength(1);
    expect(coarse[0]!.children.length).toBeGreaterThan(0);
    const fine = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 0,
    });
    expect(fine.every((n) => n.children.length === 0)).toBe(true);
    expect(fine).toHaveLength(9);
  });

  it("partitions leaves exactly once at any threshold", () => {
    const { meshlets, nodes } = build();
    for (const threshold of [0, 0.5, 5, 50, 1e9]) {
      const cut = selectCut(nodes, frustumFor(10), {
        cameraPosition: [0, 0, 10],
        fovY,
        viewportHeight: 480,
        errorThresholdPx: threshold,
      });
      const leaves = cutLeaves(nodes, cut).sort();
      expect(leaves).toEqual(meshlets.map((m) => m.id).sort());
    }
  });

  it("uses simplified node.error, not the sphere proxy, for the cut", async () => {
    const { positions, indices } = gridMesh(6, 6);
    const groups = [{ materialId: "flat", indices }];
    const meshlets = partitionMeshlets(positions, groups, {
      maxTriangles: 4,
    });
    const simplified = await buildDagSimplified(positions, groups, meshlets, {
      targetRatio: 0.5,
    });
    const proxy = buildDag(meshlets);
    const rootS = dagRoots(simplified)[0]!;
    const rootP = dagRoots(proxy)[0]!;
    // Precondition: simplification actually lowered the root error.
    expect(rootS.error).toBeLessThan(rootP.error);
    const at = {
      cameraPosition: [0, 0, 10] as Vec3,
      fovY,
      viewportHeight: 480,
    };
    const dist = Math.hypot(
      rootS.sphere.center[0] - 0,
      rootS.sphere.center[1] - 0,
      rootS.sphere.center[2] - 10,
    );
    const scale = 480 / (2 * Math.tan(fovY / 2));
    const threshold = (rootS.error / dist) * scale;
    // At the simplified error's projection the root emits; at the same
    // threshold the proxy root (sphere-radius error) descends to leaves.
    const coarse = selectCut(simplified, frustumFor(10), {
      ...at,
      errorThresholdPx: threshold,
    });
    expect(coarse).toHaveLength(1);
    expect(coarse[0]!.id).toBe(rootS.id);
    const fine = selectCut(proxy, frustumFor(10), {
      ...at,
      errorThresholdPx: threshold,
    });
    expect(fine.every((n) => n.children.length === 0)).toBe(true);
  });

  it("frustum-culls a mesh behind the camera", () => {
    const { nodes } = build();
    const cut = selectCut(nodes, frustumFor(-10), {
      cameraPosition: [0, 0, -10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
    });
    expect(cut).toHaveLength(0);
  });
});

describe("planDrawBatches", () => {
  const fovY = Math.PI / 3;
  function frustumFor(cameraZ: number) {
    const view = mat4Translation([0, 0, -cameraZ]);
    const proj = mat4Perspective(fovY, 1, 0.1, 100);
    return frustumFromMatrix(mat4Multiply(proj, view));
  }
  function build() {
    const { positions, indices } = gridMesh(6, 6);
    const meshlets = partitionMeshlets(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 8 },
    );
    return { meshlets, nodes: buildDag(meshlets) };
  }
  const at = {
    cameraPosition: [0, 0, 10] as Vec3,
    fovY,
    viewportHeight: 480,
  };

  it("plans one batch for a coarse root cut, drawing all source triangles", () => {
    const { meshlets, nodes } = build();
    const cut = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 1e9,
    });
    const plan = planDrawBatches(nodes, cut, meshlets);
    expect(plan.drawCalls).toBe(1);
    expect(plan.batches).toHaveLength(1);
    expect(plan.batches[0]!.materialId).toBe("flat");
    expect(plan.batches[0]!.nodeIds).toEqual([cut[0]!.id]);
    expect(plan.drawnTriangles).toBe(TRI_COUNT(6, 6));
    expect(plan.sourceTriangles).toBe(TRI_COUNT(6, 6));
    expect(plan.coveredLeafCount).toBe(plan.leafCount);
    expect(plan.leafCount).toBe(9);
  });

  it("keeps one per-material batch on a fine leaf cut", () => {
    const { meshlets, nodes } = build();
    const cut = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 0,
    });
    const plan = planDrawBatches(nodes, cut, meshlets);
    expect(plan.drawCalls).toBe(1);
    expect(plan.batches[0]!.meshletIds.sort()).toEqual(
      meshlets.map((m) => m.id).sort(),
    );
    expect(plan.batches[0]!.nodeIds).toHaveLength(9);
    expect(plan.drawnTriangles).toBe(TRI_COUNT(6, 6));
  });

  it("draws nothing for a frustum-culled cut", () => {
    const { meshlets, nodes } = build();
    const cut = selectCut(nodes, frustumFor(-10), {
      cameraPosition: [0, 0, -10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
    });
    const plan = planDrawBatches(nodes, cut, meshlets);
    expect(plan.batches).toEqual([]);
    expect(plan.drawCalls).toBe(0);
    expect(plan.drawnTriangles).toBe(0);
    expect(plan.sourceTriangles).toBe(TRI_COUNT(6, 6));
    expect(plan.coveredLeafCount).toBe(0);
  });

  it("splits batches per material, in first-seen order", () => {
    const { positions, indices } = gridMesh(6, 6);
    const meshlets = partitionMeshlets(
      positions,
      [
        { materialId: "flat", indices: indices.slice(0, 24) },
        { materialId: "other", indices: indices.slice(24) },
      ],
      { maxTriangles: 8 },
    );
    const nodes = buildDag(meshlets);
    const cut = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 1e9,
    });
    const plan = planDrawBatches(nodes, cut, meshlets);
    expect(plan.drawCalls).toBe(2);
    expect(plan.batches.map((b) => b.materialId)).toEqual(["flat", "other"]);
    expect(plan.batches[0]!.triangleTotal).toBe(8);
    expect(plan.drawnTriangles).toBe(TRI_COUNT(6, 6));
    expect(plan.coveredLeafCount).toBe(plan.leafCount);
  });

  it("rejects an unknown cut node and a double-covered leaf", () => {
    const { meshlets, nodes } = build();
    const ghost = { ...nodes[0]!, id: "n-ghost" };
    expect(() => planDrawBatches(nodes, [ghost], meshlets)).toThrow(
      /cut node n-ghost not in nodes/,
    );
    const leaf = nodes.find((n) => n.children.length === 0)!;
    expect(() => planDrawBatches(nodes, [leaf, leaf], meshlets)).toThrow(
      /covered twice/,
    );
  });

  it("rejects a dangling child id, a null-meshlet leaf, and duplicate meshlet ids", () => {
    const { meshlets, nodes } = build();
    const badNodes = nodes.map((n) =>
      n.id === nodes[0]!.id ? { ...n, children: ["n-ghost"] } : n,
    );
    expect(() => planDrawBatches(badNodes, [badNodes[0]!], meshlets)).toThrow(
      /child n-ghost of node .* not in nodes/,
    );
    const leaf = nodes.find((n) => n.children.length === 0)!;
    const emptyNodes = nodes.map((n) =>
      n.id === leaf.id ? { ...n, meshletId: null } : n,
    );
    expect(() =>
      planDrawBatches(
        emptyNodes,
        [emptyNodes.find((n) => n.id === leaf.id)!],
        meshlets,
      ),
    ).toThrow(/leaf node .* has no meshletId/);
    const dupMeshlets = [...meshlets, meshlets[0]!];
    expect(() => planDrawBatches(nodes, [leaf], dupMeshlets)).toThrow(
      /duplicate meshlet id/,
    );
  });

  it("groups a mixed-material parent by leaf meshlet material", () => {
    const { positions, indices } = gridMesh(6, 6);
    const meshlets = partitionMeshlets(
      positions,
      [
        { materialId: "flat", indices: indices.slice(0, 24) },
        { materialId: "other", indices: indices.slice(24) },
      ],
      { maxTriangles: 8 },
    );
    const nodes = buildDag(meshlets);
    const flatLeaf = nodes.find(
      (n) => n.children.length === 0 && n.materialId === "flat",
    )!;
    const otherLeaf = nodes.find(
      (n) => n.children.length === 0 && n.materialId === "other",
    )!;
    const mixed: DagNode = {
      id: "mixed-root",
      materialId: "flat",
      children: [flatLeaf.id, otherLeaf.id],
      meshletId: null,
      bounds: flatLeaf.bounds,
      sphere: flatLeaf.sphere,
      error: 0,
    };
    const allNodes = [...nodes, mixed];
    const plan = planDrawBatches(allNodes, [mixed], meshlets);
    expect(plan.batches.map((b) => b.materialId)).toEqual(["flat", "other"]);
    expect(plan.batches[0]!.meshletIds).toEqual([flatLeaf.meshletId]);
    expect(plan.batches[1]!.meshletIds).toEqual([otherLeaf.meshletId]);
    expect(plan.batches[0]!.nodeIds).toEqual(["mixed-root"]);
    expect(plan.batches[1]!.nodeIds).toEqual(["mixed-root"]);
    expect(plan.coveredLeafCount).toBe(2);
    expect(plan.drawnTriangles).toBe(
      meshlets.find((m) => m.id === flatLeaf.meshletId)!.triCount +
        meshlets.find((m) => m.id === otherLeaf.meshletId)!.triCount,
    );
  });

  it("rejects a cycle and duplicate node ids", () => {
    const { meshlets, nodes } = build();
    const leaf = nodes.find((n) => n.children.length === 0)!;
    const a: DagNode = {
      ...leaf,
      id: "cyc-a",
      children: ["cyc-b"],
      meshletId: null,
    };
    const b: DagNode = {
      ...leaf,
      id: "cyc-b",
      children: ["cyc-a"],
      meshletId: null,
    };
    expect(() => planDrawBatches([...nodes, a, b], [a], meshlets)).toThrow(
      /cycle at node cyc-a/,
    );
    expect(() => planDrawBatches([...nodes, leaf], [leaf], meshlets)).toThrow(
      /duplicate node id/,
    );
  });
});

describe("planDrawSubmissions", () => {
  const fovY = Math.PI / 3;
  function frustumFor(cameraZ: number) {
    const view = mat4Translation([0, 0, -cameraZ]);
    const proj = mat4Perspective(fovY, 1, 0.1, 100);
    return frustumFromMatrix(mat4Multiply(proj, view));
  }
  function build() {
    const { positions, indices } = gridMesh(6, 6);
    const meshlets = partitionMeshlets(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 8 },
    );
    return { meshlets, nodes: buildDag(meshlets) };
  }
  const at = {
    cameraPosition: [0, 0, 10] as Vec3,
    fovY,
    viewportHeight: 480,
  };

  it("coalesces a full cut into one WebGL2 range covering the source", () => {
    const { meshlets, nodes } = build();
    const cut = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 1e9,
    });
    const plan = planDrawBatches(nodes, cut, meshlets);
    const subs = planDrawSubmissions(plan, meshlets, "webgl2");
    expect(subs).toHaveLength(1);
    const sub = subs[0]!;
    expect(sub.lane).toBe("webgl2");
    if (sub.lane !== "webgl2") throw new Error("expected webgl2");
    expect(sub.multiDraw).toBe(false);
    const draws = sub.draws;
    expect(draws).toEqual([
      {
        materialId: "flat",
        first: 0,
        count: TRI_COUNT(6, 6) * 3,
        triangleCount: TRI_COUNT(6, 6),
      },
    ]);
  });

  it("keeps a gap as separate ranges, never merging across an excluded meshlet", () => {
    const { meshlets } = build();
    const plan = {
      batches: [
        {
          materialId: "flat",
          nodeIds: ["n-a", "n-c"],
          meshletIds: [meshlets[0]!.id, meshlets[2]!.id],
          triangleTotal: meshlets[0]!.triCount + meshlets[2]!.triCount,
        },
      ],
      drawCalls: 1,
      drawnTriangles: meshlets[0]!.triCount + meshlets[2]!.triCount,
      sourceTriangles: meshlets.reduce((s, m) => s + m.triCount, 0),
      coveredLeafCount: 2,
      leafCount: meshlets.length,
    };
    const subs = planDrawSubmissions(plan, meshlets, "webgl2", {
      multiDraw: true,
    });
    const sub = subs[0]!;
    expect(sub.lane).toBe("webgl2");
    if (sub.lane !== "webgl2") throw new Error("expected webgl2");
    expect(sub.multiDraw).toBe(true);
    const draws = sub.draws;
    expect(draws).toHaveLength(2);
    expect(draws[0]).toEqual({
      materialId: "flat",
      first: meshlets[0]!.triStart * 3,
      count: meshlets[0]!.triCount * 3,
      triangleCount: meshlets[0]!.triCount,
    });
    expect(draws[1]!.first).toBe(meshlets[2]!.triStart * 3);
    expect(draws[1]!.count).toBe(meshlets[2]!.triCount * 3);
  });

  it("emits one WebGPU indirect-args block per range, first = triStart*3", () => {
    const { meshlets, nodes } = build();
    const cut = selectCut(nodes, frustumFor(10), {
      ...at,
      errorThresholdPx: 1e9,
    });
    const plan = planDrawBatches(nodes, cut, meshlets);
    const subs = planDrawSubmissions(plan, meshlets, "webgpu");
    expect(subs).toHaveLength(1);
    const sub = subs[0]!;
    expect(sub.lane).toBe("webgpu");
    if (sub.lane !== "webgpu") throw new Error("expected webgpu");
    const args = sub.indirectArgs;
    expect(args).toEqual([
      { count: TRI_COUNT(6, 6) * 3, instanceCount: 1, first: 0, baseVertex: 0 },
    ]);
  });

  it("rejects unknown, duplicated, and zero-count meshlets", () => {
    const { meshlets } = build();
    const base = {
      drawCalls: 1,
      drawnTriangles: 0,
      sourceTriangles: 0,
      coveredLeafCount: 0,
      leafCount: meshlets.length,
    };
    const mk = (meshletIds: string[]) => ({
      ...base,
      batches: [
        { materialId: "flat", nodeIds: [], meshletIds, triangleTotal: 0 },
      ],
    });
    expect(() =>
      planDrawSubmissions(mk(["m-ghost"]), meshlets, "webgl2"),
    ).toThrow(/meshlet m-ghost not in meshlets/);
    expect(() =>
      planDrawSubmissions(
        mk([meshlets[0]!.id, meshlets[0]!.id]),
        meshlets,
        "webgl2",
      ),
    ).toThrow(/in two batches/);
    const zeroed = meshlets.map((m, i) =>
      i === 0 ? { ...m, triCount: 0 } : m,
    );
    expect(() =>
      planDrawSubmissions(mk([meshlets[0]!.id]), zeroed, "webgl2"),
    ).toThrow(/bad triCount/);
  });
});

describe("draw submission executors (#320 follow-on)", () => {
  it("detectWebGL2MultiDraw returns false outside a DOM (no document)", () => {
    expect(detectWebGL2MultiDraw()).toBe(false);
  });

  const build = () => {
    const { positions, indices } = gridMesh(6, 6);
    return partitionMeshlets(positions, [{ materialId: "flat", indices }], {
      maxTriangles: 8,
    });
  };
  const fullPlan = (meshlets: ReturnType<typeof build>) => ({
    batches: [
      {
        materialId: "flat",
        nodeIds: [],
        meshletIds: meshlets.map((m) => m.id),
        triangleTotal: meshlets.reduce((s, m) => s + m.triCount, 0),
      },
    ],
    drawCalls: 1,
    drawnTriangles: meshlets.reduce((s, m) => s + m.triCount, 0),
    sourceTriangles: meshlets.reduce((s, m) => s + m.triCount, 0),
    coveredLeafCount: meshlets.length,
    leafCount: meshlets.length,
  });
  const gapPlan = (meshlets: ReturnType<typeof build>) => ({
    ...fullPlan(meshlets),
    batches: [
      {
        materialId: "flat",
        nodeIds: ["n-a", "n-c"],
        meshletIds: [meshlets[0]!.id, meshlets[2]!.id],
        triangleTotal: meshlets[0]!.triCount + meshlets[2]!.triCount,
      },
    ],
    drawnTriangles: meshlets[0]!.triCount + meshlets[2]!.triCount,
    coveredLeafCount: 2,
  });

  it("executes a full WebGL2 cut as one drawElements at byte offset 0", () => {
    const meshlets = build();
    const subs = planDrawSubmissions(fullPlan(meshlets), meshlets, "webgl2");
    const calls: [number, number, number, number][] = [];
    const gl = {
      drawElements: (
        mode: number,
        count: number,
        type: number,
        offset: number,
      ) => calls.push([mode, count, type, offset]),
    };
    expect(executeWebGL2Submissions(subs, gl)).toBe(1);
    expect(calls).toEqual([
      [GL_TRIANGLES, TRI_COUNT(6, 6) * 3, GL_UNSIGNED_SHORT, 0],
    ]);
  });

  it("keeps a gap as separate drawElements with first*indexSize offsets", () => {
    const meshlets = build();
    const subs = planDrawSubmissions(gapPlan(meshlets), meshlets, "webgl2");
    const calls: [number, number, number, number][] = [];
    const gl = {
      drawElements: (
        mode: number,
        count: number,
        type: number,
        offset: number,
      ) => calls.push([mode, count, type, offset]),
    };
    expect(
      executeWebGL2Submissions(subs, gl, {
        indexSize: 4,
        indexType: GL_UNSIGNED_INT,
      }),
    ).toBe(2);
    expect(calls).toEqual([
      [
        GL_TRIANGLES,
        meshlets[0]!.triCount * 3,
        GL_UNSIGNED_INT,
        meshlets[0]!.triStart * 12,
      ],
      [
        GL_TRIANGLES,
        meshlets[2]!.triCount * 3,
        GL_UNSIGNED_INT,
        meshlets[2]!.triStart * 12,
      ],
    ]);
  });

  it("multi-draw collapses a submission to one call when the extension is present", () => {
    const meshlets = build();
    const subs = planDrawSubmissions(gapPlan(meshlets), meshlets, "webgl2", {
      multiDraw: true,
    });
    const multi: [number, number, Int32Array, Int32Array, number][] = [];
    let singles = 0;
    const gl = {
      drawElements: () => singles++,
      multiDrawElementsANGLE: (
        mode: number,
        type: number,
        offsets: Int32Array,
        counts: Int32Array,
        drawcount: number,
      ) => multi.push([mode, type, offsets, counts, drawcount]),
    };
    expect(executeWebGL2Submissions(subs, gl)).toBe(1);
    expect(singles).toBe(0);
    expect(multi).toHaveLength(1);
    expect(multi[0]![0]).toBe(GL_TRIANGLES);
    expect(multi[0]![1]).toBe(GL_UNSIGNED_SHORT);
    expect([...multi[0]![2]]).toEqual([
      meshlets[0]!.triStart * 6,
      meshlets[2]!.triStart * 6,
    ]);
    expect([...multi[0]![3]]).toEqual([
      meshlets[0]!.triCount * 3,
      meshlets[2]!.triCount * 3,
    ]);
    expect(multi[0]![4]).toBe(2);
  });

  it("multi-draw falls back to per-range drawElements without the extension", () => {
    const meshlets = build();
    const subs = planDrawSubmissions(gapPlan(meshlets), meshlets, "webgl2", {
      multiDraw: true,
    });
    let singles = 0;
    const gl = { drawElements: () => singles++ };
    expect(executeWebGL2Submissions(subs, gl)).toBe(2);
    expect(singles).toBe(2);
  });

  it("encodes WebGPU indirect args as 20-byte blocks and dispatches per block", () => {
    const meshlets = build();
    const subs = planDrawSubmissions(gapPlan(meshlets), meshlets, "webgpu");
    const sub = subs[0]!;
    if (sub.lane !== "webgpu") throw new Error("expected webgpu");
    expect([...encodeIndirectArgs(sub)]).toEqual([
      meshlets[0]!.triCount * 3,
      1,
      meshlets[0]!.triStart * 3,
      0,
      0,
      meshlets[2]!.triCount * 3,
      1,
      meshlets[2]!.triStart * 3,
      0,
      0,
    ]);
    const offsets: number[] = [];
    const surface = {
      drawIndexedIndirect: (_buffer: Uint32Array, offset: number) =>
        offsets.push(offset),
    };
    expect(executeWebGPUSubmissions(subs, surface)).toBe(2);
    expect(offsets).toEqual([0, 20]);
  });

  it("throws on empty WebGPU indirectArgs in both encode and dispatch", () => {
    const empty = {
      lane: "webgpu" as const,
      materialId: "flat",
      indirectArgs: [],
    };
    expect(() => encodeIndirectArgs(empty)).toThrow(/no indirectArgs/);
    expect(() =>
      executeWebGPUSubmissions([empty], { drawIndexedIndirect: () => {} }),
    ).toThrow(/no indirectArgs/);
  });

  it("reports drawn-vs-source and draw calls per lane", () => {
    const meshlets = build();
    const plan = gapPlan(meshlets);
    const webgl2 = planDrawSubmissions(plan, meshlets, "webgl2", {
      multiDraw: true,
    });
    const report = drawSubmissionReport(webgl2, plan);
    expect(report.lane).toBe("webgl2");
    expect(report.totalDrawCalls).toBe(1);
    expect(report.totalRanges).toBe(2);
    expect(report.drawnTriangles).toBe(
      meshlets[0]!.triCount + meshlets[2]!.triCount,
    );
    expect(report.sourceTriangles).toBe(
      meshlets.reduce((s, m) => s + m.triCount, 0),
    );
    expect(report.perMaterial).toEqual([
      {
        materialId: "flat",
        draws: 1,
        drawnTriangles: meshlets[0]!.triCount + meshlets[2]!.triCount,
      },
    ]);
    const webgpu = planDrawSubmissions(plan, meshlets, "webgpu");
    const gpuReport = drawSubmissionReport(webgpu, plan);
    expect(gpuReport.lane).toBe("webgpu");
    expect(gpuReport.totalDrawCalls).toBe(2);
    expect(gpuReport.drawnTriangles).toBe(report.drawnTriangles);
  });

  it("rejects wrong-lane executors and non-multiple-of-3 counts", () => {
    const meshlets = build();
    const webgl2 = planDrawSubmissions(fullPlan(meshlets), meshlets, "webgl2");
    const webgpu = planDrawSubmissions(fullPlan(meshlets), meshlets, "webgpu");
    expect(() =>
      executeWebGL2Submissions(webgpu, { drawElements: () => {} }),
    ).toThrow(/webgpu submission/);
    expect(() =>
      executeWebGPUSubmissions(webgl2, { drawIndexedIndirect: () => {} }),
    ).toThrow(/webgl2 submission/);
    const bad = {
      lane: "webgl2" as const,
      materialId: "flat",
      draws: [{ materialId: "flat", first: 0, count: 4, triangleCount: 1 }],
      multiDraw: false,
    };
    expect(() =>
      executeWebGL2Submissions([bad], { drawElements: () => {} }),
    ).toThrow(/bad count 4/);
    expect(() => drawSubmissionReport([bad], fullPlan(meshlets))).toThrow(
      /bad count 4/,
    );
    expect(() => drawSubmissionReport([], fullPlan(meshlets))).toThrow(
      /no submissions/,
    );
  });

  it("guards every indirect-arg field, empty draws, indexSize, and report triangleCount", () => {
    const mkWebgpu = (args: object) => ({
      lane: "webgpu" as const,
      materialId: "flat",
      indirectArgs: [
        { count: 6, instanceCount: 1, first: 0, baseVertex: 0, ...args },
      ],
    });
    expect(() => encodeIndirectArgs(mkWebgpu({ first: -1 }))).toThrow(
      /bad first -1/,
    );
    expect(() => encodeIndirectArgs(mkWebgpu({ instanceCount: 1.5 }))).toThrow(
      /bad instanceCount 1.5/,
    );
    expect(() => encodeIndirectArgs(mkWebgpu({ baseVertex: 0.5 }))).toThrow(
      /bad baseVertex 0.5/,
    );
    const empty = {
      lane: "webgl2" as const,
      materialId: "flat",
      draws: [],
      multiDraw: true,
    };
    expect(() =>
      executeWebGL2Submissions([empty], { drawElements: () => {} }),
    ).toThrow(/no draws/);
    const meshlets = build();
    const valid = {
      lane: "webgl2" as const,
      materialId: "flat",
      draws: [{ materialId: "flat", first: 0, count: 6, triangleCount: 2 }],
      multiDraw: false,
    };
    expect(() =>
      executeWebGL2Submissions(
        [valid],
        { drawElements: () => {} },
        {
          indexSize: 3,
        },
      ),
    ).toThrow(/bad indexSize 3/);
    const mismatch = {
      ...valid,
      draws: [{ materialId: "flat", first: 0, count: 6, triangleCount: 99 }],
    };
    expect(() => drawSubmissionReport([mismatch], fullPlan(meshlets))).toThrow(
      /bad triangleCount 99/,
    );
    expect(() => drawSubmissionReport([empty], fullPlan(meshlets))).toThrow(
      /no ranges/,
    );
  });
});

describe("buildPagedAsset", () => {
  const buildGrid = (nx: number, ny: number) => {
    const { positions, indices } = gridMesh(nx, ny);
    return buildPagedAsset(positions, [{ materialId: "flat", indices }]);
  };

  it("pages tile the meshlet array and report bytes/tri", () => {
    const asset = buildPagedAsset(
      gridMesh(10, 10).positions,
      [{ materialId: "flat", indices: gridMesh(10, 10).indices }],
      { maxMeshletsPerPage: 1 },
    );
    expect(asset.header.meshletCount).toBe(2);
    expect(asset.header.triangleTotal).toBe(TRI_COUNT(10, 10));
    expect(asset.pages).toHaveLength(2);
    expect(asset.pages[0]!.meshletRange).toEqual([0, 0]);
    expect(asset.pages[1]!.meshletRange).toEqual([1, 1]);
    expect(asset.pages[0]!.triangleTotal).toBe(128);
    expect(asset.pages[1]!.triangleTotal).toBe(72);
    expect(asset.header.pageCount).toBe(2);
    expect(asset.header.serializedBytes).toBeGreaterThan(0);
    // Fixed-point stamp: the header must measure the final JSON, not a
    // pre-stamp probe.
    expect(asset.header.serializedBytes).toBe(
      new TextEncoder().encode(JSON.stringify(asset)).length,
    );
    expect(asset.header.bytesPerTriangle).toBeCloseTo(
      asset.header.serializedBytes / asset.header.triangleTotal,
    );
    expect(asset.header.maxTriangles).toBe(128);
  });

  it("is deterministic: same input -> byte-identical JSON", () => {
    const { positions, indices } = gridMesh(6, 6);
    const groups = [{ materialId: "flat", indices }] as const;
    const a = buildPagedAsset(positions, groups);
    const b = buildPagedAsset(positions, groups);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("quantized bounds decode within one grid step", () => {
    const asset = buildGrid(8, 8);
    const { origin, step } = asset.header;
    for (const m of asset.meshlets) {
      const decoded = decodeQuantizedAabb(m.bounds, origin, step);
      expect(decoded.min[0]).toBeGreaterThanOrEqual(0 - step);
      expect(decoded.max[0]).toBeLessThanOrEqual(8 + step);
      expect(decoded.min[2]).toBeCloseTo(0, 6);
      expect(decoded.max[2]).toBeCloseTo(0, 6);
    }
    // Step is span/steps over the 8-unit scene.
    expect(step).toBeCloseTo(8 / 2 ** 16, 12);
  });

  it("parsePagedAsset round-trips and rejects tampered assets", () => {
    const asset = buildPagedAsset(
      gridMesh(10, 10).positions,
      [{ materialId: "flat", indices: gridMesh(10, 10).indices }],
      { maxMeshletsPerPage: 1 },
    );
    expect(parsePagedAsset(JSON.stringify(asset))).toEqual(asset);
    const broken = JSON.parse(JSON.stringify(asset)) as typeof asset;
    broken.pages[1]!.meshletRange = [0, 1];
    expect(() => parsePagedAsset(JSON.stringify(broken))).toThrow(/tile/);
    const dup = JSON.parse(JSON.stringify(asset)) as typeof asset;
    dup.meshlets[1]!.id = dup.meshlets[0]!.id;
    expect(() => parsePagedAsset(JSON.stringify(dup))).toThrow(/duplicate/);
    const headerTampered = JSON.parse(JSON.stringify(asset)) as typeof asset;
    headerTampered.header.triangleTotal = asset.header.triangleTotal + 1;
    expect(() => parsePagedAsset(JSON.stringify(headerTampered))).toThrow(
      /header triangleTotal/,
    );
    const pageTampered = JSON.parse(JSON.stringify(asset)) as typeof asset;
    pageTampered.pages[0]!.triangleTotal += 1;
    expect(() => parsePagedAsset(JSON.stringify(pageTampered))).toThrow(
      /page .* triangleTotal/,
    );
    const triStartTampered = JSON.parse(JSON.stringify(asset)) as typeof asset;
    triStartTampered.meshlets[1]!.triStart += 5;
    expect(() => parsePagedAsset(JSON.stringify(triStartTampered))).toThrow(
      /triStart/,
    );
    const materialTampered = JSON.parse(JSON.stringify(asset)) as typeof asset;
    materialTampered.pages[0]!.materialIds = ["bogus"];
    expect(() => parsePagedAsset(JSON.stringify(materialTampered))).toThrow(
      /materialIds/,
    );
    expect(() => parsePagedAsset("not json")).toThrow(/invalid JSON/);
    expect(() => parsePagedAsset("{}")).toThrow(/v1/);
  });

  it("honours maxTriangles and validates options", () => {
    const { positions, indices } = gridMesh(4, 4);
    const asset = buildPagedAsset(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 8, maxMeshletsPerPage: 2 },
    );
    expect(asset.meshlets.every((m) => m.triCount <= 8)).toBe(true);
    expect(asset.header.maxTriangles).toBe(8);
    expect(asset.pages).toHaveLength(2); // 4 meshlets, 2 per page
    expect(() =>
      buildPagedAsset(positions, [{ materialId: "flat", indices }], {
        maxMeshletsPerPage: 0,
      }),
    ).toThrow(RangeError);
    expect(() => buildPagedAsset(positions, [], {})).toThrow();
  });
});

describe("simplifyMeshlet (meshoptimizer LockBorder)", () => {
  it("reduces a flat grid and stays within targetError", async () => {
    const { positions, indices } = gridMesh(8, 8); // 128 tris
    const { indices: simplified, error } = await simplifyMeshlet(
      positions,
      indices,
      { targetRatio: 0.5, targetError: 0.25 },
    );
    expect(simplified.length).toBeLessThan(indices.length);
    expect(simplified.length % 3).toBe(0);
    expect(error).toBeLessThanOrEqual(0.25);
    // Output is a subset of the input index set.
    const inputSet = new Set(indices);
    expect(simplified.every((i) => inputSet.has(i))).toBe(true);
  });

  it("accepts ratio 0.3 on a non-%6 index count (864 indices)", async () => {
    const { positions, indices } = gridMesh(12, 12); // 288 tris, 864 indices
    // 864 * 0.3 = 259.2 -> 259 is not a triangle multiple; before the
    // floor-to-multiple-of-3 fix meshoptimizer asserted raw.
    const { indices: simplified } = await simplifyMeshlet(positions, indices, {
      targetRatio: 0.3,
      targetError: 0.25,
    });
    expect(simplified.length % 3).toBe(0);
    expect(simplified.length).toBeLessThanOrEqual(indices.length);
    const inputSet = new Set(indices);
    expect(simplified.every((i) => inputSet.has(i))).toBe(true);
  });

  it("applies the #442 absolute cap when targetError is omitted", async () => {
    // Curved surface: ratio-0.5 cut has real error, so the cap bites.
    const nx = 16;
    const ny = 16;
    const positions: Vec3[] = [];
    for (let y = 0; y <= ny; y++)
      for (let x = 0; x <= nx; x++)
        positions.push([
          x,
          y,
          0.4 * Math.sin((Math.PI * x) / nx) * Math.sin((Math.PI * y) / ny),
        ]);
    const indices: number[] = [];
    const idx = (x: number, y: number) => y * (nx + 1) + x;
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        indices.push(idx(x, y), idx(x + 1, y), idx(x + 1, y + 1));
        indices.push(idx(x, y), idx(x + 1, y + 1), idx(x, y + 1));
      }
    const cap = Math.min(0.01, 0.02 / 16); // extent 16
    const capped = await simplifyMeshlet(positions, indices, {
      targetRatio: 0.5,
    });
    expect(capped.error).toBeLessThanOrEqual(cap);
    const unconstrained = await simplifyMeshlet(positions, indices, {
      targetRatio: 0.5,
      targetError: 0,
    });
    // The cap binds: capped returns fewer-or-equal indices than the
    // unconstrained cut (which returns the full range at error 0).
    expect(capped.indices.length).toBeLessThanOrEqual(
      unconstrained.indices.length,
    );
    expect(capped.indices.length).toBeLessThan(indices.length);
    expect(capped.indices.length % 3).toBe(0);
  });

  it("maps output back to caller numbering for a sparse subset of a large scene", async () => {
    // Regression guard for referenced-vertex compaction: the range
    // references only a grid embedded at a large offset in a
    // scene-sized positions array (the Sponza demo shape: 202k
    // verts, ~150 referenced per low DAG node). Output must be a
    // reduced subset of the *offset* input indices, never local
    // 0-based compaction indices.
    const { positions: grid, indices } = gridMesh(8, 8);
    const pad = 50000;
    const positions: Vec3[] = [
      ...Array.from({ length: pad }, (_, i) => [1000 + i, 1000, 1000] as Vec3),
      ...grid,
    ];
    const offsetIndices = indices.map((i) => i + pad);
    const { indices: simplified, error } = await simplifyMeshlet(
      positions,
      offsetIndices,
      { targetRatio: 0.5, targetError: 0.25 },
    );
    expect(simplified.length).toBeLessThan(offsetIndices.length);
    expect(simplified.length % 3).toBe(0);
    expect(error).toBeLessThanOrEqual(0.25);
    const inputSet = new Set(offsetIndices);
    expect(simplified.every((i) => inputSet.has(i))).toBe(true);
  });

  it("validates ratio, error, and index bounds", async () => {
    const { positions, indices } = gridMesh(2, 2);
    await expect(
      simplifyMeshlet(positions, indices, { targetRatio: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      simplifyMeshlet(positions, indices, { targetError: -1 }),
    ).rejects.toThrow(RangeError);
    await expect(simplifyMeshlet(positions, [0, 1, 999], {})).rejects.toThrow(
      RangeError,
    );
  });
});

describe("buildDagSimplified", () => {
  it("replaces sphere-radius error with measured simplify error, monotone", async () => {
    const { positions, indices } = gridMesh(6, 6); // 72 tris
    const groups = [{ materialId: "flat", indices }];
    const meshlets = partitionMeshlets(positions, groups, {
      maxTriangles: 4,
    });
    const nodes = await buildDagSimplified(positions, groups, meshlets, {
      targetRatio: 0.5,
    });
    expect(validateDag(nodes)).toBe(true);
    const internal = nodes.filter((n) => n.children.length > 0);
    expect(internal.length).toBeGreaterThan(0);
    // Simplify error is a real deviation, not the sphere proxy: every
    // internal error must be <= its sphere radius (grid is flat, so
    // deviation is bounded by the mesh extent).
    for (const n of internal)
      expect(n.error).toBeLessThanOrEqual(n.sphere.radius);
    // And at least one internal node actually simplified (error < proxy).
    const proxy = buildDag(meshlets);
    const byId = new Map(proxy.map((n) => [n.id, n]));
    expect(
      internal.some((n) => n.error < (byId.get(n.id)?.error ?? Infinity)),
    ).toBe(true);
  });

  it("bounds internal errors by the #442 absolute cap with no targetError", async () => {
    const { positions, indices } = gridMesh(6, 6); // extent 6
    const groups = [{ materialId: "flat", indices }];
    const meshlets = partitionMeshlets(positions, groups, {
      maxTriangles: 4,
    });
    const nodes = await buildDagSimplified(positions, groups, meshlets, {
      targetRatio: 0.5,
    });
    const internal = nodes.filter((n) => n.children.length > 0);
    expect(internal.length).toBeGreaterThan(0);
    for (const n of internal) expect(n.error).toBeLessThanOrEqual(0.01);
  });

  it("stores simplified geometry and drops drawn triangles on a coarse cut", async () => {
    const { positions, indices } = gridMesh(6, 6); // 72 tris
    const groups = [{ materialId: "flat", indices }];
    const meshlets = partitionMeshlets(positions, groups, {
      maxTriangles: 16,
    });
    const nodes = await buildDagSimplified(positions, groups, meshlets, {
      targetRatio: 0.5,
      targetError: 0.25,
    });
    const internal = nodes.filter((n) => n.children.length > 0);
    expect(internal.length).toBeGreaterThan(0);
    // At least one internal node actually shrank, with a valid index subset.
    const shrunk = internal.filter((n) => n.simplifiedIndices);
    expect(shrunk.length).toBeGreaterThan(0);
    for (const n of shrunk) {
      expect(n.simplifiedIndices!.length % 3).toBe(0);
      expect(n.simplifiedIndices!.length).toBeLessThan(
        cutLeaves(nodes, [n]).length * 16 * 3,
      );
    }
    // A generous-threshold cut emits the root; with stored simplified
    // geometry the plan must draw fewer triangles than the source.
    const view = mat4Translation([0, 0, -10]);
    const proj = mat4Perspective(Math.PI / 3, 1, 0.1, 100);
    const cut = selectCut(nodes, frustumFromMatrix(mat4Multiply(proj, view)), {
      cameraPosition: [0, 0, 10],
      fovY: Math.PI / 3,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
    });
    expect(cut).toHaveLength(1);
    const plan = planDrawBatches(nodes, cut, meshlets);
    expect(plan.sourceTriangles).toBe(TRI_COUNT(6, 6));
    expect(plan.drawnTriangles).toBeLessThan(plan.sourceTriangles);
    expect(plan.drawnTriangles).toBe(cut[0]!.simplifiedIndices!.length / 3);
    // Covered leaves are still the whole partition.
    expect(plan.coveredLeafCount).toBe(plan.leafCount);
  });

  it("rejects duplicate materialIds", async () => {
    const { positions, indices } = gridMesh(2, 2);
    const groups = [
      { materialId: "flat", indices },
      { materialId: "flat", indices },
    ];
    const meshlets = partitionMeshlets(positions, groups, {
      maxTriangles: 2,
    });
    await expect(
      buildDagSimplified(positions, groups, meshlets),
    ).rejects.toThrow(/duplicate materialId/);
  });
});

// ---------------------------------------------------------------------------
// buildPagedAssetFromGltf: minimal two-primitive glTF, one named material
// at the origin and one unnamed primitive on a translated node.
// ---------------------------------------------------------------------------

function quadPayload(): ArrayBuffer {
  const pack = (fn: (buf: ArrayBuffer) => void) => {
    const buf = new ArrayBuffer(1024);
    fn(buf);
    return buf;
  };
  const quadVerts: Float32Array[] = [
    new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
    new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
  ];
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  // Layout: [posA 48B][idxA 12B][posB 48B][idxB 12B]
  return pack((b) => {
    new Float32Array(b, 0, 12).set(quadVerts[0]!);
    new Uint16Array(b, 48, 6).set(indices);
    new Float32Array(b, 60, 12).set(quadVerts[1]!);
    new Uint16Array(b, 108, 6).set(indices);
  });
}

function quadGltfWithUri(uri: string): string {
  const buf = quadPayload();
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0 }, { mesh: 1, translation: [10, 0, 0] }],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
      },
      {
        primitives: [{ attributes: { POSITION: 2 }, indices: 3 }],
      },
    ],
    materials: [{ name: "brick" }],
    buffers: [{ byteLength: 120, uri }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 12 },
      { buffer: 0, byteOffset: 60, byteLength: 48 },
      { buffer: 0, byteOffset: 108, byteLength: 12 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 6, type: "SCALAR" },
      { bufferView: 2, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 3, componentType: 5123, count: 6, type: "SCALAR" },
    ],
  };
  return JSON.stringify(doc);
}

function quadGltf(): string {
  const b64 = Buffer.from(quadPayload()).toString("base64");
  return quadGltfWithUri(`data:application/octet-stream;base64,${b64}`);
}

describe("buildPagedAssetFromGltf", () => {
  it("builds a paged asset from a glTF scene, world-space + per-material", () => {
    const { asset, report } = buildPagedAssetFromGltf(quadGltf());
    expect(report.primitives).toBe(2);
    expect(report.triangleTotal).toBe(4);
    expect(report.materials).toEqual(["mat:brick", "mat:1:0"]);
    expect(report.perMaterialTriangles).toEqual({
      "mat:brick": 2,
      "mat:1:0": 2,
    });
    expect(asset.header.meshletCount).toBe(2);
    expect(asset.meshlets.map((m) => m.materialId)).toEqual([
      "mat:brick",
      "mat:1:0",
    ]);
    // World bake: the translated primitive's decoded meshlet bounds
    // sit at x in [10, 11] (quantization error <= step/2).
    const translated = asset.meshlets.find((m) => m.materialId === "mat:1:0")!;
    const decoded = decodeQuantizedAabb(
      translated.bounds,
      asset.header.origin,
      asset.header.step,
    );
    expect(decoded.min[0]).toBeGreaterThanOrEqual(10 - asset.header.step);
    expect(decoded.max[0]).toBeLessThanOrEqual(11 + asset.header.step);
    // Round-trips through the paged-asset validator.
    expect(parsePagedAsset(JSON.stringify(asset))).toEqual(asset);
    expect(report.bytesPerTriangle).toBeGreaterThan(0);
    expect(report.distribution).toMatchObject({
      minTriangles: 2,
      maxTriangles: 2,
      meanTriangles: 2,
      atCap: 0,
    });
  });

  it("is deterministic: same input -> byte-identical JSON", () => {
    const a = buildPagedAssetFromGltf(quadGltf());
    const b = buildPagedAssetFromGltf(quadGltf());
    expect(JSON.stringify(b.asset)).toBe(JSON.stringify(a.asset));
  });

  it("builds from an external .bin buffer supplied as a sliced ArrayBuffer", () => {
    // Mirrors scripts/cluster-builder.mjs: readFileSync gives a Buffer
    // view onto a shared pool; the script passes
    // raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength).
    // Passing the Buffer itself used to throw `First argument to
    // DataView constructor must be an ArrayBuffer` at gltf.ts:444.
    const payload = quadPayload();
    const pool = Buffer.alloc(8192);
    const offset = 12;
    pool.set(new Uint8Array(payload.slice(0, 120)), offset);
    const raw = pool.subarray(offset, offset + 120);
    const external: Record<number, ArrayBuffer> = {
      0: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    };
    const { asset, report } = buildPagedAssetFromGltf(
      quadGltfWithUri("scene.bin"),
      external,
    );
    expect(report.primitives).toBe(2);
    expect(report.triangleTotal).toBe(4);
    expect(asset.header.meshletCount).toBe(2);
    expect(parsePagedAsset(JSON.stringify(asset))).toEqual(asset);
  });

  it("rejects a scene with no primitives", () => {
    const empty = JSON.stringify({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [] }],
    });
    expect(() => buildPagedAssetFromGltf(empty)).toThrow(/no primitives/);
  });
});

describe("clusterToggleProof", () => {
  const fovY = Math.PI / 3;
  function frustumFor(cameraZ: number) {
    const view = mat4Translation([0, 0, -cameraZ]);
    const proj = mat4Perspective(fovY, 1, 0.1, 100);
    return frustumFromMatrix(mat4Multiply(proj, view));
  }

  it("drops drawn triangles on toggle, lanes agree, off draws source", async () => {
    // Bumpy heightfield (shared-vertex grid): simplification can drop
    // triangles here; a flat coplanar grid simplifies to full mesh.
    const nx = 6,
      ny = 6;
    const positions: [number, number, number][] = [];
    for (let y = 0; y <= ny; y++)
      for (let x = 0; x <= nx; x++)
        positions.push([x, y, 0.4 * Math.sin(x * 1.7) * Math.cos(y * 1.3)]);
    const indices: number[] = [];
    const idx = (x: number, y: number) => y * (nx + 1) + x;
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        indices.push(idx(x, y), idx(x + 1, y), idx(x + 1, y + 1));
        indices.push(idx(x, y), idx(x + 1, y + 1), idx(x, y + 1));
      }
    const groups = [{ materialId: "flat", indices }];
    const proof = await clusterToggleProof(positions, groups, frustumFor(10), {
      cameraPosition: [0, 0, 10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
      maxTriangles: 4,
      simplify: { targetRatio: 0.5, targetError: 0.1 },
    });
    expect(proof.sourceTriangles).toBe(72);
    expect(proof.leafCount).toBeGreaterThan(1);
    // Off = whole-primitive draw: every triangle, both lanes.
    expect(proof.off.webgl2.drawnTriangles).toBe(72);
    expect(proof.off.webgpu.drawnTriangles).toBe(72);
    expect(proof.off.webgl2.sourceTriangles).toBe(72);
    // On = coarse cut: simplified ranges draw fewer triangles.
    expect(proof.on.webgl2.drawnTriangles).toBeLessThan(72);
    expect(proof.on.webgpu.drawnTriangles).toBe(proof.on.webgl2.drawnTriangles);
    expect(proof.drawnDrop).toBe(72 - proof.on.webgl2.drawnTriangles);
    expect(proof.droppedFraction).toBeGreaterThan(0);
    expect(proof.emittedNodeCount).toBe(1);
    expect(proof.coveredLeafCount).toBe(proof.leafCount);
    expect(proof.maxEmittedError).toBeGreaterThan(0);
  });

  it("default simplify is bounded: no simplify option still drops drawn", async () => {
    const nx = 6,
      ny = 6;
    const positions: [number, number, number][] = [];
    for (let y = 0; y <= ny; y++)
      for (let x = 0; x <= nx; x++)
        positions.push([x, y, 0.4 * Math.sin(x * 1.7) * Math.cos(y * 1.3)]);
    const indices: number[] = [];
    const idx = (x: number, y: number) => y * (nx + 1) + x;
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        indices.push(idx(x, y), idx(x + 1, y), idx(x + 1, y + 1));
        indices.push(idx(x, y), idx(x + 1, y + 1), idx(x, y + 1));
      }
    const proof = await clusterToggleProof(
      positions,
      [{ materialId: "flat", indices }],
      frustumFor(10),
      {
        cameraPosition: [0, 0, 10],
        fovY,
        viewportHeight: 480,
        errorThresholdPx: 1e9,
        maxTriangles: 4,
      },
    );
    expect(proof.off.webgl2.drawnTriangles).toBe(72);
    expect(proof.on.webgl2.drawnTriangles).toBeLessThan(72);
    expect(proof.maxEmittedError).toBeGreaterThan(0);
  });

  it("reuses the cached DAG on re-cut with identical inputs (#452)", async () => {
    const { positions, indices } = gridMesh(6, 6);
    const groups = [{ materialId: "flat", indices }];
    const opts = {
      cameraPosition: [0, 0, 10] as [number, number, number],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
      maxTriangles: 4,
      simplify: { targetRatio: 0.5 },
    };
    const first = await clusterToggleProof(
      positions,
      groups,
      frustumFor(10),
      opts,
    );
    expect(first.dagReused).toBe(false);
    // Camera move: same arrays, different frustum/threshold — DAG is
    // camera-independent, so the build must be reused and only the
    // cut re-selected (drawn counts identical at the same camera).
    const recut = await clusterToggleProof(
      positions,
      groups,
      frustumFor(10),
      opts,
    );
    expect(recut.dagReused).toBe(true);
    expect(recut.on.webgl2.drawnTriangles).toBe(first.on.webgl2.drawnTriangles);
    expect(recut.leafCount).toBe(first.leafCount);
    // Different simplify options are a different DAG: no reuse.
    const other = await clusterToggleProof(positions, groups, frustumFor(10), {
      ...opts,
      simplify: { targetRatio: 0.25 },
    });
    expect(other.dagReused).toBe(false);
    // Fresh groups array (changed geometry contract): no reuse.
    const fresh = await clusterToggleProof(
      positions,
      [{ materialId: "flat", indices }],
      frustumFor(10),
      opts,
    );
    expect(fresh.dagReused).toBe(false);
  });

  it("zero threshold draws every leaf (no drop) and culls behind camera", async () => {
    const { positions, indices } = gridMesh(6, 6);
    const groups = [{ materialId: "flat", indices }];
    const fine = await clusterToggleProof(positions, groups, frustumFor(10), {
      cameraPosition: [0, 0, 10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 0,
      maxTriangles: 4,
      simplify: { targetRatio: 0.5 },
    });
    expect(fine.on.webgl2.drawnTriangles).toBe(72);
    expect(fine.drawnDrop).toBe(0);
    expect(fine.maxEmittedError).toBe(0);
    const culled = await clusterToggleProof(
      positions,
      groups,
      frustumFor(-10),
      {
        cameraPosition: [0, 0, -10],
        fovY,
        viewportHeight: 480,
        errorThresholdPx: 1e9,
        maxTriangles: 4,
        simplify: { targetRatio: 0.5 },
      },
    );
    expect(culled.on.webgl2.drawnTriangles).toBe(0);
    expect(culled.on.webgl2.drawCalls).toBe(0);
    expect(culled.coveredLeafCount).toBe(0);
    expect(culled.emittedNodeCount).toBe(0);
  });
});

describe("cutIndexLists", () => {
  const fovY = Math.PI / 3;
  function frustumFor(cameraZ: number) {
    const view = mat4Translation([0, 0, -cameraZ]);
    const proj = mat4Perspective(fovY, 1, 0.1, 100);
    return frustumFromMatrix(mat4Multiply(proj, view));
  }

  it("expands a leaf cut to the full group index buffer, one list per material", async () => {
    const { positions, indices } = gridMesh(6, 6);
    const groups = [{ materialId: "flat", indices }];
    const meshlets = partitionMeshlets(positions, groups, { maxTriangles: 4 });
    const nodes = buildDag(meshlets);
    const cut = selectCut(nodes, frustumFor(10), {
      cameraPosition: [0, 0, 10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 0,
    });
    const lists = cutIndexLists(nodes, cut, meshlets, groups);
    expect(lists).toHaveLength(1);
    expect(lists[0]!.materialId).toBe("flat");
    expect(lists[0]!.indices.length).toBe(indices.length);
    expect([...lists[0]!.indices].sort((a, b) => a - b)).toEqual(
      [...indices].sort((a, b) => a - b),
    );
  });

  it("uses simplifiedIndices for internal cut nodes; proof onIndexLists match plan drawn", async () => {
    const nx = 6,
      ny = 6;
    const positions: [number, number, number][] = [];
    for (let y = 0; y <= ny; y++)
      for (let x = 0; x <= nx; x++)
        positions.push([x, y, 0.4 * Math.sin(x * 1.7) * Math.cos(y * 1.3)]);
    const indices: number[] = [];
    const idx = (x: number, y: number) => y * (nx + 1) + x;
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        indices.push(idx(x, y), idx(x + 1, y), idx(x + 1, y + 1));
        indices.push(idx(x, y), idx(x + 1, y + 1), idx(x, y + 1));
      }
    const groups = [{ materialId: "flat", indices }];
    const proof = await clusterToggleProof(positions, groups, frustumFor(10), {
      cameraPosition: [0, 0, 10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
      maxTriangles: 4,
      simplify: { targetRatio: 0.5, targetError: 0.1 },
    });
    expect(proof.onIndexLists).toHaveLength(1);
    expect(proof.onIndexLists[0]!.indices.length / 3).toBe(
      proof.on.webgl2.drawnTriangles,
    );
    expect(proof.onIndexLists[0]!.indices.length).toBeLessThan(indices.length);
    // Every index is a valid position index and every triple is a real
    // simplified subset (no index invented outside the source buffer).
    for (const i of proof.onIndexLists[0]!.indices)
      expect(Number.isInteger(i) && i >= 0 && i < positions.length).toBe(true);
  });

  it("throws on a cut node not in nodes and on duplicate material groups", () => {
    const { positions, indices } = gridMesh(2, 2);
    const groups = [{ materialId: "flat", indices }];
    const meshlets = partitionMeshlets(positions, groups, { maxTriangles: 4 });
    const nodes = buildDag(meshlets);
    const bogus: DagNode = {
      id: "nope",
      materialId: "flat",
      children: [],
      meshletId: null,
      bounds: { min: [0, 0, 0], max: [0, 0, 0] },
      sphere: { center: [0, 0, 0], radius: 0 },
      error: 0,
    };
    expect(() => cutIndexLists(nodes, [bogus], meshlets, groups)).toThrow(
      /cut node/,
    );
    expect(() =>
      cutIndexLists(nodes, [], meshlets, [groups[0]!, groups[0]!]),
    ).toThrow(/duplicate materialId/);
  });
});

describe("pageDrawCounters (#401 slice (b))", () => {
  it("chunks meshlets into pages and counts only covered leaves", () => {
    const { positions, indices } = gridMesh(6, 6); // 72 tris
    const meshlets = partitionMeshlets(
      positions,
      [{ materialId: "flat", indices }],
      { maxTriangles: 8 }, // 9 meshlets of 8 tris
    );
    expect(meshlets).toHaveLength(9);
    const covered = [meshlets[0]!.id, meshlets[4]!.id]; // pages 0 and 1
    const counters = pageDrawCounters(meshlets, covered, 4);
    expect(counters.pageCount).toBe(3); // 4 + 4 + 1
    expect(counters.meshletCount).toBe(9);
    expect(counters.sourceTriangles).toBe(72);
    expect(counters.drawnMeshlets).toBe(2);
    expect(counters.drawnTriangles).toBe(16);
    expect(counters.touchedPages).toBe(2);
    expect(counters.pages[0]).toMatchObject({
      index: 0,
      meshletCount: 4,
      drawnMeshlets: 1,
      drawnTriangles: 8,
      triangleTotal: 32,
      touched: true,
    });
    expect(counters.pages[1]).toMatchObject({
      index: 1,
      meshletCount: 4,
      drawnMeshlets: 1,
      drawnTriangles: 8,
      triangleTotal: 32,
      touched: true,
    });
    expect(counters.pages[2]).toMatchObject({
      index: 2,
      meshletCount: 1,
      drawnMeshlets: 0,
      drawnTriangles: 0,
      triangleTotal: 8,
      touched: false,
    });
    // Default page size (32) puts the whole set on one page.
    const all = pageDrawCounters(
      meshlets,
      meshlets.map((m) => m.id),
    );
    expect(all.pageCount).toBe(1);
    expect(all.touchedPages).toBe(1);
    expect(all.drawnTriangles).toBe(72);
  });

  it("rejects empty sets, duplicates, unknown ids, and bad page sizes", () => {
    const { positions, indices } = gridMesh(2, 2);
    const meshlets = partitionMeshlets(positions, [
      { materialId: "flat", indices },
    ]);
    expect(() => pageDrawCounters([], [])).toThrow(/at least one meshlet/);
    expect(() =>
      pageDrawCounters(meshlets, [meshlets[0]!.id, meshlets[0]!.id]),
    ).toThrow(/duplicate/);
    expect(() => pageDrawCounters(meshlets, ["m-ghost"])).toThrow(/not in/);
    expect(() => pageDrawCounters(meshlets, [], 0)).toThrow(RangeError);
    expect(() => pageDrawCounters(meshlets, [], 1.5)).toThrow(RangeError);
  });
});

describe("clusterToggleProof page counters + multi-draw (#401 slice (b))", () => {
  const fovY = Math.PI / 3;
  function frustumFor(cameraZ: number) {
    const view = mat4Translation([0, 0, -cameraZ]);
    const proj = mat4Perspective(fovY, 1, 0.1, 100);
    return frustumFromMatrix(mat4Multiply(proj, view));
  }
  function bumpyGrid() {
    const nx = 6,
      ny = 6;
    const positions: [number, number, number][] = [];
    for (let y = 0; y <= ny; y++)
      for (let x = 0; x <= nx; x++)
        positions.push([x, y, 0.4 * Math.sin(x * 1.7) * Math.cos(y * 1.3)]);
    const indices: number[] = [];
    const idx = (x: number, y: number) => y * (nx + 1) + x;
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        indices.push(idx(x, y), idx(x + 1, y), idx(x + 1, y + 1));
        indices.push(idx(x, y), idx(x + 1, y + 1), idx(x, y + 1));
      }
    return { positions, groups: [{ materialId: "flat", indices }] };
  }

  it("reports off touching every page and on drawing fewer triangles", async () => {
    const { positions, groups } = bumpyGrid();
    const proof = await clusterToggleProof(positions, groups, frustumFor(10), {
      cameraPosition: [0, 0, 10],
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 1e9,
      maxTriangles: 4,
      simplify: { targetRatio: 0.5, targetError: 0.1 },
      maxMeshletsPerPage: 4,
    });
    expect(proof.offPageCounters.drawnTriangles).toBe(72);
    expect(proof.offPageCounters.touchedPages).toBe(
      proof.offPageCounters.pageCount,
    );
    expect(proof.offPageCounters.sourceTriangles).toBe(72);
    // Counters measure leaf coverage, not simplified triangle counts:
    // this coarse cut covers every leaf (72 leaf tris), while the lane
    // drawn count drops via simplified ranges.
    expect(proof.onPageCounters.drawnMeshlets).toBe(proof.leafCount);
    expect(proof.onPageCounters.drawnTriangles).toBe(72);
    expect(proof.on.webgl2.drawnTriangles).toBeLessThan(72);
    expect(proof.onPageCounters.pages.length).toBe(
      proof.offPageCounters.pageCount,
    );
  });

  it("camera-move LOD transition: nearer camera draws more, lanes agree on both cuts (#404)", async () => {
    const { positions, groups } = bumpyGrid();
    const opts = (cameraZ: number) => ({
      cameraPosition: [0, 0, cameraZ] as Vec3,
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 2, // same 2px gate as the demo
      maxTriangles: 4,
      simplify: { targetRatio: 0.5, targetError: 0.1 },
    });
    const far = await clusterToggleProof(
      positions,
      groups,
      frustumFor(26),
      opts(26),
    );
    const near = await clusterToggleProof(
      positions,
      groups,
      frustumFor(8),
      opts(8),
    );
    // Lanes agree on each cut (a moved camera must not split lanes).
    expect(far.on.webgpu.drawnTriangles).toBe(far.on.webgl2.drawnTriangles);
    expect(near.on.webgpu.drawnTriangles).toBe(near.on.webgl2.drawnTriangles);
    // Nearer camera: projected error grows, cut descends, more drawn.
    expect(near.on.webgl2.drawnTriangles).toBeGreaterThan(
      far.on.webgl2.drawnTriangles,
    );
    expect(near.emittedNodeCount).toBeGreaterThanOrEqual(far.emittedNodeCount);
    expect(near.droppedFraction).toBeLessThan(far.droppedFraction);
    expect(near.on.webgl2.drawnTriangles).toBeLessThanOrEqual(
      near.sourceTriangles,
    );
  });
  it("multiDraw collapses WebGL2 ranges without changing drawn", async () => {
    const { positions, groups } = bumpyGrid();
    const opts = {
      cameraPosition: [0, 0, 10] as Vec3,
      fovY,
      viewportHeight: 480,
      errorThresholdPx: 0, // fine cut: leaf ranges, gaps collapse counts
      maxTriangles: 4,
    };
    const plain = await clusterToggleProof(
      positions,
      groups,
      frustumFor(10),
      opts,
    );
    const multi = await clusterToggleProof(positions, groups, frustumFor(10), {
      ...opts,
      multiDraw: true,
    });
    expect(multi.on.webgl2.drawnTriangles).toBe(plain.on.webgl2.drawnTriangles);
    expect(multi.off.webgl2.drawnTriangles).toBe(
      plain.off.webgl2.drawnTriangles,
    );
    // Multi-draw: one call per batch (per-material), never more ranges
    // than calls; without it each range is its own call.
    expect(multi.on.webgl2.drawCalls).toBeLessThanOrEqual(
      plain.on.webgl2.drawCalls,
    );
    expect(multi.on.webgl2.drawCalls).toBeGreaterThan(0);
    // WebGPU is untouched by the WebGL2-only flag.
    expect(multi.on.webgpu.drawCalls).toBe(plain.on.webgpu.drawCalls);
  });
});
