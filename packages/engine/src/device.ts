/**
 * Backend-neutral RenderDevice abstraction.
 *
 * The #2 capability probe (spikes/m0/index.html) reports `backend`,
 * `compute`, `hdr`, and `msaa`; `resolveBackend()` picks WebGPU first
 * and falls back to WebGL2, returning `null` when neither is present
 * instead of silently assuming a backend. `createRenderDevice()` then
 * builds the matching device implementation.
 *
 * Devices are deliberately thin at M1-1: they own capability truth and
 * buffer bookkeeping. Native GPU objects (GPUDevice / WebGL context)
 * are attached by the renderer (#43) once a canvas exists; buffer
 * creation validates usage against the backend so a WebGL2 device can
 * never claim a compute/storage buffer it cannot back.
 */

/** Render backend: WebGPU primary, WebGL2 fallback. */
export type Backend = "webgpu" | "webgl2";

/** Feature set a backend reports (compute, HDR, MSAA, etc.). */
export interface Capabilities {
  backend: Backend;
  compute: boolean;
  hdr: boolean;
  /** MSAA sample count the backend supports (e.g. 4). */
  msaa: number;
  maxLights: number;
  /** Present when the probe measured a WebGL2 `MAX_SAMPLES` value. */
  maxSamples?: number;
}

/** How a buffer is consumed: vertex, index, storage, or uniform. */
export type BufferUsage = "vertex" | "index" | "storage" | "uniform";

/** Opaque handle to a buffer on a specific backend. */
export interface BufferHandle {
  kind: Backend;
  usage: BufferUsage;
  byteLength: number;
  /** The uploaded data, retained so headless tests can read it back. */
  data: ArrayBuffer;
}

/** Backend-agnostic device: kind, capabilities, and buffer management. */
export interface RenderDevice {
  readonly kind: Backend;
  readonly capabilities: Capabilities;
  supportsCompute(): boolean;
  createBuffer(data: ArrayBufferView, usage: BufferUsage): BufferHandle;
  createVertexBuffer(data: ArrayBufferView): BufferHandle;
  createIndexBuffer(data: ArrayBufferView): BufferHandle;
}

function requireBackend(
  actual: Backend,
  expected: Backend,
  className: string,
): void {
  if (actual !== expected) {
    throw new Error(
      `${className} requires backend "${expected}", got "${actual}"`,
    );
  }
}

function byteLengthOf(data: ArrayBufferView): number {
  return data.byteLength;
}

function copyBytes(data: ArrayBufferView): ArrayBuffer {
  const copy = new ArrayBuffer(data.byteLength);
  new Uint8Array(copy).set(
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  );
  return copy;
}

abstract class BaseDevice implements RenderDevice {
  abstract readonly kind: Backend;
  readonly capabilities: Capabilities;

  protected constructor(capabilities: Capabilities) {
    this.capabilities = capabilities;
  }

  abstract supportsCompute(): boolean;

  protected checkUsage(_usage: BufferUsage): void {
    // Default: every backend accepts vertex/index/uniform.
  }

  createBuffer(data: ArrayBufferView, usage: BufferUsage): BufferHandle {
    this.checkUsage(usage);
    return {
      kind: this.kind,
      usage,
      byteLength: byteLengthOf(data),
      data: copyBytes(data),
    };
  }

  createVertexBuffer(data: ArrayBufferView): BufferHandle {
    return this.createBuffer(data, "vertex");
  }

  createIndexBuffer(data: ArrayBufferView): BufferHandle {
    return this.createBuffer(data, "index");
  }
}

/** WebGPU device: compute + storage buffers available when the probe says so. */
export class WebGPUDevice extends BaseDevice {
  readonly kind: Backend = "webgpu";

  constructor(capabilities: Capabilities) {
    super(capabilities);
    requireBackend(capabilities.backend, "webgpu", "WebGPUDevice");
  }

  supportsCompute(): boolean {
    return this.capabilities.compute;
  }

  protected override checkUsage(usage: BufferUsage): void {
    if (usage === "storage" && !this.capabilities.compute) {
      throw new Error(
        "WebGPUDevice: storage buffer requested but probe reports no compute",
      );
    }
  }
}

/** WebGL2 device: no compute, no storage buffers — cluster assignment stays on the CPU (#44). */
export class WebGL2Device extends BaseDevice {
  readonly kind: Backend = "webgl2";

  constructor(capabilities: Capabilities) {
    super(capabilities);
    requireBackend(capabilities.backend, "webgl2", "WebGL2Device");
  }

  supportsCompute(): boolean {
    return false;
  }

  protected override checkUsage(usage: BufferUsage): void {
    if (usage === "storage") {
      throw new Error(
        "WebGL2Device: no storage buffers (WebGL2 has no compute; see #44)",
      );
    }
  }
}

/** What the M0 WebGPU probe observed (presence, device, limits). */
export interface ProbeWebGPUReport {
  present?: boolean;
  /** The spike sets `device: 'ok'` when a GPUDevice was created. */
  device?: string | null;
}

/** What the M0 WebGL2 probe observed (presence, version). */
export interface ProbeWebGL2Report {
  present?: boolean;
}

/** Combined M0 backend probe results. */
export interface ProbeReport {
  webgpu?: ProbeWebGPUReport | null;
  webgl2?: ProbeWebGL2Report | null;
  /** Fallback shape: a probe that already decided. */
  backend?: Backend | null;
}

/**
 * Pick a backend from a #2 probe report. WebGPU wins when a device was
 * created; otherwise WebGL2 when present; otherwise `null` — never a
 * silent default.
 */
export function resolveBackend(report: ProbeReport): Backend | null {
  // `present` only means `navigator.gpu` exists; a device counts only
  // when requestDevice succeeded (`device: 'ok'`, as in the #2 spike).
  if (report.webgpu?.device === "ok") {
    return "webgpu";
  }
  if (report.webgl2?.present === true) {
    return "webgl2";
  }
  return report.backend ?? null;
}

/** Build the device for a resolved backend. Throws if the backend disagrees with capabilities. */
export function createRenderDevice(
  backend: Backend,
  capabilities: Capabilities,
): RenderDevice {
  if (capabilities.backend !== backend) {
    throw new Error(
      `createRenderDevice: capabilities.backend "${capabilities.backend}" != requested "${backend}"`,
    );
  }
  return backend === "webgpu"
    ? new WebGPUDevice(capabilities)
    : new WebGL2Device(capabilities);
}
