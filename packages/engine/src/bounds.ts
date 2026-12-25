import { type Mat4, transformPoint, type Vec3 } from "./math";

/** Axis-aligned bounding box in some (usually world) space. */
export interface AABB {
  min: [number, number, number];
  max: [number, number, number];
}

/** Compute the tight AABB enclosing every given point. Throws on empty input. */
export function aabbFromPoints(points: readonly Vec3[]): AABB {
  if (points.length === 0)
    throw new Error("aabbFromPoints: need at least one point");
  const min: [number, number, number] = [
    points[0]![0],
    points[0]![1],
    points[0]![2],
  ];
  const max: [number, number, number] = [
    points[0]![0],
    points[0]![1],
    points[0]![2],
  ];
  for (const p of points) {
    min[0] = Math.min(min[0], p[0]);
    min[1] = Math.min(min[1], p[1]);
    min[2] = Math.min(min[2], p[2]);
    max[0] = Math.max(max[0], p[0]);
    max[1] = Math.max(max[1], p[1]);
    max[2] = Math.max(max[2], p[2]);
  }
  return { min, max };
}

/** Centre of an AABB as a plain [x, y, z] tuple. */
export function aabbCenter(box: AABB): [number, number, number] {
  return [
    (box.min[0] + box.max[0]) / 2,
    (box.min[1] + box.max[1]) / 2,
    (box.min[2] + box.max[2]) / 2,
  ];
}

/** Extents of an AABB as a plain [x, y, z] tuple. */
export function aabbSize(box: AABB): [number, number, number] {
  return [
    box.max[0] - box.min[0],
    box.max[1] - box.min[1],
    box.max[2] - box.min[2],
  ];
}

/**
 * Transform an AABB by an affine matrix. The result is the smallest AABB
 * enclosing the transformed box (computed from its 8 corners); it is exact
 * for axis-aligned results and conservative otherwise.
 */
export function transformAABB(box: AABB, m: Mat4): AABB {
  const corners: [number, number, number][] = [];
  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        const p = transformPoint(m, [x, y, z]);
        corners.push([p[0], p[1], p[2]]);
      }
    }
  }
  return aabbFromPoints(corners);
}

/** A frustum plane: point on the plane satisfies dot(normal, p) + offset >= 0 inside. */
export interface Plane {
  /** Unit normal pointing into the frustum. */
  normal: [number, number, number];
  /** Plane offset: distance along the normal from the origin. */
  offset: number;
}

/** Six inward-facing planes (left, right, bottom, top, near, far) for frustum culling. */
export interface Frustum {
  /** Six planes: left, right, bottom, top, near, far — all pointing inward. */
  planes: [Plane, Plane, Plane, Plane, Plane, Plane];
}

/**
 * Extract a frustum from a combined view-projection matrix (Gribb/Hartmann).
 * Works for either NDC z convention: near/far planes are taken from the
 * matrix rows, not assumed.
 */
export function frustumFromMatrix(m: Mat4): Frustum {
  const combine = (rowA: number, rowB: number, sign: number): Plane => {
    const normal: [number, number, number] = [
      m[rowA]! + sign * m[rowB]!,
      m[4 + rowA]! + sign * m[4 + rowB]!,
      m[8 + rowA]! + sign * m[8 + rowB]!,
    ];
    const offset = m[12 + rowA]! + sign * m[12 + rowB]!;
    const length = Math.hypot(normal[0], normal[1], normal[2]);
    if (length === 0) throw new Error("frustumFromMatrix: degenerate plane");
    return {
      normal: [normal[0] / length, normal[1] / length, normal[2] / length],
      offset: offset / length,
    };
  };
  // Plane = row3 +/- row0/1/2 (clip-space row 3 is m[3], m[7], m[11], m[15]).
  const planes: [Plane, Plane, Plane, Plane, Plane, Plane] = [
    combine(3, 0, 1), // left
    combine(3, 0, -1), // right
    combine(3, 1, 1), // bottom
    combine(3, 1, -1), // top
    combine(3, 2, 1), // near
    combine(3, 2, -1), // far
  ];
  return { planes };
}

/**
 * Positive-vertex test: true if any corner of the box may be inside the
 * frustum. Conservative only in that a box straddling a plane's positive
 * vertex is kept; no false negatives.
 */
export function frustumIntersectsAABB(frustum: Frustum, box: AABB): boolean {
  for (const plane of frustum.planes) {
    const [nx, ny, nz] = plane.normal;
    const positive: [number, number, number] = [
      nx >= 0 ? box.max[0] : box.min[0],
      ny >= 0 ? box.max[1] : box.min[1],
      nz >= 0 ? box.max[2] : box.min[2],
    ];
    if (
      nx * positive[0] + ny * positive[1] + nz * positive[2] + plane.offset <
      0
    ) {
      return false;
    }
  }
  return true;
}

/** True when a sphere is not fully outside any of the six frustum planes. */
export function frustumIntersectsSphere(
  frustum: Frustum,
  center: Vec3,
  radius: number,
): boolean {
  for (const plane of frustum.planes) {
    const [nx, ny, nz] = plane.normal;
    if (
      nx * center[0] + ny * center[1] + nz * center[2] + plane.offset <
      -radius
    ) {
      return false;
    }
  }
  return true;
}
