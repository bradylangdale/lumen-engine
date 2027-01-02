/**
 * Virtualized-geometry cluster builder — slice 1 (issue #320, ADR-009 §4.1).
 *
 * Partition a mesh into per-material meshlets of at most `maxTriangles`
 * (128, the Nanite starting target), compute AABB + bounding-sphere +
 * normal-cone bounds for each, then group meshlets into a per-material
 * DAG. Slice 1 has no simplification pass (meshoptimizer integration is
 * the next slice, per the issue's "do not hand-roll simplification"):
 * an internal node's geometry is the union of its children's triangle
 * ranges, drawn as one per-material batch (ADR §4.2 Tier 0). The node's
 * geometric error is therefore its bounding-sphere radius — a coarse
 * but monotone LOD proxy until simplify error replaces it.
 *
 * This is deliberately NOT `clusters.ts`: that module is froxel light
 * culling. Geometry clusters are meshlets.
 */

import { MeshoptSimplifier } from "meshoptimizer";
import {
  type AABB,
  aabbCenter,
  aabbFromPoints,
  type Frustum,
  frustumIntersectsSphere,
} from "./bounds";
import { importGltfScene } from "./gltf";
import { transformPoint, type Vec3, vec3Length, vec3Normalize } from "./math";

/** One triangle's worth of geometry, indexed into shared positions. */
export interface TriangleGroup {
  /** Material id every triangle in this group shares. */
  materialId: string;
  /** Index buffer (triples of position indices), sequential. */
  indices: readonly number[];
}

/** Options for partitioning triangles into meshlets. */
export interface MeshletOptions {
  /** Max triangles per meshlet (default 128, ADR §4.1). */
  maxTriangles?: number;
}

/** A meshlet: contiguous triangle range + bounds + normal cone. */
export interface Meshlet {
  /** Stable id: `m<materialId>#<n>` in group order. */
  id: string;
  materialId: string;
  /** First triangle (index into the group's index buffer / 3). */
  triStart: number;
  triCount: number;
  bounds: AABB;
  sphere: { center: [number, number, number]; radius: number };
  /** Normal cone: unit axis + cosine of the widest half-angle. */
  cone: { axis: [number, number, number]; cosAngle: number };
}

/** A DAG node. Leaves reference a meshlet; internal nodes reference children. */
export interface DagNode {
  id: string;
  materialId: string;
  /** Child node ids (empty for leaves). */
  children: string[];
  /** Meshlet id for leaves; null for internal nodes. */
  meshletId: string | null;
  bounds: AABB;
  sphere: { center: [number, number, number]; radius: number };
  /** Monotone error: bounding-sphere radius (0 for leaves). */
  error: number;
  /**
   * Simplified geometry for internal nodes, from `buildDagSimplified`
   * only: vertex indices (into the source `positions`) of the merged
   * child ranges after simplification, length a multiple of 3. Present
   * only when simplification actually reduced the range; when present,
   * `planDrawBatches` draws `length / 3` triangles for this node
   * instead of expanding its leaves.
   */
  simplifiedIndices?: number[];
}

function triangleNormal(
  a: Vec3,
  b: Vec3,
  c: Vec3,
): [number, number, number] | null {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const n: [number, number, number] = [
    uy * vz - uz * vy,
    uz * vx - ux * vz,
    ux * vy - uy * vx,
  ];
  const len = vec3Length(n);
  if (len === 0) return null;
  return [n[0] / len, n[1] / len, n[2] / len];
}

function sphereFromAabb(box: AABB): {
  center: [number, number, number];
  radius: number;
} {
  const center = aabbCenter(box);
  const dx = box.max[0] - box.min[0];
  const dy = box.max[1] - box.min[1];
  const dz = box.max[2] - box.min[2];
  return { center, radius: 0.5 * Math.hypot(dx, dy, dz) };
}

function unionAabb(a: AABB, b: AABB): AABB {
  return {
    min: [
      Math.min(a.min[0], b.min[0]),
      Math.min(a.min[1], b.min[1]),
      Math.min(a.min[2], b.min[2]),
    ],
    max: [
      Math.max(a.max[0], b.max[0]),
      Math.max(a.max[1], b.max[1]),
      Math.max(a.max[2], b.max[2]),
    ],
  };
}

/**
 * Partition groups into meshlets. Groups are processed in order; a
 * group's triangles are split sequentially into ranges of at most
 * `maxTriangles`. Deterministic: same input -> same ids/ranges.
 */
export function partitionMeshlets(
  positions: readonly Vec3[],
  groups: readonly TriangleGroup[],
  options: MeshletOptions = {},
): Meshlet[] {
  const maxTriangles = options.maxTriangles ?? 128;
  if (!Number.isInteger(maxTriangles) || maxTriangles <= 0)
    throw new RangeError(
      `maxTriangles must be a positive integer, got ${maxTriangles}`,
    );
  const out: Meshlet[] = [];
  for (const group of groups) {
    if (group.indices.length % 3 !== 0)
      throw new RangeError(
        `group ${group.materialId}: index count ${group.indices.length} is not a multiple of 3`,
      );
    const triTotal = group.indices.length / 3;
    // Validate before any bounds work: an out-of-range index must throw
    // RangeError, not a raw TypeError from an undefined position, and a
    // non-finite position must not silently poison bounds/sphere with NaN.
    for (const idx of group.indices) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= positions.length)
        throw new RangeError(
          `group ${group.materialId}: index ${idx} out of range (0..${positions.length - 1})`,
        );
      const p = positions[idx]!;
      if (p.length !== 3 || p.some((c) => !Number.isFinite(c)))
        throw new RangeError(
          `group ${group.materialId}: position ${idx} is not a finite Vec3`,
        );
    }
    let n = 0;
    for (let start = 0; start < triTotal; start += maxTriangles) {
      const count = Math.min(maxTriangles, triTotal - start);
      const pts: Vec3[] = [];
      const normals: [number, number, number][] = [];
      for (let t = start; t < start + count; t++) {
        const a = positions[group.indices[t * 3]!]!;
        const b = positions[group.indices[t * 3 + 1]!]!;
        const c = positions[group.indices[t * 3 + 2]!]!;
        pts.push(a, b, c);
        const nrm = triangleNormal(a, b, c);
        if (nrm) normals.push(nrm);
      }
      const bounds = aabbFromPoints(pts);
      // Normal cone: pick the axis maximising the minimum dot with every
      // face normal (maximin), so a cancelling sum — opposite normals
      // summing to ~0 — cannot masquerade as a tight cone. Candidates:
      // the normalised sum (when it survives) plus each face normal and
      // its negation; the winner's min dot is the cone's cosAngle.
      let coneAxis: [number, number, number] = [0, 0, 1];
      let cosAngle = 1;
      if (normals.length > 0) {
        const sum: [number, number, number] = [0, 0, 0];
        for (const nrm of normals) {
          sum[0] += nrm[0];
          sum[1] += nrm[1];
          sum[2] += nrm[2];
        }
        const candidates: [number, number, number][] = [];
        if (vec3Length(sum) > 0) {
          const normed = vec3Normalize(sum);
          candidates.push([normed[0], normed[1], normed[2]]);
        }
        for (const nrm of normals) {
          candidates.push(nrm);
          candidates.push([-nrm[0], -nrm[1], -nrm[2]]);
        }
        let bestScore = -Infinity;
        for (const cand of candidates) {
          let score = Infinity;
          for (const nrm of normals)
            score = Math.min(
              score,
              nrm[0] * cand[0] + nrm[1] * cand[1] + nrm[2] * cand[2],
            );
          if (score > bestScore) {
            bestScore = score;
            coneAxis = cand;
          }
        }
        cosAngle = Math.max(-1, Math.min(1, bestScore));
      }
      out.push({
        id: `m${group.materialId}#${n++}`,
        materialId: group.materialId,
        triStart: start,
        triCount: count,
        bounds,
        sphere: sphereFromAabb(bounds),
        cone: { axis: coneAxis, cosAngle },
      });
    }
  }
  return out;
}

/**
 * Build a per-material DAG from meshlets. Greedy pairing of the
 * closest bounding-sphere centres (same material only), repeated
 * until one node per material remains. Internal error is the
 * bounding-sphere radius of the merged bounds, so parent error >=
 * every child error (monotonic, ADR §4.1).
 */
export function buildDag(meshlets: readonly Meshlet[]): DagNode[] {
  const nodes: DagNode[] = [];
  const leaves: DagNode[] = meshlets.map((m) => ({
    id: `n${m.id}`,
    materialId: m.materialId,
    children: [],
    meshletId: m.id,
    bounds: m.bounds,
    sphere: m.sphere,
    error: 0,
  }));
  const byMaterial = new Map<string, DagNode[]>();
  for (const leaf of leaves) {
    const list = byMaterial.get(leaf.materialId) ?? [];
    list.push(leaf);
    byMaterial.set(leaf.materialId, list);
  }
  let counter = 0;
  for (const [materialId, pool] of byMaterial) {
    let current = pool;
    while (current.length > 1) {
      // Closest pair by centre distance (deterministic tie-break:
      // earlier node in the pool first).
      let bi = 0;
      let bj = 1;
      let best = Infinity;
      for (let i = 0; i < current.length; i++) {
        for (let j = i + 1; j < current.length; j++) {
          const a = current[i]!.sphere.center;
          const b = current[j]!.sphere.center;
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          if (d < best) {
            best = d;
            bi = i;
            bj = j;
          }
        }
      }
      const bounds = unionAabb(current[bi]!.bounds, current[bj]!.bounds);
      const sphere = sphereFromAabb(bounds);
      const parent: DagNode = {
        id: `d${materialId}#${counter++}`,
        materialId,
        children: [current[bi]!.id, current[bj]!.id],
        meshletId: null,
        bounds,
        sphere,
        error: sphere.radius,
      };
      nodes.push(parent);
      current = current.filter((_, k) => k !== bi && k !== bj);
      current.push(parent);
    }
  }
  return [...leaves, ...nodes];
}

