/**
 * Clustered light culling (issue #44, M1-6).
 *
 * Froxel grid: CLUSTER_X x CLUSTER_Y screen cells x exponential depth
 * slices. Each point light is a sphere; a light belongs to every cluster
 * whose view-space AABB the sphere intersects (sphere-vs-AABB). The
 * result is the offset/count index-buffer layout both backends share:
 *
 *   - WebGPU (Tier 1): a compute module (`clusterAssignmentWgsl`)
 *     with count -> prefix-sum -> fill entry points writes
 *     `indices` + per-cluster `offsets`/`counts` into storage buffers.
 *   - WebGL2 (Tier 0): the CPU assignment is uploaded as a texture
 *     (`encodeClusterTexture`, Forge/Bevy pattern) — one texel per
 *     (cluster, light slot), plus the same offset/count pairs.
 *
 * View-space convention: camera looks along -Z, depth = -z of a
 * view-space point, near/far are positive distances. Light positions
 * are world-space and transformed with the view matrix (rigid; the
 * radius is unchanged by rotation/translation).
 */

import { type Mat4, transformPoint, type Vec3 } from "./math";

/** A point light: world-space position, colour, and intensity. */
export interface PointLight {
  /** World-space position of the light centre. */
  position: Vec3;
  /** Attenuation radius; the light is treated as a sphere of this radius. */
  radius: number;
}

/** Clustered-lighting grid dimensions: screen cells x/y and depth slices. */
export interface ClusterGrid {
  /** Screen cells across (x). */
  clusterX: number;
  /** Screen cells down (y). */
  clusterY: number;
  /** Exponential depth slices between near and far. */
  depthSlices: number;
  /** Vertical FOV in radians (mat4Perspective fovY). */
  fovY: number;
  /** Viewport aspect (width / height). */
  aspect: number;
  /** Near distance, positive. */
  near: number;
  /** Far distance, positive, > near. */
  far: number;
  /**
   * Maximum lights kept per cluster. WebGL2 batches cap at 23
   * (issue acceptance); excess is nearest-first, never silently dropped.
   */
  maxLightsPerCluster: number;
}

/** Default cluster grid (16 x 9 cells, 6 depth slices) for forward+. */
export const DEFAULT_CLUSTER_GRID: ClusterGrid = {
  clusterX: 16,
  clusterY: 9,
  depthSlices: 6,
  fovY: (Math.PI / 3) * 0.5, // 30° — caller overrides per camera
  aspect: 16 / 9,
  near: 0.1,
  far: 100,
  maxLightsPerCluster: 23,
};

/** Throw when any grid dimension is not a positive integer. */
export function validateClusterGrid(grid: ClusterGrid): void {
  for (const [name, v] of [
    ["clusterX", grid.clusterX],
    ["clusterY", grid.clusterY],
    ["depthSlices", grid.depthSlices],
    ["maxLightsPerCluster", grid.maxLightsPerCluster],
  ] as const) {
    if (!Number.isInteger(v) || v <= 0) {
      throw new RangeError(`${name} must be a positive integer, got ${v}`);
    }
  }
  if (!(grid.fovY > 0 && grid.fovY < Math.PI)) {
    throw new RangeError(`fovY must be in (0, pi), got ${grid.fovY}`);
  }
  if (!(grid.aspect > 0)) {
    throw new RangeError(`aspect must be > 0, got ${grid.aspect}`);
  }
  if (!(grid.near > 0 && grid.far > grid.near)) {
    throw new RangeError(
      `need 0 < near < far, got near=${grid.near} far=${grid.far}`,
    );
  }
}

/** Total number of clusters for a grid (x * y * depth slices). */
export function clusterCount(grid: ClusterGrid): number {
  return grid.clusterX * grid.clusterY * grid.depthSlices;
}

/** Flat cluster index: (depthSlice * clusterY + y) * clusterX + x. */
export function clusterIndex(
  grid: ClusterGrid,
  x: number,
  y: number,
  depthSlice: number,
): number {
  return (depthSlice * grid.clusterY + y) * grid.clusterX + x;
}

/**
 * Exponential depth slice boundaries: slice i spans
 * [near * r^i, near * r^(i+1)) with r = (far/near)^(1/slices).
 * Returns slices+1 boundaries.
 */
