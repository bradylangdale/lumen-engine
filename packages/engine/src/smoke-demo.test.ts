import { describe, expect, it } from "vitest";
import fixture from "../fixtures/pbr-quad.gltf?raw";
import { OrbitCamera } from "./camera";
import { type Capabilities, createRenderDevice } from "./device";
import { mat4Multiply } from "./math";
import { ForwardPlusRenderer } from "./renderer";
import { createSmokeScene } from "./smoke-demo";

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
  hdr: false,
  msaa: 4,
  maxLights: 23,
  maxSamples: 4,
};

function smokeRenderer(
  backend: "webgpu" | "webgl2",
  now?: () => number,
): ForwardPlusRenderer {
  const caps = backend === "webgpu" ? webgpuCaps : webgl2Caps;
  const renderer = new ForwardPlusRenderer(
    createRenderDevice(backend, caps),
    now ? { now } : {},
  );
  expect(createSmokeScene(renderer, fixture as string)).toEqual([
    "smoke-box",
    "pbr-quad",
  ]);
  return renderer;
}

function orbitViewProj(aspect = 16 / 9): ReturnType<typeof mat4Multiply> {
  const cam = new OrbitCamera({ distance: 5 });
  return mat4Multiply(cam.getProjectionMatrix(aspect), cam.getViewMatrix());
}

describe("M1-8 smoke demo scene", () => {
  it("registers primitive box + glTF quad (2 renderables)", () => {
    const renderer = smokeRenderer("webgpu");
    expect(renderer.renderableCount).toBe(2);
  });

  it("Tier 1 (WebGPU): single main pass, HDR float target, 2 draw calls", () => {
    const plan = smokeRenderer("webgpu").planFrame(orbitViewProj());
    expect(plan.backend).toBe("webgpu");
    expect(plan.depthPrepass).toBe(false);
    expect(plan.passes.map((p) => p.kind)).toEqual(["main"]);
    const main = plan.passes[0];
    expect(main?.kind).toBe("main");
    expect(main?.drawCalls.map((d) => d.name)).toEqual([
      "smoke-box",
      "pbr-quad",
    ]);
    expect(main?.drawCalls[0]?.triangleCount).toBe(12);
    expect(main?.drawCalls[1]?.triangleCount).toBe(2);
    expect(plan.hdr).toBe(true);
    expect(plan.colorTargetFormat).toBe("rgba16float");
    expect(plan.culled).toBe(0);
  });

  it("Tier 0 (WebGL2): depth pre-pass + main, LDR ACES, 2 draw calls each", () => {
    const plan = smokeRenderer("webgl2").planFrame(orbitViewProj());
    expect(plan.depthPrepass).toBe(true);
    expect(plan.passes.map((p) => p.kind)).toEqual(["depthPrepass", "main"]);
    for (const pass of plan.passes) {
      expect(pass.drawCalls).toHaveLength(2);
    }
    expect(plan.hdr).toBe(false);
    expect(plan.colorTargetFormat).toBe("rgba8unorm");
    expect(plan.shaderSource).toContain("#define LUMEN_LDR");
    expect(plan.shaderSource).toContain("ACES");
  });

  it("renderFrame reports fps/drawCalls and publishes debug globals", () => {
    const times = [0, 16.6, 33.2];
    let tick = 0;
    const renderer = smokeRenderer(
      "webgpu",
      () => times[Math.min(tick++, times.length - 1)] ?? 0,
    );
    renderer.renderFrame(orbitViewProj());
    expect(renderer.getStats().fps).toBe(0);
    renderer.renderFrame(orbitViewProj());
    const stats = renderer.getStats();
    expect(stats.frame).toBe(1);
    expect(stats.fps).toBeCloseTo(1000 / 16.6, 4);
    expect(stats.drawCalls).toBe(2);
    expect(stats.triangles).toBe(14);

    const globals: Record<string, unknown> = {};
    renderer.installDebugGlobals(globals);
    expect(globals.__lumen).toEqual(stats);
    expect(globals.__lumenFps).toBeCloseTo(1000 / 16.6, 4);
    expect(globals.__lumenDrawCalls).toBe(2);
    expect(globals.__lumenFrame).toBe(1);
    expect(globals.__lumenTriangles).toBe(14);
  });

  it("frustum culling drops renderables behind the camera", () => {
    // Camera orbits a target 10 units on the far side of the scene,
    // so the camera sits behind the renderables, looking away from them.
    const cam = new OrbitCamera({ distance: 5, target: [0, 0, -10] });
    const plan = smokeRenderer("webgpu").planFrame(
      mat4Multiply(cam.getProjectionMatrix(16 / 9), cam.getViewMatrix()),
    );
    expect(plan.culled).toBe(2);
    expect(plan.passes[0]?.drawCalls).toHaveLength(0);
  });
});