/** Root node ids (nodes never referenced as a child). */
export function dagRoots(nodes: readonly DagNode[]): DagNode[] {
  const childIds = new Set(nodes.flatMap((n) => n.children));
  return nodes.filter((n) => !childIds.has(n.id));
}

/** Check monotonic error, bounds containment, and material purity. */
export function validateDag(nodes: readonly DagNode[]): boolean {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const node of nodes) {
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (!child || child.materialId !== node.materialId) return false;
      if (node.error < child.error) return false;
      if (
        node.bounds.min[0] > child.bounds.min[0] ||
        node.bounds.min[1] > child.bounds.min[1] ||
        node.bounds.min[2] > child.bounds.min[2] ||
        node.bounds.max[0] < child.bounds.max[0] ||
        node.bounds.max[1] < child.bounds.max[1] ||
        node.bounds.max[2] < child.bounds.max[2]
      )
        return false;
    }
  }
  return true;
}

/** Camera and error-threshold options for DAG cut selection. */
export interface CutOptions {
  /** Camera position in world space. */
  cameraPosition: Vec3;
  /** Vertical FOV in radians. */
  fovY: number;
  /** Viewport height in pixels (for projected error). */
  viewportHeight: number;
  /** Error threshold in pixels; parent chosen when projected <= this. */
  errorThresholdPx: number;
}

/**
 * CPU DAG-cut selection: frustum-cull by bounding sphere, then pick
 * the coarsest node whose projected `node.error` (world units — the
 * bounding-sphere radius for `buildDag` nodes, the measured simplify
 * error for `buildDagSimplified` nodes) is under the pixel threshold,
 * descending otherwise. Emitted nodes partition the leaves (each leaf
 * under exactly one emitted node) and carry only triangles from one
 * material. Leaves carry error 0, so they always emit.
 */
export function selectCut(
  nodes: readonly DagNode[],
  frustum: Frustum,
  options: CutOptions,
): DagNode[] {
  if (!(options.fovY > 0 && options.fovY < Math.PI))
    throw new RangeError(`fovY must be in (0, pi), got ${options.fovY}`);
  if (!(options.viewportHeight > 0))
    throw new RangeError(
      `viewportHeight must be > 0, got ${options.viewportHeight}`,
    );
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const emitted: DagNode[] = [];
  const visit = (node: DagNode): void => {
    if (
      !frustumIntersectsSphere(frustum, node.sphere.center, node.sphere.radius)
    )
      return;
    const dist = Math.hypot(
      node.sphere.center[0] - options.cameraPosition[0],
      node.sphere.center[1] - options.cameraPosition[1],
      node.sphere.center[2] - options.cameraPosition[2],
    );
    const projectedPx =
      dist > 0
        ? (node.error / dist) *
          (options.viewportHeight / (2 * Math.tan(options.fovY / 2)))
        : Infinity;
    if (node.children.length === 0 || projectedPx <= options.errorThresholdPx) {
      emitted.push(node);
      return;
    }
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (child) visit(child);
    }
  };
  for (const root of dagRoots(nodes)) visit(root);
  return emitted;
}

/** Expand emitted cut nodes to the leaf meshlet ids they cover. */
export function cutLeaves(
  nodes: readonly DagNode[],
  cut: readonly DagNode[],
): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  const collect = (node: DagNode): void => {
    if (node.children.length === 0) {
      if (node.meshletId) out.push(node.meshletId);
      return;
    }
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (child) collect(child);
    }
  };
  for (const node of cut) collect(node);
  return out;
}

/** One per-material draw batch from a DAG cut (ADR §4.2 Tier 0). */
export interface DrawBatch {
  materialId: string;
  /** Cut node ids contributing to this batch, in cut order. */
  nodeIds: string[];
  /** Leaf meshlet ids covered by this batch, in cut order. */
  meshletIds: string[];
  /** Triangles drawn for this batch (sum of covered leaf triCounts). */
  triangleTotal: number;
}

/** Draw-batch plan for a DAG cut: the CPU reference for GPU culling. */
export interface DrawBatchPlan {
  /** One batch per material, in first-seen cut order. */
  batches: DrawBatch[];
  /** Number of batches == number of per-material draw submissions. */
  drawCalls: number;
  /** Triangles drawn by the cut. */
  drawnTriangles: number;
  /** Triangles in the whole meshlet set (source). */
  sourceTriangles: number;
  /** Leaf meshlets covered by the cut. */
  coveredLeafCount: number;
  /** Leaf meshlets in the whole meshlet set. */
  leafCount: number;
}

/**
 * Plan per-material draw batches from a `selectCut` result. Each cut
 * node expands to the leaf meshlets it covers (via `cutLeaves`
 * semantics); leaves are grouped by material into one batch per
 * material — the Tier 0 per-material batching of ADR §4.2, before any
 * WebGL2 multi-draw or WebGPU indirect wiring. `drawnTriangles` vs
 * `sourceTriangles` reports how much of the source the cut actually
 * draws; a frustum-culled cut draws 0. Throws on a cut node not in
 * `nodes`, on a child id not in `nodes`, on a leaf with no meshlet,
 * on a leaf covered by two cut nodes, or on duplicate meshlet ids.
 */
export function planDrawBatches(
  nodes: readonly DagNode[],
  cut: readonly DagNode[],
  meshlets: readonly Meshlet[],
): DrawBatchPlan {
  const byId = new Map<string, DagNode>();
  for (const n of nodes) {
    if (byId.has(n.id))
      throw new Error(`planDrawBatches: duplicate node id ${n.id}`);
    byId.set(n.id, n);
  }
  const meshletById = new Map(meshlets.map((m) => [m.id, m]));
  const seenMeshletIds = new Set<string>();
  for (const m of meshlets) {
    if (seenMeshletIds.has(m.id))
      throw new Error(`planDrawBatches: duplicate meshlet id ${m.id}`);
    seenMeshletIds.add(m.id);
  }
  const seenLeaves = new Set<string>();
  const batchesByMaterial = new Map<string, DrawBatch>();
  const ensureBatch = (materialId: string): DrawBatch => {
    let batch = batchesByMaterial.get(materialId);
    if (!batch) {
      batch = {
        materialId,
        nodeIds: [],
        meshletIds: [],
        triangleTotal: 0,
      };
      batchesByMaterial.set(materialId, batch);
    }
    return batch;
  };
  let drawnTriangles = 0;
  const onStack = new Set<string>();
  const collect = (node: DagNode): string[] => {
    if (onStack.has(node.id))
      throw new Error(`planDrawBatches: cycle at node ${node.id}`);
    if (node.children.length === 0) {
      if (!node.meshletId)
        throw new Error(
          `planDrawBatches: leaf node ${node.id} has no meshletId`,
        );
      return [node.meshletId];
    }
    onStack.add(node.id);
    try {
      const out: string[] = [];
      for (const childId of node.children) {
        const child = byId.get(childId);
        if (!child)
          throw new Error(
            `planDrawBatches: child ${childId} of node ${node.id} not in nodes`,
          );
        out.push(...collect(child));
      }
      return out;
    } finally {
      onStack.delete(node.id);
    }
  };
  for (const node of cut) {
    const resolved = byId.get(node.id);
    if (!resolved)
      throw new Error(`planDrawBatches: cut node ${node.id} not in nodes`);
    const leafIds = collect(resolved);
    for (const leafId of leafIds) {
      if (seenLeaves.has(leafId))
        throw new Error(`planDrawBatches: leaf ${leafId} covered twice`);
      seenLeaves.add(leafId);
      if (!meshletById.has(leafId))
        throw new Error(
          `planDrawBatches: leaf meshlet ${leafId} not in meshlets`,
        );
    }
    if (resolved.simplifiedIndices) {
      if (resolved.simplifiedIndices.length % 3 !== 0)
        throw new Error(
          `planDrawBatches: simplifiedIndices for node ${node.id} is not a multiple of 3`,
        );
      const batch = ensureBatch(resolved.materialId);
      if (!batch.nodeIds.includes(node.id)) batch.nodeIds.push(node.id);
      batch.meshletIds.push(...leafIds);
      const tris = resolved.simplifiedIndices.length / 3;
      batch.triangleTotal += tris;
      drawnTriangles += tris;
      continue;
    }
    for (const leafId of leafIds) {
      const meshlet = meshletById.get(leafId)!;
      const batch = ensureBatch(meshlet.materialId);
      if (!batch.nodeIds.includes(node.id)) batch.nodeIds.push(node.id);
      batch.meshletIds.push(leafId);
      batch.triangleTotal += meshlet.triCount;
      drawnTriangles += meshlet.triCount;
    }
  }
  const batches = [...batchesByMaterial.values()];
  return {
    batches,
    drawCalls: batches.length,
    drawnTriangles,
    sourceTriangles: meshlets.reduce((s, m) => s + m.triCount, 0),
    coveredLeafCount: seenLeaves.size,
    leafCount: meshlets.length,
  };
}

/** Per-material index list for a DAG cut, indices into the caller's `positions`. */
export interface CutIndexList {
  /** Material id every index in this list draws for. */
  materialId: string;
  /** Triangle indices (multiples of 3) into the caller's `positions` array. */
  indices: number[];
}

/**
 * Expand a `selectCut` result into drawable per-material index lists.
 * A cut node with `simplifiedIndices` contributes that simplified
 * subset; any other node expands to the leaf meshlets it covers,
 * each contributing its `group.indices` slice. One list per material
 * in first-seen cut order — the submission counterpart of
 * `planDrawBatches`: the sum of list lengths / 3 equals the plan's
 * `drawnTriangles`, and each list is ready to hand to a renderer
 * that shares the caller's position buffer. Throws on a cut node
 * not in `nodes`, a child id not in `nodes`, a leaf with no
 * meshlet, a leaf covered by two cut nodes, or a meshlet whose
 * material group is missing.
 */