export function depthSliceBoundaries(grid: ClusterGrid): number[] {
  validateClusterGrid(grid);
  const r = (grid.far / grid.near) ** (1 / grid.depthSlices);
  const out: number[] = [];
  for (let i = 0; i <= grid.depthSlices; i++) {
    out.push(grid.near * r ** i);
  }
  out[grid.depthSlices] = grid.far; // exact far, not r^s rounding
  return out;
}

/** View-space AABB of one cluster (x/y cell at a depth slice). */
export function clusterAabb(
  grid: ClusterGrid,
  x: number,
  y: number,
  depthSlice: number,
): { min: [number, number, number]; max: [number, number, number] } {
  validateClusterGrid(grid);
  const bounds = depthSliceBoundaries(grid);
  const dNear = bounds[depthSlice];
  const dFar = bounds[depthSlice + 1];
  if (dNear === undefined || dFar === undefined)
    throw new RangeError(`depthSlice ${depthSlice} out of bounds`);
  const tanY = Math.tan(grid.fovY / 2);
  // Half-extent at distance d grows linearly with d; use the slice's
  // far face for the x/y extent so the box covers the whole frustum
  // wedge (conservative, no missed lights).
  const halfW = dFar * tanY * grid.aspect;
  const halfH = dFar * tanY;
  const xmin = -halfW + (x / grid.clusterX) * 2 * halfW;
  const xmax = -halfW + ((x + 1) / grid.clusterX) * 2 * halfW;
  // y cell 0 is the top of the screen; view-space y grows up.
  const ymin = -halfH + ((grid.clusterY - 1 - y) / grid.clusterY) * 2 * halfH;
  const ymax = -halfH + ((grid.clusterY - y) / grid.clusterY) * 2 * halfH;
  return {
    min: [xmin, ymin, -dFar],
    max: [xmax, ymax, -dNear],
  };
}

function sphereIntersectsAabb(
  centre: [number, number, number],
  radius: number,
  box: { min: [number, number, number]; max: [number, number, number] },
): boolean {
  const [c0, c1, c2] = centre;
  const [mn0, mn1, mn2] = box.min;
  const [mx0, mx1, mx2] = box.max;
  const cs = [c0, c1, c2];
  const mins = [mn0, mn1, mn2];
  const maxs = [mx0, mx1, mx2];
  let d2 = 0;
  for (let i = 0; i < 3; i++) {
    const c = cs[i] ?? 0;
    const d =
      c < (mins[i] ?? 0)
        ? (mins[i] ?? 0) - c
        : c > (maxs[i] ?? 0)
          ? c - (maxs[i] ?? 0)
          : 0;
    d2 += d * d;
    if (d2 > radius * radius) return false;
  }
  return d2 <= radius * radius;
}

/** Per-cluster light assignment plus the grid it was built for. */
export interface ClusterAssignment {
  grid: ClusterGrid;
  /** Per-cluster light count, length clusterCount(grid). */
  counts: Uint32Array;
  /** Per-cluster start offset into `indices`, same length. */
  offsets: Uint32Array;
  /** Packed light indices, cluster-major, in the order kept per cluster. */
  indices: Uint32Array;
  /** Per-cluster number of lights dropped by the cap (never silent). */
  dropped: Uint32Array;
  /** Total indices packed. */
  total: number;
}

/**
 * CPU assignment (the reference truth; the WebGPU compute pass and the
 * WebGL2 texture upload consume the same layout). `view` is the
 * world->view matrix; identity when lights are already in view space.
 * Within a cluster, lights are kept nearest-first to the cluster
 * centre, so the cap drops the farthest lights.
 */
