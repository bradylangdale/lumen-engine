/**
 * Forward+ renderer skeleton (issue #43, M1-5).
 *
 * One pass, no light culling yet: every visible renderable is drawn in
 * a single main pass through the M1-3 PBR shader pair. On Tier 0 /
 * mobile (WebGL2, or a backend without compute) a single depth
 * pre-pass runs first so the main pass can early-reject against depth.
 *
 * The renderer is headless-verifiable like the rest of the engine:
 * `add()` uploads geometry through the RenderDevice once and caches
 * the local-space AABB; `planFrame()` resolves world matrices,
 * frustum-culls against a view-projection matrix when one is given,
 * and returns the pass/draw-call plan. A real GPU submission layer
 * (#46 smoke demo) consumes the plan; `renderFrame()` additionally
 * records fps and draw-call counters exposed via `getStats()` and
 * the `window.__lumen*__` debug contract (`installDebugGlobals`).
 */

import {
  type AABB,
  aabbFromPoints,
  frustumFromMatrix,
  frustumIntersectsAABB,
  transformAABB,
} from "./bounds";
import type { Backend, BufferHandle, RenderDevice } from "./device";
import type { Mat4, Vec3 } from "./math";
import type { Node } from "./node";
import { type PBRParams, resolveColorTarget } from "./pbr";
import {
  DEFAULT_CLUSTER_GRID,
  type ClusterAssignment,
  type ClusterGrid,
  type PointLight,
  assignLights,
} from "./clusters";
import type { GeometryData } from "./primitives";
import { glslPbrFor, wgslPbrFor } from "./shaders";

export interface Renderable {
  /** Scene-graph node owning the transform. */
  node: Node;
  geometry: GeometryData;
  material: PBRParams;
}

export interface DrawCall {
  /** Name of the renderable's node (stable for stats/diagnostics). */
  name: string;
  vertexBuffer: BufferHandle;
  indexBuffer: BufferHandle;
  /** World matrix captured when the plan was built. */
  worldMatrix: Mat4;
  vertexCount: number;
  triangleCount: number;
  indexCount: number;
}

export type PassKind = "depthPrepass" | "main";

export interface PassPlan {
  kind: PassKind;
  drawCalls: DrawCall[];
  /** Total index count across the pass's draw calls. */
  indexCount: number;
  triangleCount: number;
}

export interface FramePlan {
  /** Frame number this plan belongs to (0-based). */
  frame: number;
  backend: Backend;
  /** Depth pre-pass included (Tier 0 / mobile path). */
  depthPrepass: boolean;
  passes: PassPlan[];
  /** Renderables skipped by frustum culling this frame. */
  culled: number;
  colorTargetFormat: "rgba16float" | "rgba8unorm";
  /** HDR float target: tonemap happens at display, not in the shader. */
  hdr: boolean;
  /** PBR shader source selected for this backend / target format. */
  shaderSource: string;
  /** Clustered light assignment (#44), present when lights were given. */
  clusters?: ClusterAssignment;
  /** How the cluster layout is produced: compute pass or CPU texture. */
  clusterMode?: "compute" | "cpu-texture";
}

export interface RendererStats {
  frame: number;
  /** Frames per second, measured over the renderer's clock window. */
  fps: number;
  drawCalls: number;
  triangles: number;
  culled: number;
}

export interface RendererOptions {
  /** Override the Tier-0 default (WebGL2 / no compute → pre-pass on). */
  depthPrepass?: boolean;
  /** Clock for fps measurement; defaults to performance.now. */
  now?: () => number;
  /** Point lights for clustered culling (#44), in view space (camera at origin, forward -Z). */
  lights?: readonly PointLight[];
  /** Froxel grid for #44. Defaults to DEFAULT_CLUSTER_GRID when lights given. */
  clusterGrid?: ClusterGrid;
}

interface Entry {
  renderable: Renderable;
  vertexBuffer: BufferHandle;
  indexBuffer: BufferHandle;
  localAabb: AABB;
}

function positionsToPoints(geometry: GeometryData): Vec3[] {
  const points: Vec3[] = [];
  for (let i = 0; i < geometry.positions.length; i += 3) {
    points.push([
      geometry.positions[i]!,
      geometry.positions[i + 1]!,
      geometry.positions[i + 2]!,
    ]);
  }
  return points;
}

export class ForwardPlusRenderer {
  private readonly device: RenderDevice;
  private readonly entries: Entry[] = [];
  private readonly depthPrepass: boolean;
  private readonly now: () => number;
  private readonly lights: readonly PointLight[];
  private readonly clusterGrid: ClusterGrid | undefined;
  private frame = 0;
  private lastFrameAt: number | null = null;
  private lastFps = 0;
  private lastStats: RendererStats = {
    frame: 0,
    fps: 0,
    drawCalls: 0,
    triangles: 0,
    culled: 0,
  };