export function cutIndexLists(
  nodes: readonly DagNode[],
  cut: readonly DagNode[],
  meshlets: readonly Meshlet[],
  groups: readonly TriangleGroup[],
): CutIndexList[] {
  const byId = new Map<string, DagNode>();
  for (const n of nodes) {
    if (byId.has(n.id))
      throw new Error(`cutIndexLists: duplicate node id ${n.id}`);
    byId.set(n.id, n);
  }
  const meshletById = new Map(meshlets.map((m) => [m.id, m]));
  const groupByMaterial = new Map<string, TriangleGroup>();
  for (const g of groups) {
    if (groupByMaterial.has(g.materialId))
      throw new Error(`cutIndexLists: duplicate materialId ${g.materialId}`);
    groupByMaterial.set(g.materialId, g);
  }
  const outByMaterial = new Map<string, number[]>();
  const seenLeaves = new Set<string>();
  const onStack = new Set<string>();
  const collect = (node: DagNode): string[] => {
    if (onStack.has(node.id))
      throw new Error(`cutIndexLists: cycle at node ${node.id}`);
    if (node.children.length === 0) {
      if (!node.meshletId)
        throw new Error(`cutIndexLists: leaf node ${node.id} has no meshletId`);
      return [node.meshletId];
    }
    onStack.add(node.id);
    try {
      const leafIds: string[] = [];
      for (const childId of node.children) {
        const child = byId.get(childId);
        if (!child)
          throw new Error(
            `cutIndexLists: child ${childId} of node ${node.id} not in nodes`,
          );
        leafIds.push(...collect(child));
      }
      return leafIds;
    } finally {
      onStack.delete(node.id);
    }
  };
  const append = (materialId: string, indices: readonly number[]) => {
    const list = outByMaterial.get(materialId);
    if (list) list.push(...indices);
    else outByMaterial.set(materialId, [...indices]);
  };
  for (const node of cut) {
    const resolved = byId.get(node.id);
    if (!resolved)
      throw new Error(`cutIndexLists: cut node ${node.id} not in nodes`);
    if (resolved.simplifiedIndices) {
      if (resolved.simplifiedIndices.length % 3 !== 0)
        throw new Error(
          `cutIndexLists: simplifiedIndices for node ${node.id} is not a multiple of 3`,
        );
      append(resolved.materialId, resolved.simplifiedIndices);
      continue;
    }
    for (const leafId of collect(resolved)) {
      if (seenLeaves.has(leafId))
        throw new Error(`cutIndexLists: leaf ${leafId} covered twice`);
      seenLeaves.add(leafId);
      const meshlet = meshletById.get(leafId);
      if (!meshlet)
        throw new Error(
          `cutIndexLists: leaf meshlet ${leafId} not in meshlets`,
        );
      const group = groupByMaterial.get(meshlet.materialId);
      if (!group)
        throw new Error(
          `cutIndexLists: group ${meshlet.materialId} not in groups`,
        );
      const first = meshlet.triStart * 3;
      append(
        meshlet.materialId,
        group.indices.slice(first, first + meshlet.triCount * 3),
      );
    }
  }
  return [...outByMaterial.entries()].map(([materialId, indices]) => ({
    materialId,
    indices,
  }));
}

/** One drawable index range: `count` indices starting at index offset `first`. */
export interface DrawRange {
  materialId: string;
  /** Index offset into the material's index buffer (`triStart * 3`). */
  first: number;
  /** Index count (`triangleCount * 3`); always a multiple of 3. */
  count: number;
  triangleCount: number;
}

/** WebGL2 submission for one batch: one drawElements per range, or one
 *  `WEBGL_multi_draw` call when `multiDraw` is set (byte offsets are
 *  `first * indexSize`, left to the caller). */
export interface WebGL2DrawSubmission {
  lane: "webgl2";
  materialId: string;
  draws: DrawRange[];
  multiDraw: boolean;
}

/** One `drawIndexedIndirect` argument block (WebGPU). */
export interface WebGPUIndirectArgs {
  count: number;
  instanceCount: number;
  first: number;
  baseVertex: number;
}

/** WebGPU submission for one batch: one indirect-args block per range. */
export interface WebGPUIndirectSubmission {
  lane: "webgpu";
  materialId: string;
  indirectArgs: WebGPUIndirectArgs[];
}

/** Lane submission for one draw batch: WebGL2 ranges or WebGPU indirect args. */
export type DrawSubmission = WebGL2DrawSubmission | WebGPUIndirectSubmission;

/**
 * Turn a `planDrawBatches` plan into lane submissions (#320 slice 5).
 * Each batch's meshlets are resolved to index ranges, sorted by
 * `triStart`, and coalesced only where ranges are adjacent — a gap
 * (meshlet not in the cut) stays a separate draw, never a merged span
 * that would draw triangles the cut excluded. One submission per
 * batch, in plan order; `drawCalls` from the plan is preserved by
 * construction (one WebGL2 multi-draw / one WebGPU batch per batch).
 * Throws on a batch meshlet missing from `meshlets`, on a duplicate
 * meshlet across batches, or on a non-positive / non-integer range.
 */
export function planDrawSubmissions(
  plan: DrawBatchPlan,
  meshlets: readonly Meshlet[],
  lane: "webgl2" | "webgpu",
  opts: { multiDraw?: boolean } = {},
): DrawSubmission[] {
  const byId = new Map(meshlets.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const out: DrawSubmission[] = [];
  for (const batch of plan.batches) {
    const ranges: DrawRange[] = [];
    const sorted: Meshlet[] = [];
    for (const id of batch.meshletIds) {
      if (seen.has(id))
        throw new Error(`planDrawSubmissions: meshlet ${id} in two batches`);
      seen.add(id);
      const meshlet = byId.get(id);
      if (!meshlet)
        throw new Error(`planDrawSubmissions: meshlet ${id} not in meshlets`);
      if (!Number.isInteger(meshlet.triStart) || meshlet.triStart < 0)
        throw new Error(
          `planDrawSubmissions: meshlet ${id} has bad triStart ${meshlet.triStart}`,
        );
      if (!Number.isInteger(meshlet.triCount) || meshlet.triCount <= 0)
        throw new Error(
          `planDrawSubmissions: meshlet ${id} has bad triCount ${meshlet.triCount}`,
        );
      sorted.push(meshlet);
    }
    sorted.sort((a, b) => a.triStart - b.triStart);
    for (const m of sorted) {
      const first = m.triStart * 3;
      const last = ranges[ranges.length - 1];
      if (last && last.first + last.count === first) {
        last.count += m.triCount * 3;
        last.triangleCount += m.triCount;
      } else {
        ranges.push({
          materialId: batch.materialId,
          first,
          count: m.triCount * 3,
          triangleCount: m.triCount,
        });
      }
    }
    if (lane === "webgl2") {
      out.push({
        lane: "webgl2",
        materialId: batch.materialId,
        draws: ranges,
        multiDraw: opts.multiDraw ?? false,
      });
    } else {
      out.push({
        lane: "webgpu",
        materialId: batch.materialId,
        indirectArgs: ranges.map((r) => ({
          count: r.count,
          instanceCount: 1,
          first: r.first,
          baseVertex: 0,
        })),
      });
    }
  }
  return out;
}

/** WebGL2 constant values (spec) used by the submission executors. */
/** WebGL2 `TRIANGLES` primitive mode. */
export const GL_TRIANGLES = 0x0004;
/** WebGL2 16-bit unsigned index type. */
export const GL_UNSIGNED_SHORT = 0x1401;
/** WebGL2 32-bit unsigned index type. */
export const GL_UNSIGNED_INT = 0x1403;

/**
 * Minimal WebGL2 surface the executor drives. A real
 * `WebGL2RenderingContext` satisfies `drawElements`; `multiDrawElementsANGLE`
 * is the `EXT_multi_draw_elements` entry point, present only when the
 * extension is enabled. `drawElements` offsets are byte offsets
 * (`first * indexSize`).
 */
export interface WebGL2DrawSurface {
  drawElements(mode: number, count: number, type: number, offset: number): void;
  multiDrawElementsANGLE?(
    mode: number,
    type: number,
    offsets: Int32Array,
    counts: Int32Array,
    drawcount: number,
  ): void;
}

/** Minimal WebGPU surface: `drawIndexedIndirect(buffer, byteOffset)`. */
export interface WebGPUDrawSurface {
  drawIndexedIndirect(buffer: Uint32Array, offset: number): void;
}

/**
 * Feature-detect `WEBGL_multi_draw` (#404 leg 2): open a throwaway
 * WebGL2 context and report whether the extension is present, so the
 * proof's `multiDraw` option can fall back to per-range draws when it
 * is absent. Returns false outside a DOM environment (no `document`)
 * or when context creation / extension lookup throws — callers treat
 * false as "per-range fallback", never as an error.
 */
export function detectWebGL2MultiDraw(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    return !!gl && !!gl.getExtension("WEBGL_multi_draw");
  } catch {
    return false;
  }
}

/**
 * Dispatch WebGL2 submissions (#320 follow-on): one `drawElements` per
 * range, or a single `multiDrawElementsANGLE` per submission when the
 * submission asks for multi-draw and the surface offers it (falls back
 * to per-range `drawElements` when the extension is absent — the ranges
 * are identical either way, only the call count changes). Returns the
 * number of GL API calls made. Throws on a non-WebGL2 submission, a
 * submission with no draws, an `indexSize` other than 1, 2, or 4, or a
 * range whose count is not a positive multiple of 3.
 */
