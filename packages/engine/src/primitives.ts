/**
 * Primitive geometry generators: box and plane.
 *
 * Both return interleaved-ready, separate position / normal / UV arrays
 * plus a Uint32 index buffer. Vertices are duplicated per face so face
 * normals are exact (no smoothing across edges) and UVs run 0..1 per
 * face — the same layout the later PBR shader pair (#41) consumes.
 */

/** Interleaved-ready geometry: positions, normals, indices. */
export interface GeometryData {
  /** Interleaved-ready vertex positions, 3 floats per vertex. */
  positions: Float32Array;
  /** Per-vertex normals, 3 floats per vertex. */
  normals: Float32Array;
  /** Per-vertex UVs, 2 floats per vertex. */
  uvs: Float32Array;
  /** Triangle indices, 3 per triangle. */
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

function finish(
  positions: number[],
  normals: number[],
  uvs: number[],
  indices: number[],
): GeometryData {
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    vertexCount: positions.length / 3,
    triangleCount: indices.length / 3,
  };
}

/**
 * Axis-aligned box centred at the origin with the given full extents.
 * 24 vertices (4 per face), 12 triangles. Winding is counter-clockwise
 * when viewed from outside; face normals point outward.
 */
export function createBoxGeometry(
  width: number,
  height: number,
  depth: number,
): GeometryData {
  if (width <= 0 || height <= 0 || depth <= 0) {
    throw new RangeError("createBoxGeometry: extents must be > 0");
  }
  const hx = width / 2;
  const hy = height / 2;
  const hz = depth / 2;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Each face: 4 corners (CCW from outside), normal, and UVs 0..1.
  // Face definitions: [normal, corners in CCW order]
  const faces: {
    normal: [number, number, number];
    corners: [number, number, number][];
  }[] = [
    {
      // +Z
      normal: [0, 0, 1],
      corners: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    {
      // -Z
      normal: [0, 0, -1],
      corners: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
    {
      // +X
      normal: [1, 0, 0],
      corners: [
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
      ],
    },
    {
      // -X
      normal: [-1, 0, 0],
      corners: [
        [-hx, -hy, hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [-hx, hy, hz],
      ],
    },
    {
      // +Y
      normal: [0, 1, 0],
      corners: [
        [-hx, hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    {
      // -Y
      normal: [0, -1, 0],
      corners: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
      ],
    },
  ];

  const faceUvs: [number, number][] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];

  faces.forEach((face, faceIndex) => {
    const base = faceIndex * 4;
    face.corners.forEach((corner, i) => {
      positions.push(corner[0], corner[1], corner[2]);
      normals.push(face.normal[0], face.normal[1], face.normal[2]);
      const uv = faceUvs[i]!;
      uvs.push(uv[0], uv[1]);
    });
    // Two triangles, CCW: (0,1,2) and (0,2,3).
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });

  return finish(positions, normals, uvs, indices);
}

/**
 * Plane in the XY plane, centred at the origin, facing +Z.
 * `width` spans X, `height` spans Y. 4 vertices, 2 triangles, UV 0..1.
 */
export function createPlaneGeometry(
  width: number,
  height: number,
): GeometryData {
  if (width <= 0 || height <= 0) {
    throw new RangeError("createPlaneGeometry: extents must be > 0");
  }
  const hw = width / 2;
  const hh = height / 2;
  const positions = [-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0];
  const normals = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  const indices = [0, 1, 2, 0, 2, 3];
  return finish(positions, normals, uvs, indices);
}
