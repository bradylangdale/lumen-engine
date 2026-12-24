import { describe, expect, it } from "vitest";
import fixture from "../fixtures/pbr-quad.gltf?raw";
import { OrbitCamera } from "./camera";
import { type Capabilities, createRenderDevice } from "./device";
import { ENV_PRESETS, EnvCache, environmentRadiance } from "./env";
import { mat4Multiply } from "./math";
import { ForwardPlusRenderer } from "./renderer";
import {
  createSmokeEnv,
  createSmokeScene,
  smokeDemoLights,
} from "./smoke-demo";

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

describe("M1-8 integrated smoke scene (#44/#61 clusters + #42 env)", () => {
  function integratedRenderer(backend: "webgpu" | "webgl2") {
    const caps = backend === "webgpu" ? webgpuCaps : webgl2Caps;
    const renderer = new ForwardPlusRenderer(
      createRenderDevice(backend, caps),
      { lights: smokeDemoLights() },
    );
    expect(createSmokeScene(renderer, fixture as string)).toEqual([
      "smoke-box",
      "pbr-quad",
    ]);
    return renderer;
  }

  it("WebGPU: smoke scene plans compute clusters over >1 cluster", () => {
    const plan = integratedRenderer("webgpu").planFrame(orbitViewProj());
    expect(plan.backend).toBe("webgpu");
    expect(plan.clusterMode).toBe("compute");
    expect(plan.clusterCompute).toBeDefined();
    expect(plan.clusterTexture).toBeUndefined();
    const occupied = [...(plan.clusters?.counts ?? [])].filter(
      (c) => c > 0,
    ).length;
    expect(occupied).toBeGreaterThan(1);
    expect(plan.passes[0]?.drawCalls).toHaveLength(2);
  });

  it("WebGL2: smoke scene plans CPU texture clusters over >1 cluster", () => {
    const plan = integratedRenderer("webgl2").planFrame(orbitViewProj());
    expect(plan.backend).toBe("webgl2");
    expect(plan.clusterMode).toBe("cpu-texture");
    expect(plan.clusterTexture).toBeDefined();
    expect(plan.clusterCompute).toBeUndefined();
    const occupied = [...(plan.clusters?.counts ?? [])].filter(
      (c) => c > 0,
    ).length;
    expect(occupied).toBeGreaterThan(1);
    expect(plan.passes.map((p) => p.kind)).toEqual(["depthPrepass", "main"]);
  });

  it("cluster assignment agrees across backends", () => {
    const gpu = integratedRenderer("webgpu").planFrame(orbitViewProj());
    const gl = integratedRenderer("webgl2").planFrame(orbitViewProj());
    expect(gl.clusters?.counts).toEqual(gpu.clusters?.counts);
    expect(gl.clusters?.indices).toEqual(gpu.clusters?.indices);
  });

  it("smoke env is cached per scene and feeds metal vs dielectric", () => {
    const cache = new EnvCache();
    const env = createSmokeEnv(cache);
    expect(createSmokeEnv(cache)).toBe(env);
    expect(cache.has("smoke-uniform-env")).toBe(true);

    // Up-facing surface, viewer from -Z (same convention as env.test).
    const metal = environmentRadiance(
      [0, 1, 0],
      [0, 0, -1],
      {
        albedo: [1, 1, 1],
        metalness: ENV_PRESETS.metal.metalness,
        roughness: ENV_PRESETS.metal.roughness,
      },
      env,
    );
    const dielectric = environmentRadiance(
      [0, 1, 0],
      [0, 0, -1],
      {
        albedo: [0.8, 0.2, 0.2],
        metalness: ENV_PRESETS.dielectric.metalness,
        roughness: ENV_PRESETS.dielectric.roughness,
      },
      env,
    );
    // Uniform env: every mip is exactly 1.0. At ndv=0 (normal up,
    // viewer from -Z) Schlick Fresnel is 1 for both, so metal is
    // pure spec = 1.0 and dielectric adds its diffuse term on top
    // (albedo/PI * 1.0), hence dielectric > metal in red and
    // red-dominant. (env.test's spot source makes metal win instead.)
    expect(metal).toEqual([1, 1, 1]);
    expect(dielectric[0]).toBeGreaterThan(metal[0]);
    expect(dielectric[0]).toBeGreaterThan(0);
    expect(dielectric[1]).toBeLessThan(dielectric[0]);

    expect(cache.disposeForScene("smoke")).toBe(1);
    expect(cache.has("smoke-uniform-env")).toBe(false);
  });
});
