/**
 * Backend-neutral math for the M1 scene graph.
 *
 * Matrices are `Float32Array(16)`, column-major (the layout both WebGPU
 * `mat4` uniforms and WebGL2 `uniformMatrix4fv` expect), right-handed,
 * NDC-style clip space. Points are `[x, y, z]` tuples; directions are
 * the same tuple type but transformed with the linear part only.
 */

/** Read-only 3-component vector as a fixed [x, y, z] tuple. */
export type Vec3 = readonly [number, number, number];
/** Mutable 3-component vector as a fixed [x, y, z] tuple. */
export type MutableVec3 = [number, number, number];
/** Euler angles in radians, order (x, y, z). Applied X first, then Y, then Z. */
export type Euler = readonly [number, number, number];

/** Column-major 4x4 matrix stored as a Float32Array. */
export type Mat4 = Float32Array;

/** Return a new identity matrix. */
export function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/** Returns a * b: applying `b` first, then `a` (column-major). */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += a[k * 4 + row]! * b[col * 4 + k]!;
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/** Return a translation matrix for the given offset. */
export function mat4Translation(offset: Vec3): Mat4 {
  const m = mat4Identity();
  m[12] = offset[0];
  m[13] = offset[1];
  m[14] = offset[2];
  return m;
}

/** Return a scaling matrix for the given factors. */
export function mat4Scale(scale: Vec3): Mat4 {
  const m = mat4Identity();
  m[0] = scale[0];
  m[5] = scale[1];
  m[10] = scale[2];
  return m;
}

function rotationX(angle: number): Mat4 {
  const m = mat4Identity();
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}

function rotationY(angle: number): Mat4 {
  const m = mat4Identity();
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}

function rotationZ(angle: number): Mat4 {
  const m = mat4Identity();
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  return m;
}

/** Rotation from Euler angles (radians, x/y/z). Result is Rz * Ry * Rx. */
export function mat4Rotation(euler: Euler): Mat4 {
  return mat4Multiply(
    rotationZ(euler[2]),
    mat4Multiply(rotationY(euler[1]), rotationX(euler[0])),
  );
}

/** Local transform: T * R * S (scale applied first, then rotation, then translation). */
export function mat4FromTRS(
  position: Vec3,
  rotation: Euler,
  scale: Vec3,
): Mat4 {
  const t = mat4Translation(position);
  const r = mat4Rotation(rotation);
  const s = mat4Scale(scale);
  return mat4Multiply(t, mat4Multiply(r, s));
}

/**
 * Perspective projection. Right-handed, near/far planes at positive z
 * distances. `zeroToOne` selects WebGPU-style NDC z in [0, 1] instead of
 * OpenGL-style [-1, 1].
 */
export function mat4Perspective(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
  zeroToOne = false,
): Mat4 {
  if (aspect <= 0 || near <= 0 || far <= near) {
    throw new RangeError("mat4Perspective: need aspect > 0, 0 < near < far");
  }
  const m = new Float32Array(16);
  const f = 1 / Math.tan(fovY / 2);
  m[0] = f / aspect;
  m[5] = f;
  if (zeroToOne) {
    m[10] = far / (near - far);
    m[11] = -1;
    m[14] = (near * far) / (near - far);
  } else {
    m[10] = (far + near) / (near - far);
    m[11] = -1;
    m[14] = (2 * far * near) / (near - far);
  }
  return m;
}

/** Transform a point (w = 1). Throws if the result is at infinity (w = 0). */
export function transformPoint(m: Mat4, p: Vec3): MutableVec3 {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  if (w === 0) throw new Error("transformPoint: point maps to infinity");
  return [
    (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w,
    (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w,
    (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w,
  ];
}

/** Transform a direction (w = 0); result is NOT normalised — caller normalises if needed. */
export function transformDirection(m: Mat4, d: Vec3): MutableVec3 {
  return [
    m[0]! * d[0] + m[4]! * d[1] + m[8]! * d[2],
    m[1]! * d[0] + m[5]! * d[1] + m[9]! * d[2],
    m[2]! * d[0] + m[6]! * d[1] + m[10]! * d[2],
  ];
}

/** Euclidean length of a vector. */
export function vec3Length(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

/** Return a unit-length copy of a vector. Throws on a zero vector. */
export function vec3Normalize(v: Vec3): MutableVec3 {
  const len = vec3Length(v);
  if (len === 0) throw new Error("vec3Normalize: zero vector");
  return [v[0] / len, v[1] / len, v[2] / len];
}
