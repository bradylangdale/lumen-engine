import { describe, expect, it } from "vitest";
import { clusterDemoLights } from "./clusters";
import { type Capabilities, createRenderDevice } from "./device";
import { mat4Identity, mat4Multiply, mat4Perspective } from "./math";
import { Node } from "./node";
import { createBoxGeometry } from "./primitives";
import { ForwardPlusRenderer } from "./renderer";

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

function boxNode(name: string, position: [number, number, number] = [0, 0, 0]) {
  const node = new Node(name);
  node.setPosition(position);
  return node;
}

function addBox(
  renderer: ForwardPlusRenderer,
  name: string,
  position?: [number, number, number],
) {
  renderer.add({
    node: boxNode(name, position),
    geometry: createBoxGeometry(1, 1, 1),
    material: { albedo: [0.8, 0.2, 0.2], metalness: 0.9, roughness: 0.4 },
  });
}

describe("ForwardPlusRenderer", () => {
  it("WebGPU (compute) defaults to a single main pass, no depth pre-pass", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
    );
    addBox(renderer, "box");
    const plan = renderer.planFrame();
    expect(plan.backend).toBe("webgpu");
    expect(plan.depthPrepass).toBe(false);
    expect(plan.passes.map((p) => p.kind)).toEqual(["main"]);
    expect(plan.passes[0]!.drawCalls).toHaveLength(1);
    expect(plan.passes[0]!.drawCalls[0]!.vertexCount).toBe(24);
    expect(plan.passes[0]!.drawCalls[0]!.triangleCount).toBe(12);
    expect(plan.hdr).toBe(true);
    expect(plan.colorTargetFormat).toBe("rgba16float");
    expect(plan.shaderSource).toContain("LUMEN_LDR: bool = false");
    expect(plan.culled).toBe(0);
  });

  it("WebGL2 (Tier 0) adds a depth pre-pass before the main pass", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgl2", webgl2Caps),
    );
    addBox(renderer, "box");
    const plan = renderer.planFrame();
    expect(plan.depthPrepass).toBe(true);
    expect(plan.passes.map((p) => p.kind)).toEqual(["depthPrepass", "main"]);
    expect(plan.passes[0]!.drawCalls).toHaveLength(1);
    expect(plan.passes[1]!.drawCalls).toHaveLength(1);
    expect(plan.hdr).toBe(false);
    expect(plan.colorTargetFormat).toBe("rgba8unorm");
    expect(plan.shaderSource).toContain("#define LUMEN_LDR");
    expect(plan.shaderSource).toContain("ACES");
  });

  it("respects an explicit depthPrepass override", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
      { depthPrepass: true },
    );
    addBox(renderer, "box");
    expect(renderer.planFrame().passes.map((p) => p.kind)).toEqual([
      "depthPrepass",
      "main",
    ]);
  });

  it("omits the pre-pass when nothing is visible", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgl2", webgl2Caps),
    );
    const plan = renderer.planFrame();
    expect(plan.passes.map((p) => p.kind)).toEqual(["main"]);
    expect(plan.passes[0]!.drawCalls).toHaveLength(0);
  });

  it("frustum-culls renderables outside the view-projection frustum", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
    );
    addBox(renderer, "near");
    addBox(renderer, "far", [1000, 0, -1000]);
    const viewProj = mat4Multiply(
      mat4Perspective(Math.PI / 3, 1, 0.1, 10),
      mat4Identity(),
    );
    const plan = renderer.planFrame(viewProj);
    expect(plan.culled).toBe(1);
    expect(plan.passes[0]!.drawCalls.map((d) => d.name)).toEqual(["near"]);
  });

  it("captures the node's world matrix in the draw call", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
    );
    const node = boxNode("moved", [5, 0, 0]);
    renderer.add({
      node,
      geometry: createBoxGeometry(1, 1, 1),
      material: { albedo: [1, 1, 1], metalness: 0, roughness: 1 },
    });
    const draw = renderer.planFrame().passes[0]!.drawCalls[0]!;
    expect(draw.worldMatrix[12]).toBeCloseTo(5);
  });

  it("reports clustered lights as compute on WebGPU and cpu-texture on WebGL2", () => {
    const lights = [{ position: [0, 0, -4] as const, radius: 100 }];
    const gpu = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
      { lights },
    );
    addBox(gpu, "box");
    const gpuPlan = gpu.planFrame();
    expect(gpuPlan.clusterMode).toBe("compute");
    expect(gpuPlan.clusters?.total).toBeGreaterThan(0);

    const gl = new ForwardPlusRenderer(
      createRenderDevice("webgl2", webgl2Caps),
      { lights },
    );
    addBox(gl, "box");
    const glPlan = gl.planFrame();
    expect(glPlan.clusterMode).toBe("cpu-texture");
    // Same offset/count layout on both backends.
    expect(glPlan.clusters?.counts).toEqual(gpuPlan.clusters?.counts);
    expect(glPlan.clusters?.indices).toEqual(gpuPlan.clusters?.indices);
  });

  it("dispatches WebGPU compute and uploads a WebGL2 texture for the demo scene", () => {
    const lights = clusterDemoLights();
    const gpu = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
      { lights },
    );
    addBox(gpu, "box");
    const gpuPlan = gpu.planFrame();
    expect(gpuPlan.clusterCompute?.entryPoints).toEqual({
      count: "countMain",
      prefix: "prefixMain",
      fill: "fillMain",
    });
    expect(gpuPlan.clusterCompute?.dispatch.count).toEqual([14, 1, 1]);
    expect(gpuPlan.clusterCompute?.dispatch.prefix).toEqual([1, 1, 1]);
    expect(gpuPlan.clusterCompute?.shader).toContain(
      "indices[offsets[cluster] + slot]",
    );
    expect(gpuPlan.clusterCompute?.capacity).toEqual({
      indices: 864 * 23,
      clusters: 864,
    });
    expect(gpuPlan.clusterCompute?.buffers.indices.byteLength).toBe(
      864 * 23 * 4,
    );
    expect(gpuPlan.clusterCompute?.buffers.lights.byteLength).toBe(
      lights.length * 16,
    );
    expect(gpuPlan.clusterCompute?.buffers.params.byteLength).toBe(32);
    expect(gpuPlan.clusterTexture).toBeUndefined();
    expect(gpuPlan.clusters?.total).toBeGreaterThan(0);

    const gl = new ForwardPlusRenderer(
      createRenderDevice("webgl2", webgl2Caps),
      { lights },
    );
    addBox(gl, "box");
    const glPlan = gl.planFrame();
    expect(glPlan.clusterCompute).toBeUndefined();
    expect(glPlan.clusterTexture?.width).toBe(864);
    expect(glPlan.clusterTexture?.height).toBe(23);
    expect(glPlan.clusterTexture?.data.length).toBe(864 * 23);
    expect(glPlan.clusterTexture?.counts).toEqual(gpuPlan.clusters?.counts);
    expect(glPlan.clusters?.indices).toEqual(gpuPlan.clusters?.indices);
  });

  it("omits clusters when no lights are given", () => {
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
    );
    addBox(renderer, "box");
    const plan = renderer.planFrame();
    expect(plan.clusters).toBeUndefined();
    expect(plan.clusterMode).toBeUndefined();
  });
  it("records fps and draw-call counters, and publishes __lumen globals", () => {
    let t = 0;
    const renderer = new ForwardPlusRenderer(
      createRenderDevice("webgpu", webgpuCaps),
      { now: () => (t += 50) },
    );
    addBox(renderer, "box");
    renderer.renderFrame();
    const plan = renderer.renderFrame();
    expect(plan.frame).toBe(1);
    const stats = renderer.getStats();
    expect(stats.frame).toBe(1);
    expect(stats.drawCalls).toBe(1);
    expect(stats.triangles).toBe(12);
    expect(stats.fps).toBeCloseTo(20);
    const target: Record<string, unknown> = {};
    renderer.installDebugGlobals(target);
    expect(target.__lumen).toEqual(stats);
    expect(target.__lumenFps).toBeCloseTo(20);
    expect(target.__lumenDrawCalls).toBe(1);
    expect(target.__lumenFrame).toBe(1);
    expect(target.__lumenTriangles).toBe(12);
  });
});