  constructor(device: RenderDevice, options: RendererOptions = {}) {
    this.device = device;
    this.depthPrepass =
      options.depthPrepass ??
      (device.kind === "webgl2" || !device.supportsCompute());
    this.now = options.now ?? (() => performance.now());
    this.lights = options.lights ?? [];
    this.clusterGrid = options.clusterGrid;
  }

  /** Upload a renderable's geometry once and cache its local AABB. */
  add(renderable: Renderable): this {
    const vertexBuffer = this.device.createVertexBuffer(
      renderable.geometry.positions,
    );
    const indexBuffer = this.device.createIndexBuffer(
      renderable.geometry.indices,
    );
    this.entries.push({
      renderable,
      vertexBuffer,
      indexBuffer,
      localAabb: aabbFromPoints(positionsToPoints(renderable.geometry)),
    });
    return this;
  }

  get renderableCount(): number {
    return this.entries.length;
  }

  /**
   * Build the frame plan. When `viewProj` is given, renderables whose
   * world AABB misses the frustum are culled from both passes.
   */
  planFrame(viewProj?: Mat4): FramePlan {
    const frustum = viewProj ? frustumFromMatrix(viewProj) : null;
    const visible: DrawCall[] = [];
    let culled = 0;
    for (const entry of this.entries) {
      const worldMatrix = entry.renderable.node.getWorldMatrix();
      if (frustum) {
        const worldAabb = transformAABB(entry.localAabb, worldMatrix);
        if (!frustumIntersectsAABB(frustum, worldAabb)) {
          culled += 1;
          continue;
        }
      }
      visible.push({
        name: entry.renderable.node.name,
        vertexBuffer: entry.vertexBuffer,
        indexBuffer: entry.indexBuffer,
        worldMatrix: Float32Array.from(worldMatrix),
        vertexCount: entry.renderable.geometry.vertexCount,
        triangleCount: entry.renderable.geometry.triangleCount,
        indexCount: entry.renderable.geometry.indices.length,
      });
    }

    const passes: PassPlan[] = [];
    if (this.depthPrepass && visible.length > 0) {
      passes.push({
        kind: "depthPrepass",
        drawCalls: visible,
        indexCount: visible.reduce((n, d) => n + d.indexCount, 0),
        triangleCount: visible.reduce((n, d) => n + d.triangleCount, 0),
      });
    }
    passes.push({
      kind: "main",
      drawCalls: visible,
      indexCount: visible.reduce((n, d) => n + d.indexCount, 0),
      triangleCount: visible.reduce((n, d) => n + d.triangleCount, 0),
    });

    const target = resolveColorTarget({
      backend: this.device.kind,
      hdr: this.device.capabilities.hdr,
    });
    const shaderSource =
      this.device.kind === "webgpu"
        ? wgslPbrFor({ ldr: !target.hdr })
        : glslPbrFor({ ldr: !target.hdr });

    const clusters =
      this.lights.length > 0
        ? assignLights(
            this.lights,
            this.clusterGrid ?? DEFAULT_CLUSTER_GRID,
          )
        : undefined;

    return {
      frame: this.frame,
      backend: this.device.kind,
      depthPrepass: this.depthPrepass,
      passes,
      culled,
      colorTargetFormat: target.format,
      hdr: target.hdr,
      shaderSource,
      ...(clusters
        ? {
            clusters,
            clusterMode: this.device.supportsCompute()
              ? ("compute" as const)
              : ("cpu-texture" as const),
          }
        : {}),
    };
  }

  /**
   * Plan a frame and record counters. fps is measured between
   * successive calls over the injected clock; the first call reports 0.
   */
  renderFrame(viewProj?: Mat4): FramePlan {
    const plan = this.planFrame(viewProj);
    const now = this.now();
    if (this.lastFrameAt !== null && now > this.lastFrameAt) {
      this.lastFps = 1000 / (now - this.lastFrameAt);
    }
    this.lastFrameAt = now;
    const main = plan.passes.find((p) => p.kind === "main");
    this.lastStats = {
      frame: this.frame,
      fps: this.lastFps,
      drawCalls: main?.drawCalls.length ?? 0,
      triangles: main?.triangleCount ?? 0,
      culled: plan.culled,
    };
    this.frame += 1;
    return plan;
  }

  getStats(): RendererStats {
    return { ...this.lastStats };
  }

  /**
   * Publish the `window.__lumen*__` debug contract: a single
   * `__lumen` snapshot plus flat `__lumenFps` / `__lumenDrawCalls` /
   * `__lumenFrame` / `__lumenTriangles` handles. Call after
   * `renderFrame()`; the values are the latest recorded frame.
   */
  installDebugGlobals(target: Record<string, unknown>): void {
    const stats = this.getStats();
    target.__lumen = stats;
    target.__lumenFps = stats.fps;
    target.__lumenDrawCalls = stats.drawCalls;
    target.__lumenFrame = stats.frame;
    target.__lumenTriangles = stats.triangles;
  }
}