export function assignLights(
  lights: readonly PointLight[],
  grid: ClusterGrid,
  view: Mat4 = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  ]),
): ClusterAssignment {
  validateClusterGrid(grid);
  for (const [i, light] of lights.entries()) {
    if (!Number.isFinite(light.radius) || light.radius < 0) {
      throw new RangeError(`light ${i} radius must be finite and >= 0`);
    }
  }
  const n = clusterCount(grid);
  const counts = new Uint32Array(n);
  const offsets = new Uint32Array(n);
  const dropped = new Uint32Array(n);
  const packed: number[] = [];
  let cursor = 0;
  for (let slice = 0; slice < grid.depthSlices; slice++) {
    for (let y = 0; y < grid.clusterY; y++) {
      for (let x = 0; x < grid.clusterX; x++) {
        const idx = clusterIndex(grid, x, y, slice);
        offsets[idx] = cursor;
        const box = clusterAabb(grid, x, y, slice);
        const centre: [number, number, number] = [
          (box.min[0] + box.max[0]) / 2,
          (box.min[1] + box.max[1]) / 2,
          (box.min[2] + box.max[2]) / 2,
        ];
        const candidates: { lightIndex: number; dist: number }[] = [];
        for (const [li, light] of lights.entries()) {
          const viewPos = transformPoint(view, light.position);
          if (
            sphereIntersectsAabb(
              [viewPos[0], viewPos[1], viewPos[2]],
              light.radius,
              box,
            )
          ) {
            candidates.push({
              lightIndex: li,
              dist: Math.hypot(
                viewPos[0] - centre[0],
                viewPos[1] - centre[1],
                viewPos[2] - centre[2],
              ),
            });
          }
        }
        candidates.sort(
          (a, b) => a.dist - b.dist || a.lightIndex - b.lightIndex,
        );
        const kept = candidates.slice(0, grid.maxLightsPerCluster);
        dropped[idx] = candidates.length - kept.length;
        counts[idx] = kept.length;
        for (const c of kept) packed.push(c.lightIndex);
        cursor += kept.length;
      }
    }
  }
  return {
    grid,
    counts,
    offsets,
    indices: new Uint32Array(packed),
    dropped,
    total: packed.length,
  };
}

/** Lights assigned to one cluster, in kept (nearest-first) order. */
export function clusterLights(
  assignment: ClusterAssignment,
  index: number,
): number[] {
  const start = assignment.offsets[index] ?? 0;
  return Array.from(
    assignment.indices.subarray(start, start + (assignment.counts[index] ?? 0)),
  );
}

/** Texture index marking an empty slot in the cluster texture. */
export const CLUSTER_TEXTURE_SENTINEL = 0xffffffff;

/**
 * WebGL2 texture encoding (Forge/Bevy pattern): width = number of
 * clusters, height = maxLightsPerCluster. Texel (cluster, slot) holds
 * a light index, or CLUSTER_TEXTURE_SENTINEL for unused slots. The
 * offset/count pairs are returned alongside, exactly as on WebGPU.
 */
export function encodeClusterTexture(assignment: ClusterAssignment): {
  width: number;
  height: number;
  data: Uint32Array;
  offsets: Uint32Array;
  counts: Uint32Array;
} {
  const width = clusterCount(assignment.grid);
  const height = assignment.grid.maxLightsPerCluster;
  const data = new Uint32Array(width * height).fill(CLUSTER_TEXTURE_SENTINEL);
  for (let c = 0; c < width; c++) {
    const start = assignment.offsets[c] ?? 0;
    for (let slot = 0; slot < (assignment.counts[c] ?? 0); slot++) {
      data[c + slot * width] = assignment.indices[start + slot] ?? 0;
    }
  }
  return {
    width,
    height,
    data,
    offsets: assignment.offsets,
    counts: assignment.counts,
  };
}

/**
 * WebGPU compute assignment module (issue #44 / #61): three entry
 * points in one bind group, dispatched in order — `countMain`
 * (one invocation per cluster: raw candidate count into
 * `rawCounts`), `prefixMain` (single invocation: prefix-sum of the
 * capped counts into `offsets`, capped counts into `counts`), and
 * `fillMain` (one invocation per cluster: re-runs the sphere-vs-AABB
 * test and writes kept light indices nearest-first into
 * `indices[offsets[cluster] + slot]`, cap `maxLights`).
 * The CPU `assignLights` is the reference the compute result is
 * checked against; both emit the same offset/count layout.
 */
