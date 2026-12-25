/**
 * Orbit camera + unified pointer/keyboard/touch input (issue #45, M1-7).
 *
 * Spherical orbit state with damping, target/near/far guards, and a
 * lookAt view matrix built from the existing column-major `Mat4` math.
 * No three.js runtime (ADR-002); no DOM dependency beyond Pointer Events
 * in the input layer.
 */
import {
  type Mat4,
  type MutableVec3,
  mat4Identity,
  mat4Perspective,
  type Vec3,
  vec3Length,
  vec3Normalize,
} from "./math";

/** Options for OrbitCamera: target, distances, sensitivity, damping. */
export interface OrbitCameraOptions {
  /** Orbit target in world space. Defaults to the origin. */
  target?: Vec3;
  /** Initial distance from the target. Defaults to 5. */
  distance?: number;
  /** Initial polar angle (radians from +Y axis). Defaults to PI/2. */
  polar?: number;
  /** Initial azimuth (radians around Y, 0 = +Z). Defaults to 0. */
  azimuth?: number;
  /** Minimum distance; clamps dolly/zoom. Defaults to 0.5. */
  minDistance?: number;
  /** Maximum distance; clamps dolly/zoom. Defaults to 100. */
  maxDistance?: number;
  /** Polar guard in radians from each pole. Defaults to 1e-3. */
  polarEpsilon?: number;
  /** Damping factor per second (exponential smoothing). 0 disables damping. */
  damping?: number;
  /** Vertical FOV in radians for the projection matrix. Defaults to PI/3. */
  fovY?: number;
  /** Near plane for the projection matrix. Defaults to 0.1. */
  near?: number;
  /** Far plane for the projection matrix. Defaults to 1000. */
  far?: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function cross(a: Vec3, b: Vec3): MutableVec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/**
 * Spherical orbit camera. `rotateBy`/`dollyBy` move the *goal* state;
 * `update(dt)` damps the live state toward the goal (no-op when damping
 * is 0, in which case goal and live state stay in lockstep).
 */
export class OrbitCamera {
  readonly target: MutableVec3;
  readonly minDistance: number;
  readonly maxDistance: number;
  readonly polarEpsilon: number;
  readonly damping: number;
  readonly fovY: number;
  readonly near: number;
  readonly far: number;

  private goalDistance: number;
  private goalPolar: number;
  private goalAzimuth: number;
  private distance: number;
  private polar: number;
  private azimuth: number;

  constructor(options: OrbitCameraOptions = {}) {
    this.target = options.target
      ? [options.target[0], options.target[1], options.target[2]]
      : [0, 0, 0];
    this.minDistance = options.minDistance ?? 0.5;
    this.maxDistance = options.maxDistance ?? 100;
    this.polarEpsilon = options.polarEpsilon ?? 1e-3;
    this.damping = options.damping ?? 0;
    this.fovY = options.fovY ?? Math.PI / 3;
    this.near = options.near ?? 0.1;
    this.far = options.far ?? 1000;
    if (!(this.minDistance > 0 && this.minDistance < this.maxDistance)) {
      throw new RangeError("OrbitCamera: need 0 < minDistance < maxDistance");
    }
    if (!(this.polarEpsilon > 0 && this.polarEpsilon < Math.PI / 2)) {
      throw new RangeError("OrbitCamera: polarEpsilon must be in (0, PI/2)");
    }
    if (!(this.near > 0 && this.near < this.far)) {
      throw new RangeError("OrbitCamera: need 0 < near < far");
    }
    const start = options.distance ?? 5;
    this.goalDistance = clamp(start, this.minDistance, this.maxDistance);
    this.distance = this.goalDistance;
    const polar = options.polar ?? Math.PI / 2;
    this.goalPolar = clamp(
      polar,
      this.polarEpsilon,
      Math.PI - this.polarEpsilon,
    );
    this.polar = this.goalPolar;
    this.goalAzimuth = options.azimuth ?? 0;
    this.azimuth = this.goalAzimuth;
  }

  /** Live (damped) spherical state. */
  get state(): { distance: number; polar: number; azimuth: number } {
    return {
      distance: this.distance,
      polar: this.polar,
      azimuth: this.azimuth,
    };
  }

  /** Goal state that `update(dt)` damps toward. */
  get goal(): { distance: number; polar: number; azimuth: number } {
    return {
      distance: this.goalDistance,
      polar: this.goalPolar,
      azimuth: this.goalAzimuth,
    };
  }