export function executeWebGL2Submissions(
  submissions: readonly DrawSubmission[],
  gl: WebGL2DrawSurface,
  opts: { indexSize?: number; indexType?: number } = {},
): number {
  const indexSize = opts.indexSize ?? 2;
  const indexType = opts.indexType ?? GL_UNSIGNED_SHORT;
  if (indexSize !== 1 && indexSize !== 2 && indexSize !== 4)
    throw new Error(`executeWebGL2Submissions: bad indexSize ${indexSize}`);
  let calls = 0;
  for (const sub of submissions) {
    if (sub.lane !== "webgl2")
      throw new Error(`executeWebGL2Submissions: ${sub.lane} submission`);
    if (sub.draws.length === 0)
      throw new Error("executeWebGL2Submissions: no draws");
    for (const range of sub.draws) {
      if (!Number.isInteger(range.first) || range.first < 0)
        throw new Error(`executeWebGL2Submissions: bad first ${range.first}`);
      if (
        !Number.isInteger(range.count) ||
        range.count <= 0 ||
        range.count % 3 !== 0
      )
        throw new Error(`executeWebGL2Submissions: bad count ${range.count}`);
    }
    if (sub.multiDraw && gl.multiDrawElementsANGLE) {
      gl.multiDrawElementsANGLE(
        GL_TRIANGLES,
        indexType,
        Int32Array.from(sub.draws, (d) => d.first * indexSize),
        Int32Array.from(sub.draws, (d) => d.count),
        sub.draws.length,
      );
      calls += 1;
    } else {
      for (const range of sub.draws) {
        gl.drawElements(
          GL_TRIANGLES,
          range.count,
          indexType,
          range.first * indexSize,
        );
        calls += 1;
      }
    }
  }
  return calls;
}

/**
 * Encode one WebGPU submission's indirect-args blocks as a `Uint32Array`
 * of `count, instanceCount, first, baseVertex, firstInstance` quintets
 * (20 bytes/block — the `drawIndexedIndirect` argument layout, W3C
 * WD-webgpu §23.2; `firstInstance` is always 0, `baseVertex` signed,
 * rest unsigned). Throws on a non-WebGPU submission, empty
 * `indirectArgs`, or a block whose count is not a positive multiple of
 * 3, or whose `instanceCount`/`first` is not a non-negative integer, or
 * whose `baseVertex` is not an integer (a `Uint32Array` would otherwise
 * silently wrap/truncate each field).
 */
export function encodeIndirectArgs(
  submission: WebGPUIndirectSubmission,
): Uint32Array {
  if (submission.lane !== "webgpu")
    throw new Error(`encodeIndirectArgs: ${submission.lane} submission`);
  if (submission.indirectArgs.length === 0)
    throw new Error("encodeIndirectArgs: no indirectArgs");
  const out = new Uint32Array(submission.indirectArgs.length * 5);
  submission.indirectArgs.forEach((args, i) => {
    if (
      !Number.isInteger(args.count) ||
      args.count <= 0 ||
      args.count % 3 !== 0
    )
      throw new Error(`encodeIndirectArgs: bad count ${args.count}`);
    if (!Number.isInteger(args.instanceCount) || args.instanceCount < 0)
      throw new Error(
        `encodeIndirectArgs: bad instanceCount ${args.instanceCount}`,
      );
    if (!Number.isInteger(args.first) || args.first < 0)
      throw new Error(`encodeIndirectArgs: bad first ${args.first}`);
    if (!Number.isInteger(args.baseVertex))
      throw new Error(`encodeIndirectArgs: bad baseVertex ${args.baseVertex}`);
    out[i * 5] = args.count;
    out[i * 5 + 1] = args.instanceCount;
    out[i * 5 + 2] = args.first;
    out[i * 5 + 3] = args.baseVertex;
    out[i * 5 + 4] = 0;
  });
  return out;
}

/**
 * Dispatch WebGPU submissions (#320 follow-on): encode each submission
 * once, then one `drawIndexedIndirect(buffer, blockOffset)` per args
 * block. Returns the number of API calls made. Throws on a non-WebGPU
 * submission or a submission with no `indirectArgs`.
 */
export function executeWebGPUSubmissions(
  submissions: readonly DrawSubmission[],
  surface: WebGPUDrawSurface,
): number {
  let calls = 0;
  for (const sub of submissions) {
    if (sub.lane !== "webgpu")
      throw new Error(`executeWebGPUSubmissions: ${sub.lane} submission`);
    if (sub.indirectArgs.length === 0)
      throw new Error("executeWebGPUSubmissions: no indirectArgs");
    const buffer = encodeIndirectArgs(sub);
    sub.indirectArgs.forEach((_args, i) => {
      surface.drawIndexedIndirect(buffer, i * 20);
      calls += 1;
    });
  }
  return calls;
}

/** Per-material drawn-vs-source accounting for a submission set. */
export interface DrawSubmissionReport {
  lane: "webgl2" | "webgpu";
  perMaterial: {
    materialId: string;
    /** API calls for this material (multi-draw counts once per submission). */
    draws: number;
    drawnTriangles: number;
  }[];
  /** API calls across all submissions (multi-draw counts once per submission). */
  totalDrawCalls: number;
  /** Ranges / indirect-args blocks across all submissions. */
  totalRanges: number;
  drawnTriangles: number;
  sourceTriangles: number;
}

/**
 * Report drawn-vs-source + draw calls for a submission set against its
 * plan (#320 acceptance). All submissions must share one lane. Throws
 * on an empty set, a mixed lane, or a range/args block whose count is
 * not a positive multiple of 3.
 */
export function drawSubmissionReport(
  submissions: readonly DrawSubmission[],
  plan: DrawBatchPlan,
): DrawSubmissionReport {
  if (submissions.length === 0)
    throw new Error("drawSubmissionReport: no submissions");
  const lane = submissions[0]!.lane;
  if (submissions.some((s) => s.lane !== lane))
    throw new Error("drawSubmissionReport: mixed lanes");
  const perMaterial: DrawSubmissionReport["perMaterial"] = [];
  const byMaterial = new Map<
    string,
    DrawSubmissionReport["perMaterial"][number]
  >();
  let totalDrawCalls = 0;
  let totalRanges = 0;
  let drawnTriangles = 0;
  for (const sub of submissions) {
    let entry = byMaterial.get(sub.materialId);
    if (!entry) {
      entry = { materialId: sub.materialId, draws: 0, drawnTriangles: 0 };
      byMaterial.set(sub.materialId, entry);
      perMaterial.push(entry);
    }
    const ranges =
      sub.lane === "webgl2"
        ? sub.draws.map((d) => ({
            count: d.count,
            triangleCount: d.triangleCount,
          }))
        : sub.indirectArgs.map((a) => ({
            count: a.count,
            triangleCount: a.count / 3,
          }));
    if (ranges.length === 0) throw new Error("drawSubmissionReport: no ranges");
    for (const r of ranges) {
      if (!Number.isInteger(r.count) || r.count <= 0 || r.count % 3 !== 0)
        throw new Error(`drawSubmissionReport: bad count ${r.count}`);
      if (sub.lane === "webgl2" && r.triangleCount !== r.count / 3)
        throw new Error(
          `drawSubmissionReport: bad triangleCount ${r.triangleCount} for count ${r.count}`,
        );
    }
    const apiCalls = sub.lane === "webgl2" && sub.multiDraw ? 1 : ranges.length;
    entry.draws += apiCalls;
    entry.drawnTriangles += ranges.reduce((s, r) => s + r.triangleCount, 0);
    totalDrawCalls += apiCalls;
    totalRanges += ranges.length;
    drawnTriangles += ranges.reduce((s, r) => s + r.triangleCount, 0);
  }
  return {
    lane,
    perMaterial,
    totalDrawCalls,
    totalRanges,
    drawnTriangles,
    sourceTriangles: plan.sourceTriangles,
  };
}

/** Triangle-count distribution over meshlets (builder report, ADR §4.1). */
export function meshletReport(
  meshlets: readonly Meshlet[],
  cap: number,
): {
  meshletCount: number;
  triangleTotal: number;
  minTriangles: number;
  maxTriangles: number;
  meanTriangles: number;
  atCap: number;
} {
  if (meshlets.length === 0)
    throw new Error("meshletReport: need at least one meshlet");
  if (!Number.isInteger(cap) || cap <= 0)
    throw new RangeError(
      `meshletReport: cap must be a positive integer, got ${cap}`,
    );
  let total = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const m of meshlets) {
    total += m.triCount;
    min = Math.min(min, m.triCount);
    max = Math.max(max, m.triCount);
  }
  // `atCap` counts meshlets at the cap actually used. The cap is a
  // required argument: inferring it from the largest observed triCount
  // reported a lone sub-cap meshlet as atCap: 1 under a cap of 128.
  const atCap = meshlets.filter((m) => m.triCount === cap).length;
  return {
    meshletCount: meshlets.length,
    triangleTotal: total,
    minTriangles: min,
    maxTriangles: max,
    meanTriangles: total / meshlets.length,
    atCap,
  };
}

/** Per-page streaming counters for one drawn set (#401 slice (b)). */
export interface PageDrawCounters {
  /** One entry per page, in build order (contiguous meshlet chunks). */
  pages: {
    index: number;
    /** Meshlets on this page. */
    meshletCount: number;
    /** Covered leaf meshlets on this page. */
    drawnMeshlets: number;
    /** Triangles of the covered leaf meshlets on this page. */
    drawnTriangles: number;
    /** Triangles of every meshlet on this page. */
    triangleTotal: number;
    /** True when at least one meshlet on the page is drawn. */
    touched: boolean;
  }[];
  pageCount: number;
  /** Pages with at least one drawn meshlet. */
  touchedPages: number;
  drawnMeshlets: number;
  drawnTriangles: number;
  /** Triangles across every meshlet. */
  sourceTriangles: number;
  meshletCount: number;
}