export function clusterAssignmentWgsl(grid: ClusterGrid): string {
  validateClusterGrid(grid);
  return `// Clustered light assignment (issue #44/#61) — WebGPU compute pass.
// Grid: ${grid.clusterX}x${grid.clusterY} cells, ${grid.depthSlices} exponential depth slices,
// cap ${grid.maxLightsPerCluster} lights/cluster, near ${grid.near} far ${grid.far}.
struct Light { position: vec3<f32>, radius: f32 };
struct Params {
  clusterX: u32, clusterY: u32, depthSlices: u32, maxLights: u32,
  fovY: f32, aspect: f32, near: f32, far: f32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> lights: array<Light>;
@group(0) @binding(2) var<storage, read_write> indices: array<u32>;
@group(0) @binding(3) var<storage, read_write> offsets: array<u32>;
@group(0) @binding(4) var<storage, read_write> counts: array<u32>;
@group(0) @binding(5) var<storage, read_write> rawCounts: array<u32>;
const MAX_LIGHTS: u32 = ${grid.maxLightsPerCluster}u;

fn depthBoundaries(i: u32) -> f32 {
  let r = pow(params.far / params.near, 1.0 / f32(params.depthSlices));
  return params.near * pow(r, f32(i));
}

fn sphereIntersectsAabb(c: vec3<f32>, radius: f32, mn: vec3<f32>, mx: vec3<f32>) -> bool {
  let closest = clamp(c, mn, mx);
  let delta = c - closest;
  return dot(delta, delta) <= radius * radius;
}

// Cluster AABB as [min, max], same tiling as clusterAabb() on the CPU
// (far-face extent, y cell 0 at the top of the screen).
fn clusterBounds(x: u32, y: u32, slice: u32) -> array<vec3<f32>, 2> {
  let dNear = depthBoundaries(slice);
  let dFar = depthBoundaries(slice + 1u);
  let tanY = tan(params.fovY * 0.5);
  let halfW = dFar * tanY * params.aspect;
  let halfH = dFar * tanY;
  let mn = vec3<f32>(
    -halfW + f32(x) / f32(params.clusterX) * 2.0 * halfW,
    -halfH + f32(params.clusterY - 1u - y) / f32(params.clusterY) * 2.0 * halfH,
    -dFar);
  let mx = vec3<f32>(
    -halfW + f32(x + 1u) / f32(params.clusterX) * 2.0 * halfW,
    -halfH + f32(params.clusterY - y) / f32(params.clusterY) * 2.0 * halfH,
    -dNear);
  return array<vec3<f32>, 2>(mn, mx);
}

fn clusterCoords(cluster: u32) -> vec3<u32> {
  let x = cluster % params.clusterX;
  let y = (cluster / params.clusterX) % params.clusterY;
  let slice = cluster / (params.clusterX * params.clusterY);
  return vec3<u32>(x, y, slice);
}

@compute @workgroup_size(64)
fn countMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cluster = gid.x;
  let coords = clusterCoords(cluster);
  if (coords.z >= params.depthSlices) { return; }
  let bounds = clusterBounds(coords.x, coords.y, coords.z);
  var raw: u32 = 0u;
  for (var i: u32 = 0u; i < arrayLength(&lights); i++) {
    if (sphereIntersectsAabb(lights[i].position, lights[i].radius, bounds[0], bounds[1])) {
      raw += 1u;
    }
  }
  rawCounts[cluster] = raw;
}

@compute @workgroup_size(1)
fn prefixMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x != 0u) { return; }
  // Sequential prefix-sum over capped counts: offsets[c] is the
  // start of cluster c in the packed indices array.
  var running: u32 = 0u;
  for (var c: u32 = 0u; c < arrayLength(&rawCounts); c++) {
    let capped = min(rawCounts[c], params.maxLights);
    offsets[c] = running;
    counts[c] = capped;
    running += capped;
  }
}

@compute @workgroup_size(64)
fn fillMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cluster = gid.x;
  let coords = clusterCoords(cluster);
  if (coords.z >= params.depthSlices) { return; }
  let bounds = clusterBounds(coords.x, coords.y, coords.z);
  let centre = (bounds[0] + bounds[1]) * 0.5;
  // Kept candidates, nearest-first to the cluster centre (same order
  // as assignLights). Insertion keeps the array sorted; when full,
  // a candidate replaces the farthest only if it is nearer.
  var keptIdx: array<u32, MAX_LIGHTS>;
  var keptDist: array<f32, MAX_LIGHTS>;
  var kept: u32 = 0u;
  for (var i: u32 = 0u; i < arrayLength(&lights); i++) {
    if (!sphereIntersectsAabb(lights[i].position, lights[i].radius, bounds[0], bounds[1])) {
      continue;
    }
    let dist = length(lights[i].position - centre);
    if (kept < MAX_LIGHTS) {
      var pos = kept;
      while (pos > 0u && keptDist[pos - 1u] > dist) {
        keptDist[pos] = keptDist[pos - 1u];
        keptIdx[pos] = keptIdx[pos - 1u];
        pos -= 1u;
      }
      keptDist[pos] = dist;
      keptIdx[pos] = i;
      kept += 1u;
    } else if (dist < keptDist[MAX_LIGHTS - 1u]) {
      var pos = MAX_LIGHTS - 1u;
      while (pos > 0u && keptDist[pos - 1u] > dist) {
        keptDist[pos] = keptDist[pos - 1u];
        keptIdx[pos] = keptIdx[pos - 1u];
        pos -= 1u;
      }
      keptDist[pos] = dist;
      keptIdx[pos] = i;
    }
  }
  for (var slot: u32 = 0u; slot < kept; slot += 1u) {
    indices[offsets[cluster] + slot] = keptIdx[slot];
  }
}`;
}