  /** Rotate the goal by azimuth/polar deltas (radians), polar-guarded. */
  rotateBy(dAzimuth: number, dPolar: number): this {
    this.goalAzimuth += dAzimuth;
    this.goalPolar = clamp(
      this.goalPolar + dPolar,
      this.polarEpsilon,
      Math.PI - this.polarEpsilon,
    );
    return this;
  }

  /** Dolly the goal by a multiplicative factor, distance-clamped. */
  dollyBy(factor: number): this {
    if (!(factor > 0)) throw new RangeError("dollyBy: factor must be > 0");
    this.goalDistance = clamp(
      this.goalDistance * factor,
      this.minDistance,
      this.maxDistance,
    );
    return this;
  }

  /** Set the goal distance directly, clamped to [minDistance, maxDistance]. */
  setDistance(distance: number): this {
    this.goalDistance = clamp(distance, this.minDistance, this.maxDistance);
    return this;
  }

  /** Reset goal (and live state) to the given spherical position. */
  reset(distance?: number, polar?: number, azimuth?: number): this {
    this.goalDistance = clamp(
      distance ?? this.goalDistance,
      this.minDistance,
      this.maxDistance,
    );
    this.goalPolar = clamp(
      polar ?? this.goalPolar,
      this.polarEpsilon,
      Math.PI - this.polarEpsilon,
    );
    this.goalAzimuth = azimuth ?? this.goalAzimuth;
    this.distance = this.goalDistance;
    this.polar = this.goalPolar;
    this.azimuth = this.goalAzimuth;
    return this;
  }

  /**
   * Advance damping toward the goal. With damping > 0, the live state
   * approaches the goal exponentially; `dt` <= 0 is a no-op.
   */
  update(dt: number): this {
    if (this.damping <= 0 || dt <= 0) return this;
    const k = 1 - Math.exp(-this.damping * dt);
    this.distance += (this.goalDistance - this.distance) * k;
    this.polar += (this.goalPolar - this.polar) * k;
    this.azimuth += (this.goalAzimuth - this.azimuth) * k;
    return this;
  }

  /** Camera position in world space (target + spherical offset). */
  getPosition(): MutableVec3 {
    const sinPolar = Math.sin(this.polar);
    return [
      this.target[0] + this.distance * sinPolar * Math.sin(this.azimuth),
      this.target[1] + this.distance * Math.cos(this.polar),
      this.target[2] + this.distance * sinPolar * Math.cos(this.azimuth),
    ];
  }

  /**
   * View matrix looking from the camera position toward the target.
   * Right-handed, column-major, consistent with `math.ts` conventions.
   */
  getViewMatrix(): Mat4 {
    const eye = this.getPosition();
    const forward: MutableVec3 = [
      this.target[0] - eye[0],
      this.target[1] - eye[1],
      this.target[2] - eye[2],
    ];
    const fLen = vec3Length(forward);
    if (fLen === 0) throw new Error("getViewMatrix: camera at target");
    const f = vec3Normalize(forward);
    const worldUp: Vec3 = [0, 1, 0];
    let right = cross(f, worldUp);
    if (vec3Length(right) === 0) {
      // Looking straight up/down the Y axis: fall back to -Z as up reference.
      right = cross(f, [0, 0, -1]);
    }
    const r = vec3Normalize(right);
    const up = cross(r, f);
    const m = mat4Identity();
    // Rotation rows (column-major): x-axis = r, y-axis = up, z-axis = -f.
    m[0] = r[0];
    m[4] = r[1];
    m[8] = r[2];
    m[1] = up[0];
    m[5] = up[1];
    m[9] = up[2];
    m[2] = -f[0];
    m[6] = -f[1];
    m[10] = -f[2];
    // Translation: -dot(axis, eye).
    m[12] = -(r[0] * eye[0] + r[1] * eye[1] + r[2] * eye[2]);
    m[13] = -(up[0] * eye[0] + up[1] * eye[1] + up[2] * eye[2]);
    m[14] = f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2];
    return m;
  }

  /** Perspective projection matrix for the given viewport aspect. */
  getProjectionMatrix(aspect: number, zeroToOne = false): Mat4 {
    return mat4Perspective(this.fovY, aspect, this.near, this.far, zeroToOne);
  }
}

/** Minimal structural subset of a PointerEvent used by OrbitInput. */
export interface PointerLike {
  pointerId: number;
  clientX: number;
  clientY: number;
  isPrimary?: boolean;
}

/** Minimal structural subset of a WheelEvent used by OrbitInput. */
export interface WheelLike {
  deltaY: number;
  preventDefault?: () => void;
}

/** Minimal structural subset of a KeyboardEvent used by OrbitInput. */
export interface KeyLike {
  key: string;
}