/**
 * Streaming page counters (#401 slice (b)): chunk `meshlets` in build
 * order into pages of at most `maxMeshletsPerPage` (the same chunking
 * `buildPagedAsset` applies) and report, per page, how many of its
 * meshlets a drawn set covers and how many triangles those cover.
 * The counters are the day-one streaming evidence: a culled cut must
 * touch fewer pages and draw fewer triangles than the full set, and
 * every page is accounted for (untouched pages report zero, never
 * omitted). Throws on an empty meshlet set, a duplicate or unknown
 * covered id, or a non-positive-integer page size.
 */
export function pageDrawCounters(
  meshlets: readonly Meshlet[],
  coveredLeafIds: readonly string[],
  maxMeshletsPerPage = 32,
): PageDrawCounters {
  if (meshlets.length === 0)
    throw new Error("pageDrawCounters: need at least one meshlet");
  if (!Number.isInteger(maxMeshletsPerPage) || maxMeshletsPerPage <= 0)
    throw new RangeError(
      `pageDrawCounters: maxMeshletsPerPage must be a positive integer, got ${maxMeshletsPerPage}`,
    );
  const byId = new Map(meshlets.map((m) => [m.id, m]));
  const covered = new Set<string>();
  for (const id of coveredLeafIds) {
    if (covered.has(id))
      throw new Error(`pageDrawCounters: duplicate covered meshlet ${id}`);
    if (!byId.has(id))
      throw new Error(
        `pageDrawCounters: covered meshlet ${id} not in meshlets`,
      );
    covered.add(id);
  }
  const pages: PageDrawCounters["pages"] = [];
  let drawnMeshlets = 0;
  let drawnTriangles = 0;
  let sourceTriangles = 0;
  for (let start = 0; start < meshlets.length; start += maxMeshletsPerPage) {
    const slice = meshlets.slice(start, start + maxMeshletsPerPage);
    let pageDrawnMeshlets = 0;
    let pageDrawnTriangles = 0;
    let pageTotal = 0;
    for (const m of slice) {
      pageTotal += m.triCount;
      if (covered.has(m.id)) {
        pageDrawnMeshlets += 1;
        pageDrawnTriangles += m.triCount;
      }
    }
    pages.push({
      index: pages.length,
      meshletCount: slice.length,
      drawnMeshlets: pageDrawnMeshlets,
      drawnTriangles: pageDrawnTriangles,
      triangleTotal: pageTotal,
      touched: pageDrawnMeshlets > 0,
    });
    drawnMeshlets += pageDrawnMeshlets;
    drawnTriangles += pageDrawnTriangles;
    sourceTriangles += pageTotal;
  }
  return {
    pages,
    pageCount: pages.length,
    touchedPages: pages.filter((p) => p.touched).length,
    drawnMeshlets,
    drawnTriangles,
    sourceTriangles,
    meshletCount: meshlets.length,
  };
}

// ---------------------------------------------------------------------------
// Paged cluster asset (slice 2, issue #320, ADR §4.1 builder output).
//
// `buildPagedAsset` turns the slice-1 partition + DAG into a serializable
// paged asset: meshlets chunked into pages (maxMeshletsPerPage each, in
// build order), bounds/spheres stored in a quantized pool relative to a
// scene origin, and a bytes/tri + cluster-distribution report. No
// simplification yet — the DAG error stays the slice-1 bounding-sphere
// proxy until the meshoptimizer lock-border pass lands (slice 3).
// ---------------------------------------------------------------------------

/** Options for `buildPagedAsset`. */
export interface PagedAssetOptions extends MeshletOptions {
  /** Max meshlets per page (default 32). */
  maxMeshletsPerPage?: number;
  /** Grid steps across the scene span for the quantized pool (default 2^16). */
  quantizationSteps?: number;
}

/** Quantized vector: integer grid coordinates relative to the asset origin. */
export interface QuantizedVec {
  x: number;
  y: number;
  z: number;
}

/** Quantized AABB: grid coordinates relative to the asset origin. */
export interface QuantizedAabb {
  min: QuantizedVec;
  max: QuantizedVec;
}

/** Quantized bounding sphere: grid center + radius in grid units. */
export interface QuantizedSphere {
  center: QuantizedVec;
  /** Radius in grid units (world units = radius * header.step). */
  radius: number;
}

/** One meshlet record in the quantized pool. */
export interface SerializedMeshlet {
  id: string;
  materialId: string;
  triStart: number;
  triCount: number;
  bounds: QuantizedAabb;
  sphere: QuantizedSphere;
  /** Normal cone: unit axis + cosine of the widest half-angle. */
  cone: { axis: [number, number, number]; cosAngle: number };
}

/** One DAG node record in the quantized pool. */
export interface SerializedDagNode {
  id: string;
  materialId: string;
  children: string[];
  meshletId: string | null;
  bounds: QuantizedAabb;
  sphere: QuantizedSphere;
  /** Monotone error: bounding-sphere radius (0 for leaves). */
  error: number;
}

/** One page of the asset: a contiguous meshlet range plus a page AABB. */
export interface PagedAssetPage {
  index: number;
  /** Inclusive meshlet index range into `asset.meshlets`. */
  meshletRange: [number, number];
  materialIds: string[];
  triangleTotal: number;
  bounds: QuantizedAabb;
}

/** Serializable paged cluster asset (JSON, deterministic key order). */
export interface PagedClusterAsset {
  format: "candela/paged-clusters";
  version: 1;
  header: {
    meshletCount: number;
    triangleTotal: number;
    pageCount: number;
    maxTriangles: number;
    maxMeshletsPerPage: number;
    /** World-space origin the quantized pool is relative to. */
    origin: [number, number, number];
    /** World units per quantized grid unit. */
    step: number;
    quantizationSteps: number;
    /** Bytes of the serialized asset per input triangle. */
    bytesPerTriangle: number;
    /** Byte length of the serialized asset (UTF-8). */
    serializedBytes: number;
  };
  pages: PagedAssetPage[];
  meshlets: SerializedMeshlet[];
  dag: SerializedDagNode[];
}

function quantizeVec(
  v: readonly [number, number, number],
  origin: readonly [number, number, number],
  step: number,
): QuantizedVec {
  return {
    x: Math.round((v[0] - origin[0]) / step),
    y: Math.round((v[1] - origin[1]) / step),
    z: Math.round((v[2] - origin[2]) / step),
  };
}

function quantizeAabb(
  box: AABB,
  origin: readonly [number, number, number],
  step: number,
): QuantizedAabb {
  return {
    min: quantizeVec(box.min, origin, step),
    max: quantizeVec(box.max, origin, step),
  };
}

function quantizeSphere(
  sphere: { center: [number, number, number]; radius: number },
  origin: readonly [number, number, number],
  step: number,
): QuantizedSphere {
  return {
    center: quantizeVec(sphere.center, origin, step),
    radius: Math.round(sphere.radius / step),
  };
}

/** Decode a quantized vector back to world space (error <= step/2 per axis). */
export function decodeQuantizedVec(
  q: QuantizedVec,
  origin: readonly [number, number, number],
  step: number,
): [number, number, number] {
  return [
    origin[0] + q.x * step,
    origin[1] + q.y * step,
    origin[2] + q.z * step,
  ];
}

/** Decode a quantized AABB back to world space. */
export function decodeQuantizedAabb(
  q: QuantizedAabb,
  origin: readonly [number, number, number],
  step: number,
): AABB {
  return {
    min: decodeQuantizedVec(q.min, origin, step),
    max: decodeQuantizedVec(q.max, origin, step),
  };
}

/**
 * Build a paged cluster asset from positions + triangle groups.
 * Deterministic: same input and options -> byte-identical JSON.
 */