/** Pack lights for binding 1: interleaved position (vec3) + radius. */
export function encodeClusterLights(
  lights: readonly PointLight[],
): Float32Array {
  const out = new Float32Array(lights.length * 4);
  for (const [i, light] of lights.entries()) {
    out[i * 4] = light.position[0];
    out[i * 4 + 1] = light.position[1];
    out[i * 4 + 2] = light.position[2];
    out[i * 4 + 3] = light.radius;
  }
  return out;
}

/** Pack the Params uniform for binding 0 (4 x u32, then 4 x f32). */
export function encodeClusterParams(grid: ClusterGrid): Float32Array {
  validateClusterGrid(grid);
  return Float32Array.from([
    grid.clusterX,
    grid.clusterY,
    grid.depthSlices,
    grid.maxLightsPerCluster,
    grid.fovY,
    grid.aspect,
    grid.near,
    grid.far,
  ]);
}

/**
 * Dispatch sizes for the three entry points: count/fill run one
 * workgroup of 64 per 64 clusters; prefix-sum is a single
 * invocation (sequential scan, grid sizes here are small).
 */
export function clusterDispatch(grid: ClusterGrid): {
  workgroupSize: number;
  count: [number, number, number];
  prefix: [number, number, number];
  fill: [number, number, number];
} {
  validateClusterGrid(grid);
  const perCluster = Math.ceil(clusterCount(grid) / 64);
  return {
    workgroupSize: 64,
    count: [perCluster, 1, 1],
    prefix: [1, 1, 1],
    fill: [perCluster, 1, 1],
  };
}

/** Element counts for the storage buffers the passes write. */
export function clusterBufferSizes(grid: ClusterGrid): {
  indices: number;
  offsets: number;
  counts: number;
  rawCounts: number;
} {
  validateClusterGrid(grid);
  const n = clusterCount(grid);
  return {
    indices: n * grid.maxLightsPerCluster,
    offsets: n,
    counts: n,
    rawCounts: n,
  };
}

/**
 * Demo scene for #44/#61: eight view-space point lights spread
 * across the frustum at three depths, radii large enough that
 * many clusters collect several lights — >1 cluster's worth of
 * lights, on both backends. `ForwardPlusRenderer` takes lights in
 * view space (camera at origin, forward -Z).
 */
export function clusterDemoLights(): PointLight[] {
  const ring: [number, number, number][] = [
    [-1.5, 1.0, -5],
    [1.5, 1.0, -5],
    [-1.5, -1.0, -5],
    [1.5, -1.0, -5],
    [0, 2.0, -8],
    [0, -2.0, -8],
    [-2.5, 0, -8],
    [2.5, 0, -8],
  ];
  return ring.map((position) => ({ position, radius: 2.5 }));
}

/**
 * Deterministic many-light scene for #418 scaling (16/64/256): view-space
 * point lights spread across the frustum at depths 4–20, radii 1.5–3.
 * Seeded LCG — same seed, same scene, every run. Light positions stay
 * inside the DEFAULT_CLUSTER_GRID frustum wedge (near 0.1, far 100), so
 * every light hits at least one cluster.
 */