/** Pointer/keyboard callback hooks OrbitCamera drives for orbit input. */
export interface OrbitInputCallbacks {
  /** Orbit by azimuth/polar deltas in radians. */
  onOrbit?: (dAzimuth: number, dPolar: number) => void;
  /** Dolly by a multiplicative distance factor. */
  onDolly?: (factor: number) => void;
  /** Reset request (keyboard). */
  onReset?: () => void;
}

/** Target that accepts PointerEvent-style listeners. */
export interface PointerTarget {
  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: unknown,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: unknown,
  ): void;
  setPointerCapture?: (pointerId: number) => void;
  releasePointerCapture?: (pointerId: number) => void;
}

/**
 * Unified input over Pointer Events: drag orbits, wheel zooms, two-pointer
 * pinch dollies, keyboard reset. Works for mouse and touch alike.
 * `pixelsPerRadian` scales pointer deltas into orbit deltas; `zoomPerDelta`
 * scales wheel deltaY into a dolly factor.
 */
export class OrbitInput {
  readonly pixelsPerRadian: number;
  readonly zoomPerDelta: number;
  readonly resetKeys: ReadonlySet<string>;

  private readonly callbacks: OrbitInputCallbacks;
  private pointers = new Map<number, { x: number; y: number }>();
  private lastPinchDistance = 0;
  private attached: Array<[PointerTarget, string, (event: unknown) => void]> =
    [];

  constructor(
    callbacks: OrbitInputCallbacks = {},
    options: {
      pixelsPerRadian?: number;
      zoomPerDelta?: number;
      resetKeys?: readonly string[];
    } = {},
  ) {
    this.callbacks = callbacks;
    this.pixelsPerRadian = options.pixelsPerRadian ?? 200;
    this.zoomPerDelta = options.zoomPerDelta ?? 0.001;
    this.resetKeys = new Set(options.resetKeys ?? ["r", "R", "Home"]);
  }

  /** Single-pointer drag: orbit. Second pointer starts a pinch. */
  handlePointerDown(event: PointerLike): void {
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.pointers.size === 2) {
      const values = [...this.pointers.values()];
      this.lastPinchDistance = Math.hypot(
        values[0]!.x - values[1]!.x,
        values[0]!.y - values[1]!.y,
      );
    }
  }

  handlePointerMove(event: PointerLike): void {
    const prev = this.pointers.get(event.pointerId);
    if (!prev) return;
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.pointers.size === 1) {
      const dx = event.clientX - prev.x;
      const dy = event.clientY - prev.y;
      this.callbacks.onOrbit?.(
        dx / this.pixelsPerRadian,
        dy / this.pixelsPerRadian,
      );
    } else if (this.pointers.size === 2) {
      const values = [...this.pointers.values()];
      const dist = Math.hypot(
        values[0]!.x - values[1]!.x,
        values[0]!.y - values[1]!.y,
      );
      if (this.lastPinchDistance > 0 && dist > 0) {
        this.callbacks.onDolly?.(this.lastPinchDistance / dist);
      }
      this.lastPinchDistance = dist;
    }
  }

  handlePointerUp(event: PointerLike): void {
    this.pointers.delete(event.pointerId);
    if (this.pointers.size < 2) this.lastPinchDistance = 0;
  }

  handlePointerCancel(event: PointerLike): void {
    this.handlePointerUp(event);
  }

  /** Wheel zoom: positive deltaY (scroll down) dollies away. */
  handleWheel(event: WheelLike): void {
    event.preventDefault?.();
    this.callbacks.onDolly?.(Math.exp(event.deltaY * this.zoomPerDelta));
  }

  handleKeyDown(event: KeyLike): void {
    if (this.resetKeys.has(event.key)) this.callbacks.onReset?.();
  }

  /** Wire the handlers to a PointerEvent target; call `detach()` to undo. */
  attach(target: PointerTarget): this {
    const bind = (type: string, handler: (event: unknown) => void): void => {
      target.addEventListener(type, handler);
      this.attached.push([target, type, handler]);
    };
    bind("pointerdown", (e) => this.handlePointerDown(e as PointerLike));
    bind("pointermove", (e) => this.handlePointerMove(e as PointerLike));
    bind("pointerup", (e) => this.handlePointerUp(e as PointerLike));
    bind("pointercancel", (e) => this.handlePointerCancel(e as PointerLike));
    bind("wheel", (e) => this.handleWheel(e as WheelLike));
    bind("keydown", (e) => this.handleKeyDown(e as KeyLike));
    return this;
  }

  detach(): this {
    for (const [target, type, handler] of this.attached) {
      target.removeEventListener(type, handler);
    }
    this.attached = [];
    return this;
  }
}