export function buildPagedAsset(
  positions: readonly Vec3[],
  groups: readonly TriangleGroup[],
  options: PagedAssetOptions = {},
): PagedClusterAsset {
  const maxMeshletsPerPage = options.maxMeshletsPerPage ?? 32;
  const quantizationSteps = options.quantizationSteps ?? 2 ** 16;
  if (!Number.isInteger(maxMeshletsPerPage) || maxMeshletsPerPage <= 0)
    throw new RangeError(
      `maxMeshletsPerPage must be a positive integer, got ${maxMeshletsPerPage}`,
    );
  if (!Number.isInteger(quantizationSteps) || quantizationSteps <= 0)
    throw new RangeError(
      `quantizationSteps must be a positive integer, got ${quantizationSteps}`,
    );
  const meshlets = partitionMeshlets(positions, groups, options);
  if (meshlets.length === 0)
    throw new Error("buildPagedAsset: need at least one meshlet");
  const dag = buildDag(meshlets);

  // Origin + step: grid over the union of meshlet bounds.
  const sceneMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const sceneMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const m of meshlets) {
    for (let i = 0; i < 3; i++) {
      sceneMin[i] = Math.min(sceneMin[i]!, m.bounds.min[i]!);
      sceneMax[i] = Math.max(sceneMax[i]!, m.bounds.max[i]!);
    }
  }
  const origin: [number, number, number] = [
    sceneMin[0]!,
    sceneMin[1]!,
    sceneMin[2]!,
  ];
  const span = Math.max(
    sceneMax[0]! - sceneMin[0]!,
    sceneMax[1]! - sceneMin[1]!,
    sceneMax[2]! - sceneMin[2]!,
  );
  // A degenerate (zero-span) scene still needs a positive step.
  const step = span > 0 ? span / quantizationSteps : 1;

  const serializeMeshlets: SerializedMeshlet[] = meshlets.map((m) => ({
    id: m.id,
    materialId: m.materialId,
    triStart: m.triStart,
    triCount: m.triCount,
    bounds: quantizeAabb(m.bounds, origin, step),
    sphere: quantizeSphere(m.sphere, origin, step),
    cone: { axis: m.cone.axis, cosAngle: m.cone.cosAngle },
  }));
  const serializeDag: SerializedDagNode[] = dag.map((n) => ({
    id: n.id,
    materialId: n.materialId,
    children: [...n.children],
    meshletId: n.meshletId,
    bounds: quantizeAabb(n.bounds, origin, step),
    sphere: quantizeSphere(n.sphere, origin, step),
    error: n.error,
  }));

  const pages: PagedAssetPage[] = [];
  for (let start = 0; start < meshlets.length; start += maxMeshletsPerPage) {
    const end = Math.min(start + maxMeshletsPerPage, meshlets.length) - 1;
    const slice = meshlets.slice(start, end + 1);
    let pageBox: AABB = slice[0]!.bounds;
    for (const m of slice.slice(1)) pageBox = unionAabb(pageBox, m.bounds);
    pages.push({
      index: pages.length,
      meshletRange: [start, end],
      materialIds: [...new Set(slice.map((m) => m.materialId))],
      triangleTotal: slice.reduce((s, m) => s + m.triCount, 0),
      bounds: quantizeAabb(pageBox, origin, step),
    });
  }

  const triangleTotal = meshlets.reduce((s, m) => s + m.triCount, 0);
  const asset: PagedClusterAsset = {
    format: "candela/paged-clusters",
    version: 1,
    header: {
      meshletCount: meshlets.length,
      triangleTotal,
      pageCount: pages.length,
      maxTriangles: options.maxTriangles ?? 128,
      maxMeshletsPerPage,
      origin,
      step,
      quantizationSteps,
      bytesPerTriangle: 0,
      serializedBytes: 0,
    },
    pages,
    meshlets: serializeMeshlets,
    dag: serializeDag,
  };
  // Fixed-point stamping: find a byte count `c` such that serializing
  // with header.serializedBytes = c and bytesPerTriangle = c /
  // triangleTotal yields exactly `c` bytes. Stamping changes the
  // header's digit counts — and bytesPerTriangle's repr flips digit
  // count too (8.805 vs 8.81) — so a single two-pass probe measures a
  // placeholder, and a plain iterate can oscillate. Probe candidate
  // counts around the measured length instead.
  const encoder = new TextEncoder();
  const measured = encoder.encode(JSON.stringify(asset)).length;
  let stamped = false;
  for (let delta = 0; delta <= 5 && !stamped; delta++) {
    const candidates =
      delta === 0 ? [measured] : [measured - delta, measured + delta];
    for (const c of candidates) {
      asset.header.serializedBytes = c;
      asset.header.bytesPerTriangle = c / triangleTotal;
      if (encoder.encode(JSON.stringify(asset)).length === c) {
        stamped = true;
        break;
      }
    }
  }
  if (!stamped) {
    // No fixed point in range (unreachable for realistic sizes): stamp
    // the measured length of the current form so the header is close.
    asset.header.serializedBytes = encoder.encode(JSON.stringify(asset)).length;
    asset.header.bytesPerTriangle =
      asset.header.serializedBytes / triangleTotal;
  }
  return asset;
}

/**
 * Parse + validate a serialized paged cluster asset.
 * Throws on bad format/version, duplicate meshlet ids, page ranges that
 * don't tile the meshlet array exactly, per-material triStart gaps/overlaps,
 * page materialIds that don't match the meshlets in range, or dangling DAG
 * references.
 */
export function parsePagedAsset(json: string): PagedClusterAsset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `parsePagedAsset: invalid JSON (${(err as Error).message})`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as { format?: unknown }).format !== "candela/paged-clusters" ||
    (parsed as { version?: unknown }).version !== 1
  ) {
    throw new Error("parsePagedAsset: not a v1 candela/paged-clusters asset");
  }
  const asset = parsed as PagedClusterAsset;
  if (
    !Array.isArray(asset.pages) ||
    !Array.isArray(asset.meshlets) ||
    !Array.isArray(asset.dag) ||
    typeof asset.header !== "object" ||
    asset.header === null
  ) {
    throw new Error("parsePagedAsset: missing pages/meshlets/dag/header");
  }
  const ids = new Set<string>();
  for (const m of asset.meshlets) {
    if (ids.has(m.id))
      throw new Error(`parsePagedAsset: duplicate meshlet id ${m.id}`);
    ids.add(m.id);
  }
  if (asset.header.meshletCount !== asset.meshlets.length)
    throw new Error("parsePagedAsset: header meshletCount mismatch");
  if (asset.header.pageCount !== asset.pages.length)
    throw new Error("parsePagedAsset: header pageCount mismatch");
  // triStart is per-material (partitionMeshlets restarts at 0 per group),
  // so contiguity is tracked per materialId in meshlet-array order.
  const nextTriStart = new Map<string, number>();
  for (const m of asset.meshlets) {
    const expected = nextTriStart.get(m.materialId) ?? 0;
    if (m.triStart !== expected)
      throw new Error(
        `parsePagedAsset: meshlet ${m.id} triStart ${m.triStart} != expected ${expected} for material ${m.materialId}`,
      );
    nextTriStart.set(m.materialId, m.triStart + m.triCount);
  }
  let nextStart = 0;
  for (const page of asset.pages) {
    const [start, end] = page.meshletRange;
    if (start !== nextStart || end < start || end >= asset.meshlets.length)
      throw new Error(
        `parsePagedAsset: page ${page.index} range [${start}, ${end}] does not tile`,
      );
    nextStart = end + 1;
    const pageMeshlets = asset.meshlets.slice(start, end + 1);
    const pageTriangles = pageMeshlets.reduce((sum, m) => sum + m.triCount, 0);
    if (page.triangleTotal !== pageTriangles)
      throw new Error(
        `parsePagedAsset: page ${page.index} triangleTotal ${page.triangleTotal} != meshlet sum ${pageTriangles}`,
      );
    const expectedMaterials = [
      ...new Set(pageMeshlets.map((m) => m.materialId)),
    ].sort();
    const actualMaterials = [...page.materialIds].sort();
    if (
      expectedMaterials.length !== actualMaterials.length ||
      expectedMaterials.some((id, i) => id !== actualMaterials[i])
    )
      throw new Error(
        `parsePagedAsset: page ${page.index} materialIds [${page.materialIds.join(", ")}] != meshlet materials [${expectedMaterials.join(", ")}]`,
      );
  }
  if (nextStart !== asset.meshlets.length)
    throw new Error("parsePagedAsset: pages do not cover every meshlet");
  const meshletTriangles = asset.meshlets.reduce((s, m) => s + m.triCount, 0);
  if (asset.header.triangleTotal !== meshletTriangles)
    throw new Error(
      `parsePagedAsset: header triangleTotal ${asset.header.triangleTotal} != meshlet sum ${meshletTriangles}`,
    );
  const nodeIds = new Set(asset.dag.map((n) => n.id));
  for (const n of asset.dag) {
    for (const child of n.children)
      if (!nodeIds.has(child))
        throw new Error(`parsePagedAsset: node ${n.id} child ${child} missing`);
    if (n.meshletId !== null && !ids.has(n.meshletId))
      throw new Error(
        `parsePagedAsset: node ${n.id} meshlet ${n.meshletId} missing`,
      );
  }
  return asset;
}

// ---------------------------------------------------------------------------
// meshoptimizer simplify pass (slice 3, issue #320).
//
// `simplifyMeshlet` runs MeshoptSimplifier.simplify with LockBorder over
// one triangle range; `buildDagSimplified` replaces the slice-1
// bounding-sphere error proxy with the measured simplify error of the
// merged child ranges, clamped up to the max child error so the DAG
// stays monotone (ADR §4.1). Boundary vertices are locked, so the
// simplified subset keeps the meshlet's silhouette — the property the
// sphere proxy never claimed.
// ---------------------------------------------------------------------------

/** Options for the meshoptimizer simplify pass. */
export interface SimplifyOptions {
  /** Fraction of the input index count to aim for (default 0.5). */
  targetRatio?: number;
  /**
   * Max acceptable geometric error. Omitted = absolute cap
   * `min(0.01, 0.02 / extent)` over the referenced positions
   * (#442; meshoptimizer targetError is relative to primitive
   * extent, so a bare ratio cut inflates large primitives).
   * Explicit 0 = unconstrained, named by the caller.
   */
  targetError?: number;
  /** Extra simplifier flags beyond LockBorder. */
  flags?: Array<
    | "Sparse"
    | "ErrorAbsolute"
    | "Prune"
    | "Regularize"
    | "Permissive"
    | "PreserveFolds"
    | "ErrorClamped"
  >;
}

/**
 * Simplify one triangle range with meshoptimizer (LockBorder on).
 * Returns the simplified index subset and the measured error.
 * A range that cannot be reduced returns the input indices unchanged
 * with error 0 — callers can tell a no-op from a real reduction by
 * comparing lengths.
 */