export function manyLightScene(count: number, seed = 418): PointLight[] {
  if (!Number.isInteger(count) || count <= 0) {
    throw new RangeError(`count must be a positive integer, got ${count}`);
  }
  let state = seed >>> 0 || 1;
  const next = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const out: PointLight[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      position: [
        (next() * 2 - 1) * 4,
        (next() * 2 - 1) * 3,
        -(4 + next() * 16),
      ],
      radius: 1.5 + next() * 1.5,
    });
  }
  return out;
}

/**
 * Result of one cluster-assignment dispatch: the buffer set the WGSL
 * passes write, plus the CPU-reference extras (`dropped`, `total`).
 */
export interface ClusterDispatchResult {
  grid: ClusterGrid;
  /** Full-capacity indices buffer (clusterCount x cap), zero past `total`. */
  indices: Uint32Array;
  offsets: Uint32Array;
  counts: Uint32Array;
  /** Raw candidate counts before the per-cluster cap. */
  rawCounts: Uint32Array;
  /** Per-cluster number of lights dropped by the cap (never silent). */
  dropped: Uint32Array;
  /** Total indices written. */
  total: number;
}

/**
 * Options for one cluster-assignment dispatch execution.
 */
export interface ClusterDispatchOptions {
  /** When false, no pass runs: buffers stay zeroed (negative control). */
  dispatch?: boolean;
}

/**
 * Execute the cluster-assignment dispatch in three passes over typed
 * arrays sized by `clusterBufferSizes` — the JS mirror of the three
 * WGSL entry points in `clusterAssignmentWgsl`, usable headless and
 * as the CPU-side execution of the same buffer contract the WebGPU
 * dispatch writes:
 *
 * 1. count — raw candidate count per cluster (sphere vs cluster AABB)
 * 2. prefix — sequential prefix-sum of capped counts into offsets/counts
 * 3. fill — nearest-first insertion into `indices[offsets[c] + slot]`,
 *    strict `>` shift so ties keep the earlier light index (same order
 *    as `assignLights`)
 *
 * Parity with `assignLights` (offsets/counts/indices/dropped) is
 * asserted in tests; this function is the dispatch executor, not a
 * second assignment algorithm.
 */
