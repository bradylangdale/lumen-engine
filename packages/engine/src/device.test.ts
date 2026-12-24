import { describe, expect, it } from "vitest";
import {
  type Capabilities,
  createRenderDevice,
  resolveBackend,
} from "./device";

const webgpuCaps: Capabilities = {
  backend: "webgpu",
  compute: true,
  hdr: true,
  msaa: 4,
  maxLights: 128,
};

const webgl2Caps: Capabilities = {
  backend: "webgl2",
  compute: false,
  hdr: true,
  msaa: 4,
  maxLights: 23,
  maxSamples: 4,
};

describe("resolveBackend", () => {
  it("prefers WebGPU when a device was created", () => {
    expect(
      resolveBackend({
        webgpu: { present: true, device: "ok" },
        webgl2: { present: true },
      }),
    ).toBe("webgpu");
  });

  it("falls back to WebGL2 when WebGPU has no device", () => {
    expect(
      resolveBackend({
        webgpu: { present: true, device: null },
        webgl2: { present: true },
      }),
    ).toBe("webgl2");
  });

  it("returns null instead of silently assuming a backend", () => {
    expect(resolveBackend({})).toBeNull();
    expect(
      resolveBackend({
        webgpu: { present: false },
        webgl2: { present: false },
      }),
    ).toBeNull();
  });

  it("honours an already-decided backend field", () => {
    expect(resolveBackend({ backend: "webgl2" })).toBe("webgl2");
  });
});

describe("devices", () => {
  it("WebGPU device supports compute and storage buffers", () => {
    const device = createRenderDevice("webgpu", webgpuCaps);
    expect(device.kind).toBe("webgpu");
    expect(device.supportsCompute()).toBe(true);
    const buffer = device.createBuffer(new Float32Array([1, 2, 3]), "storage");
    expect(buffer.usage).toBe("storage");
    expect(buffer.byteLength).toBe(12);
  });

  it("WebGPU device without compute rejects storage buffers", () => {
    const device = createRenderDevice("webgpu", {
      ...webgpuCaps,
      compute: false,
    });
    expect(device.supportsCompute()).toBe(false);
    expect(() => device.createBuffer(new Float32Array([1]), "storage")).toThrow(
      /compute/,
    );
  });

  it("WebGL2 device never claims compute or storage", () => {
    const device = createRenderDevice("webgl2", webgl2Caps);
    expect(device.kind).toBe("webgl2");
    expect(device.supportsCompute()).toBe(false);
    expect(() => device.createBuffer(new Float32Array([1]), "storage")).toThrow(
      /WebGL2/,
    );
    expect(device.createVertexBuffer(new Float32Array([1, 2])).byteLength).toBe(
      8,
    );
  });

  it("rejects a backend/capabilities mismatch", () => {
    expect(() => createRenderDevice("webgpu", webgl2Caps)).toThrow(/backend/);
    expect(() => createRenderDevice("webgl2", webgpuCaps)).toThrow(/backend/);
  });

  it("buffer data is copied, not aliased", () => {
    const device = createRenderDevice("webgl2", webgl2Caps);
    const source = new Float32Array([1, 2, 3]);
    const buffer = device.createIndexBuffer(source);
    source[0] = 99;
    expect(new Float32Array(buffer.data)[0]).toBe(1);
  });
});