export async function simplifyMeshlet(
  positions: readonly Vec3[],
  indices: readonly number[],
  options: SimplifyOptions = {},
): Promise<{ indices: number[]; error: number }> {
  const targetRatio = options.targetRatio ?? 0.5;
  if (!(targetRatio > 0 && targetRatio <= 1))
    throw new RangeError(`targetRatio must be in (0, 1], got ${targetRatio}`);
  if (options.targetError !== undefined && !(options.targetError >= 0))
    throw new RangeError(
      `targetError must be >= 0, got ${options.targetError}`,
    );
  if (indices.length % 3 !== 0)
    throw new RangeError(
      `indices length ${indices.length} is not a multiple of 3`,
    );
  for (const idx of indices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= positions.length)
      throw new RangeError(
        `index ${idx} out of range (0..${positions.length - 1})`,
      );
    const p = positions[idx]!;
    if (p.length !== 3 || p.some((c) => !Number.isFinite(c)))
      throw new RangeError(`position ${idx} is not a finite Vec3`);
  }
  if (indices.length === 0) return { indices: [], error: 0 };
  // #442: no targetError named → absolute cap from the referenced
  // positions' extent (max axis span). meshoptimizer targetError is
  // relative to primitive extent, so ratio-only cuts chord large
  // primitives unconstrained. Explicit 0 stays unconstrained.
  let targetError = options.targetError;
  if (targetError === undefined) {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const idx of indices) {
      const p = positions[idx]!;
      for (let c = 0; c < 3; c++) {
        lo[c] = Math.min(lo[c]!, p[c]!);
        hi[c] = Math.max(hi[c]!, p[c]!);
      }
    }
    const span = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!);
    targetError = span > 0 ? Math.min(0.01, 0.02 / span) : 0.01;
  }
  await MeshoptSimplifier.ready;
  // Compact to the vertices this range actually references before
  // calling meshoptimizer. `positions` is the whole scene (Sponza:
  // 202,076 verts) while a low DAG node's merged range references
  // ~150; flattening the full array — and handing meshoptimizer a
  // 202k vertex_count to build its remap/adjacency over — on every
  // one of ~3.6k internal nodes made the cluster proof minutes of
  // main-thread CPU in the Sponza demo, starving the WebGPU proof
  // legs that publish __sponzaReport (self-serve-sponza-webgpu
  // "no __sponzaReport after 2 attempts" on #420/#431 heads, while
  // the 600s crack-check wait passed). Referenced-only compaction
  // keeps the same LockBorder simplify over the same triangles;
  // output indices are mapped back to the caller's numbering.
  const remap = new Map<number, number>();
  const referenced: number[] = [];
  const localIndices = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i]!;
    let local = remap.get(idx);
    if (local === undefined) {
      local = referenced.length;
      remap.set(idx, local);
      referenced.push(idx);
    }
    localIndices[i] = local;
  }
  const flat = new Float32Array(referenced.length * 3);
  for (let i = 0; i < referenced.length; i++) {
    const p = positions[referenced[i]!]!;
    flat[i * 3] = p[0];
    flat[i * 3 + 1] = p[1];
    flat[i * 3 + 2] = p[2];
  }
  // meshoptimizer asserts targetCount % 3 === 0; floor to a triangle
  // multiple (never below one triangle) so non-%6 counts don't assert.
  const targetCount = Math.max(
    3,
    Math.floor((indices.length * targetRatio) / 3) * 3,
  );
  const [out, error] = MeshoptSimplifier.simplify(
    localIndices,
    flat,
    3,
    targetCount,
    targetError,
    ["LockBorder", ...(options.flags ?? [])],
  );
  return {
    indices: Array.from(out, (local) => referenced[local]!),
    error,
  };
}

/**
 * Build the DAG, then replace each internal node's error with the
 * measured simplify error of its children's merged triangle ranges
 * (clamped up to the max child error for monotonicity) and store the
 * simplified index subset on the node when the range actually shrinks.
 * Leaves keep error 0. Returns a new node array; `buildDag` output is
 * untouched.
 */