export function executeClusterAssignment(
  lights: readonly PointLight[],
  grid: ClusterGrid,
  options: ClusterDispatchOptions = {},
): ClusterDispatchResult {
  validateClusterGrid(grid);
  for (const [i, light] of lights.entries()) {
    if (!Number.isFinite(light.radius) || light.radius < 0) {
      throw new RangeError(`light ${i} radius must be finite and >= 0`);
    }
  }
  const sizes = clusterBufferSizes(grid);
  const indices = new Uint32Array(sizes.indices);
  const offsets = new Uint32Array(sizes.offsets);
  const counts = new Uint32Array(sizes.counts);
  const rawCounts = new Uint32Array(sizes.rawCounts);
  const dropped = new Uint32Array(sizes.offsets);
  if (options.dispatch === false) {
    return { grid, indices, offsets, counts, rawCounts, dropped, total: 0 };
  }
  const n = clusterCount(grid);
  const boxes: {
    min: [number, number, number];
    max: [number, number, number];
  }[] = [];
  for (let slice = 0; slice < grid.depthSlices; slice++) {
    for (let y = 0; y < grid.clusterY; y++) {
      for (let x = 0; x < grid.clusterX; x++) {
        boxes.push(clusterAabb(grid, x, y, slice));
      }
    }
  }
  // Pass 1: count.
  for (let c = 0; c < n; c++) {
    const box = boxes[c]!;
    let raw = 0;
    for (const light of lights) {
      if (
        sphereIntersectsAabb(
          [light.position[0], light.position[1], light.position[2]],
          light.radius,
          box,
        )
      )
        raw++;
    }
    rawCounts[c] = raw;
  }
  // Pass 2: prefix-sum of capped counts.
  let running = 0;
  for (let c = 0; c < n; c++) {
    const capped = Math.min(rawCounts[c]!, grid.maxLightsPerCluster);
    offsets[c] = running;
    counts[c] = capped;
    dropped[c] = rawCounts[c]! - capped;
    running += capped;
  }
  // Pass 3: fill, nearest-first insertion per cluster.
  for (let c = 0; c < n; c++) {
    const box = boxes[c]!;
    const centre: [number, number, number] = [
      (box.min[0] + box.max[0]) / 2,
      (box.min[1] + box.max[1]) / 2,
      (box.min[2] + box.max[2]) / 2,
    ];
    const keptIdx: number[] = [];
    const keptDist: number[] = [];
    for (const [li, light] of lights.entries()) {
      if (
        !sphereIntersectsAabb(
          [light.position[0], light.position[1], light.position[2]],
          light.radius,
          box,
        )
      )
        continue;
      const dist = Math.hypot(
        light.position[0] - centre[0],
        light.position[1] - centre[1],
        light.position[2] - centre[2],
      );
      if (keptIdx.length < grid.maxLightsPerCluster) {
        let pos = keptIdx.length;
        while (pos > 0 && keptDist[pos - 1]! > dist) {
          keptDist[pos] = keptDist[pos - 1]!;
          keptIdx[pos] = keptIdx[pos - 1]!;
          pos -= 1;
        }
        keptDist[pos] = dist;
        keptIdx[pos] = li;
      } else if (dist < keptDist[keptIdx.length - 1]!) {
        let pos = keptIdx.length - 1;
        while (pos > 0 && keptDist[pos - 1]! > dist) {
          keptDist[pos] = keptDist[pos - 1]!;
          keptIdx[pos] = keptIdx[pos - 1]!;
          pos -= 1;
        }
        keptDist[pos] = dist;
        keptIdx[pos] = li;
      }
    }
    const start = offsets[c]!;
    for (const [slot, lightIndex] of keptIdx.entries()) {
      indices[start + slot] = lightIndex;
    }
  }
  return { grid, indices, offsets, counts, rawCounts, dropped, total: running };
}

/**
 * Submission cluster light: world-space position + colour for the
 * fragment-shader term (#418). `intensity` defaults to 1.
 */
export interface SubmissionClusterLight {
  position: readonly [number, number, number];
  color: readonly [number, number, number];
  radius: number;
  intensity?: number;
}

/** Pack submission cluster lights for binding 1 of @group(2):
 * 32 bytes each — position vec3 + radius, then colour vec3 + intensity
 * (vec3 slots are 16-byte aligned in WGSL, matching `ClusterLight`). */
export function encodeSubmissionClusterLights(
  lights: readonly SubmissionClusterLight[],
): Float32Array {
  const out = new Float32Array(lights.length * 8);
  for (const [i, light] of lights.entries()) {
    out[i * 8] = light.position[0];
    out[i * 8 + 1] = light.position[1];
    out[i * 8 + 2] = light.position[2];
    out[i * 8 + 3] = light.radius;
    out[i * 8 + 4] = light.color[0];
    out[i * 8 + 5] = light.color[1];
    out[i * 8 + 6] = light.color[2];
    out[i * 8 + 7] = light.intensity ?? 1;
  }
  return out;
}

/** Pack the @group(2) cluster uniform (32 floats): world->view
 * matrix, grid dims (x, y, slices, cap), near/far + enabled flag,
 * then viewport size. `enabled` 0 binds the dummy group so the
 * fragment term is exact-zero on non-cluster frames. */
export function packClusterUniforms(
  grid: ClusterGrid,
  view: Float32Array,
  viewport: readonly [number, number],
  enabled: boolean,
): Float32Array {
  validateClusterGrid(grid);
  if (view.length !== 16) {
    throw new RangeError(
      `packClusterUniforms: view must be 16 floats, got ${view.length}`,
    );
  }
  const out = new Float32Array(32);
  out.set(view.subarray(0, 16), 0);
  out[16] = grid.clusterX;
  out[17] = grid.clusterY;
  out[18] = grid.depthSlices;
  out[19] = grid.maxLightsPerCluster;
  out[20] = grid.near;
  out[21] = grid.far;
  out[22] = enabled ? 1 : 0;
  out[23] = 0;
  out[24] = viewport[0];
  out[25] = viewport[1];
  return out;
}