export async function buildDagSimplified(
  positions: readonly Vec3[],
  groups: readonly TriangleGroup[],
  meshlets: readonly Meshlet[],
  options: SimplifyOptions = {},
): Promise<DagNode[]> {
  const nodes = buildDag(meshlets);
  const groupByMaterial = new Map<string, TriangleGroup>();
  for (const g of groups) {
    if (groupByMaterial.has(g.materialId))
      throw new Error(
        `buildDagSimplified: duplicate materialId ${g.materialId}`,
      );
    groupByMaterial.set(g.materialId, g);
  }
  const meshletById = new Map(meshlets.map((m) => [m.id, m]));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // buildDag returns [...leaves, ...internal in creation order], so a
  // node's children always precede it — track computed errors to clamp
  // against already-replaced child errors, not the sphere proxy.
  const computed = new Map<string, number>();
  // Leaf meshlet ids under a node, in deterministic order.
  const leafMeshlets = (node: DagNode): Meshlet[] => {
    if (node.children.length === 0) {
      const m = node.meshletId ? meshletById.get(node.meshletId) : undefined;
      return m ? [m] : [];
    }
    const out: Meshlet[] = [];
    for (const childId of node.children) {
      const child = byId.get(childId);
      if (child) out.push(...leafMeshlets(child));
    }
    return out;
  };
  const out: DagNode[] = [];
  let simplifiedCount = 0;
  for (const node of nodes) {
    if (node.children.length === 0) {
      computed.set(node.id, 0);
      out.push(node);
      continue;
    }
    const leaves = leafMeshlets(node);
    const group = groupByMaterial.get(node.materialId);
    if (!group || leaves.length === 0) {
      computed.set(node.id, node.error);
      out.push(node);
      continue;
    }
    const merged: number[] = [];
    for (const leaf of leaves) {
      for (let t = 0; t < leaf.triCount; t++) {
        const base = (leaf.triStart + t) * 3;
        merged.push(
          group.indices[base]!,
          group.indices[base + 1]!,
          group.indices[base + 2]!,
        );
      }
    }
    const { indices: simplified, error } = await simplifyMeshlet(
      positions,
      merged,
      options,
    );
    const maxChildError = Math.max(
      0,
      ...node.children.map((id) => computed.get(id) ?? 0),
    );
    const replaced = Math.max(error, maxChildError);
    computed.set(node.id, replaced);
    out.push({
      ...node,
      error: replaced,
      // Only keep the geometry when simplification actually reduced
      // the range — a no-op keeps the leaf-expansion path.
      ...(simplified.length < merged.length
        ? { simplifiedIndices: simplified }
        : {}),
    });
    // Cooperative macrotask yield every 128 internal nodes: each
    // simplifyMeshlet await resolves as a microtask, so without
    // this the whole DAG build is one microtask chain that
    // starves timers, rAF, GPU sample() completions and CDP
    // evaluates for its full duration (Sponza: minutes pre-
    // compaction, ~50s after on a slow VM). Yielding lets a
    // browser caller interleave rendering/proof work; in Node it
    // costs ~14 timer turns for the Sponza DAG. Output unchanged.
    if (++simplifiedCount % 128 === 0)
      await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cluster toggle proof (#388, slice (a) leg 2).
//
// `clusterToggleProof` is the CPU correctness reference for the Sponza
// page toggle: off = whole-primitive draw (every leaf expanded, one
// per-material batch), on = `selectCut` DAG cut at the caller's
// error threshold. Both states are planned with `planDrawBatches`
// and turned into lane submissions with `planDrawSubmissions`, so
// drawn-vs-source and draw-call counters are reported identically
// for WebGL2 (per-material batches) and WebGPU (indirect) — the
// demo publishes these numbers, it does not recompute them.
// ---------------------------------------------------------------------------

/** Drawn-vs-source accounting for one lane of one toggle state. */
export interface ClusterToggleLaneProof {
  lane: "webgl2" | "webgpu";
  /** API calls: multi-draw counts once per submission on WebGL2. */
  drawCalls: number;
  /** Ranges (WebGL2) / indirect-args blocks (WebGPU). */
  totalRanges: number;
  drawnTriangles: number;
  sourceTriangles: number;
  perMaterial: DrawSubmissionReport["perMaterial"];
}

function laneProof(
  lane: "webgl2" | "webgpu",
  plan: DrawBatchPlan,
  meshlets: readonly Meshlet[],
  multiDraw = false,
): ClusterToggleLaneProof {
  if (plan.batches.length === 0) {
    return {
      lane,
      drawCalls: 0,
      totalRanges: 0,
      drawnTriangles: 0,
      sourceTriangles: plan.sourceTriangles,
      perMaterial: [],
    };
  }
  const submissions = planDrawSubmissions(plan, meshlets, lane, {
    multiDraw: lane === "webgl2" && multiDraw,
  });
  const report = drawSubmissionReport(submissions, plan);
  // drawnTriangles is plan-level: `planDrawSubmissions` still expands
  // leaf ranges for every batch (simplified index ranges have no
  // contiguous source-buffer span yet), so a submission-level sum
  // would hide the coarse-cut drop. Call/range counts are submission
  // level; drawn-vs-source is the plan's.
  return {
    lane,
    drawCalls: report.totalDrawCalls,
    totalRanges: report.totalRanges,
    drawnTriangles: plan.drawnTriangles,
    sourceTriangles: report.sourceTriangles,
    perMaterial: report.perMaterial,
  };
}

/** Off/on drawn-vs-source proof for one camera cut. */
export interface ClusterToggleProof {
  sourceTriangles: number;
  leafCount: number;
  off: { webgl2: ClusterToggleLaneProof; webgpu: ClusterToggleLaneProof };
  on: { webgl2: ClusterToggleLaneProof; webgpu: ClusterToggleLaneProof };
  /** sourceTriangles - on.drawnTriangles (both lanes agree). */
  drawnDrop: number;
  /** drawnDrop / sourceTriangles, in [0, 1]. */
  droppedFraction: number;
  /** Nodes emitted by `selectCut` for the on state. */
  emittedNodeCount: number;
  /** Max `node.error` among emitted nodes (0 when all leaves). */
  maxEmittedError: number;
  /** Leaf meshlets covered by the on cut. */
  coveredLeafCount: number;
  /** Streaming page counters for the on cut (#401 slice (b)). */
  onPageCounters: PageDrawCounters;
  /** Streaming page counters for the off (whole-primitive) state. */
  offPageCounters: PageDrawCounters;
  /** Per-material drawable index lists for the on cut, indices into the caller's `positions`. */
  onIndexLists: CutIndexList[];
  /**
   * True when meshlets + DAG came from the identity cache (#452):
   * the camera-independent build was reused and only cut selection
   * re-ran. First call for a (positions, groups, options) triple
   * reports false.
   */
  dagReused: boolean;
}

// #452: meshlets + simplified DAG are camera-independent, but
// `clusterToggleProof` rebuilt both on every call — in CI that was
// the initial cut + doorway re-cut per browser lane (plus the Node
// check), each a full meshoptimizer simplify of the staged asset,
// and the main reason self-serve-cluster ran 20-30m. Cache by input
// identity: callers that re-cut (demo camera moves) pass the same
// `positions`/`groups` arrays, so only `selectCut` re-runs. Inputs
// are treated as immutable once proofed — mutating them in place
// and re-proofing with the same arrays returns the cached DAG;
// pass fresh arrays for changed geometry. WeakMaps so cached DAGs
// die with their inputs.
const dagCache = new WeakMap<
  object,
  WeakMap<
    object,
    Map<string, Promise<{ meshlets: Meshlet[]; nodes: DagNode[] }>>
  >
>();

function cachedDag(
  positions: readonly Vec3[],
  groups: readonly TriangleGroup[],
  maxTriangles: number | undefined,
  simplify: SimplifyOptions,
): {
  dag: Promise<{ meshlets: Meshlet[]; nodes: DagNode[] }>;
  reused: boolean;
} {
  let byGroups = dagCache.get(positions);
  if (!byGroups) {
    byGroups = new WeakMap();
    dagCache.set(positions, byGroups);
  }
  let byOptions = byGroups.get(groups);
  if (!byOptions) {
    byOptions = new Map();
    byGroups.set(groups, byOptions);
  }
  const key = JSON.stringify({ maxTriangles: maxTriangles ?? null, simplify });
  const hit = byOptions.get(key);
  if (hit) return { dag: hit, reused: true };
  const dag = (async () => {
    const meshlets = partitionMeshlets(
      positions,
      groups,
      maxTriangles === undefined ? {} : { maxTriangles },
    );
    if (meshlets.length === 0)
      throw new Error("clusterToggleProof: need at least one meshlet");
    const nodes = await buildDagSimplified(
      positions,
      groups,
      meshlets,
      simplify,
    );
    return { meshlets, nodes };
  })();
  // A failed build must not poison the cache for a retry.
  dag.catch(() => {
    if (byOptions.get(key) === dag) byOptions.delete(key);
  });
  byOptions.set(key, dag);
  return { dag, reused: false };
}

/**
 * Prove the cluster toggle on a scene: build meshlets + a simplified
 * DAG (`buildDagSimplified`, so coarse cuts draw `simplifiedIndices`
 * instead of expanding leaves), then plan both toggle states.
 * `options` carries `CutOptions` plus `maxTriangles` and `simplify`
 * pass-throughs. Throws when a group yields no meshlets.
 */
export async function clusterToggleProof(
  positions: readonly Vec3[],
  groups: readonly TriangleGroup[],
  frustum: Frustum,
  options: CutOptions & {
    maxTriangles?: number;
    simplify?: SimplifyOptions;
    /** WebGL2 `WEBGL_multi_draw` submission for both toggle states. */
    multiDraw?: boolean;
    /** Page size for the streaming page counters (default 32). */
    maxMeshletsPerPage?: number;
  },
): Promise<ClusterToggleProof> {
  // Default to a bounded simplify: unconstrained (targetError 0) returns
  // the full index range with error 0 for large merged ranges, so every
  // cut node stays a per-material root at error 0 and drawn stays at
  // source. A 0.25 world-unit bound gives real simplified ranges on the
  // staged Sponza (drawn 240,610 vs source 459,697, max emitted error
  // 0.12 px at the check camera) while staying well under the 2 px gate.
  const { dag, reused: dagReused } = cachedDag(
    positions,
    groups,
    options.maxTriangles,
    options.simplify ?? { targetRatio: 0.5, targetError: 0.25 },
  );
  const { meshlets, nodes } = await dag;
  const leafNodes = nodes.filter((n) => n.children.length === 0);
  const offPlan = planDrawBatches(nodes, leafNodes, meshlets);
  const cut = selectCut(nodes, frustum, options);
  const onPlan = planDrawBatches(nodes, cut, meshlets);
  const onWebgl2 = laneProof("webgl2", onPlan, meshlets, options.multiDraw);
  const onWebgpu = laneProof("webgpu", onPlan, meshlets);
  if (onWebgl2.drawnTriangles !== onWebgpu.drawnTriangles)
    throw new Error(
      `clusterToggleProof: lane drawn mismatch ${onWebgl2.drawnTriangles} vs ${onWebgpu.drawnTriangles}`,
    );
  const sourceTriangles = onPlan.sourceTriangles;
  const drawnDrop = sourceTriangles - onWebgl2.drawnTriangles;
  return {
    sourceTriangles,
    leafCount: meshlets.length,
    off: {
      webgl2: laneProof("webgl2", offPlan, meshlets, options.multiDraw),
      webgpu: laneProof("webgpu", offPlan, meshlets),
    },
    on: { webgl2: onWebgl2, webgpu: onWebgpu },
    drawnDrop,
    droppedFraction: sourceTriangles > 0 ? drawnDrop / sourceTriangles : 0,
    emittedNodeCount: cut.length,
    maxEmittedError: cut.reduce((m, n) => Math.max(m, n.error), 0),
    coveredLeafCount: onPlan.coveredLeafCount,
    onPageCounters: pageDrawCounters(
      meshlets,
      onPlan.batches.flatMap((b) => b.meshletIds),
      options.maxMeshletsPerPage,
    ),
    offPageCounters: pageDrawCounters(
      meshlets,
      meshlets.map((m) => m.id),
      options.maxMeshletsPerPage,
    ),
    onIndexLists: cutIndexLists(nodes, cut, meshlets, groups),
    dagReused,
  };
}

// ---------------------------------------------------------------------------
// glTF -> paged cluster asset (builder tool, issue #320 acceptance leg 1).
//
// `buildPagedAssetFromGltf` is the offline builder: import a glTF scene
// (embedded base64 buffers or caller-supplied external buffers), bake
// every primitive into world space, merge primitives into per-material
// triangle groups, and emit the paged cluster asset via `buildPagedAsset`
// — meshlets with bounds + normal cone, a per-material DAG with monotone
// error, quantized pools, and a bytes/tri + cluster-distribution report.
// Determinism is inherited from `importGltfScene` (scene order) and
// `buildPagedAsset` (byte-identical JSON on re-run).
// ---------------------------------------------------------------------------

/** Report returned alongside a `buildPagedAssetFromGltf` asset. */
export interface ClusterBuilderReport {
  /** Primitives imported from the scene. */
  primitives: number;
  /** Material ids, first-seen order. */
  materials: string[];
  /** Triangles across all primitives. */
  triangleTotal: number;
  /** Meshlets in the asset. */
  meshletCount: number;
  /** Pages in the asset. */
  pageCount: number;
  /** Serialized bytes per triangle (header value). */
  bytesPerTriangle: number;
  /** Serialized asset byte length (header value). */
  serializedBytes: number;
  /** Cluster distribution over the asset's meshlets. */
  distribution: {
    minTriangles: number;
    maxTriangles: number;
    meanTriangles: number;
    atCap: number;
  };
  /** Triangles per material id, first-seen order. */
  perMaterialTriangles: Record<string, number>;
  /** Warnings from the glTF import (flat normals, skipped features). */
  warnings: string[];
}

/**
 * Build a paged cluster asset from a glTF document.
 *
 * Material identity: a named material groups every primitive that
 * references it (`mat:<name>`); an unnamed material is keyed by
 * mesh + primitive index (`mat:<meshIndex>:<primitiveIndex>`), so
 * unnamed primitives never merge across meshes. World transforms are
 * baked into the positions before partitioning — the asset is in
 * world space, matching `worldBounds` from the import.
 */
export function buildPagedAssetFromGltf(
  jsonText: string,
  externalBuffers: Record<number, ArrayBuffer> = {},
  options: PagedAssetOptions = {},
): { asset: PagedClusterAsset; report: ClusterBuilderReport } {
  const scene = importGltfScene(jsonText, externalBuffers);
  if (scene.meshes.length === 0)
    throw new Error("buildPagedAssetFromGltf: scene has no primitives");

  const positions: Vec3[] = [];
  const groupByMaterial = new Map<string, TriangleGroup>();
  for (const primitive of scene.meshes) {
    const materialId = primitive.material.name
      ? `mat:${primitive.material.name}`
      : `mat:${primitive.meshIndex}:${primitive.primitiveIndex}`;
    const offset = positions.length;
    const { positions: local, indices } = primitive.geometry;
    for (let v = 0; v < local.length; v += 3) {
      const world = transformPoint(primitive.worldMatrix, [
        local[v]!,
        local[v + 1]!,
        local[v + 2]!,
      ]);
      positions.push([world[0], world[1], world[2]]);
    }
    const existing = groupByMaterial.get(materialId);
    const remapped: number[] = [];
    for (const idx of indices) remapped.push(offset + idx);
    if (existing) {
      // Merge into the existing group (same material, later primitive).
      const merged: TriangleGroup = {
        materialId,
        indices: [...existing.indices, ...remapped],
      };
      groupByMaterial.set(materialId, merged);
    } else {
      groupByMaterial.set(materialId, { materialId, indices: remapped });
    }
  }
  const groups = [...groupByMaterial.values()];
  const asset = buildPagedAsset(positions, groups, options);

  const cap = asset.header.maxTriangles;
  const counts = asset.meshlets.map((m) => m.triCount);
  const perMaterialTriangles: Record<string, number> = {};
  for (const g of groups) {
    perMaterialTriangles[g.materialId] =
      (perMaterialTriangles[g.materialId] ?? 0) + g.indices.length / 3;
  }
  return {
    asset,
    report: {
      primitives: scene.meshes.length,
      materials: groups.map((g) => g.materialId),
      triangleTotal: asset.header.triangleTotal,
      meshletCount: asset.header.meshletCount,
      pageCount: asset.header.pageCount,
      bytesPerTriangle: asset.header.bytesPerTriangle,
      serializedBytes: asset.header.serializedBytes,
      distribution: {
        minTriangles: Math.min(...counts),
        maxTriangles: Math.max(...counts),
        meanTriangles: counts.reduce((a, b) => a + b, 0) / counts.length,
        atCap: counts.filter((c) => c === cap).length,
      },
      perMaterialTriangles,
      warnings: scene.warnings,
    },
  };
}
