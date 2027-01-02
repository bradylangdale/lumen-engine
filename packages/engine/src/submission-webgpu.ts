/**
 * WebGPU lane renderer for the submission layer (#256 slice 4).
 *
 * Boundary-neutral extraction from `submission.ts`: the `WebGPURenderer`
 * class moved verbatim — pipelines, bind groups, shadow/probe textures,
 * and submission — no behaviour, uniform layout, or draw order changed.
 * Depends only on `submission.ts` types (type-only) and its shared
 * `shadowPlan` / `packPointShadowUniforms` in `submission-shadow.ts` and `FALLBACK_TEX_KEY`, the
 * uniform packers in `submission-uniforms.ts`, the WGSL shader strings
 * in `submission-shaders.ts`, and `textures.ts` / `uniform-pool.ts`.
 * `submission.ts` imports it so `index.ts` / `apps/web/engine.js`
 * consumers see no change; `scripts/build-engine-web.mjs` concatenates
 * this file before `submission.ts` and strips the module statements,
 * keeping the generated artifact import-free.
 */

import {
  type ClusterGrid,
  clusterAssignmentWgsl,
  clusterBufferSizes,
  clusterDispatch,
  encodeClusterLights,
  encodeClusterParams,
  encodeSubmissionClusterLights,
  type PointLight,
  packClusterUniforms,
} from "./clusters";
import { encodeSDFHalf } from "./sdf";
import type {
  EngineRenderer,
  SubmissionBackend,
  SubmissionGeometry,
  SubmissionGI,
  SubmissionMesh,
  SubmissionSample,
  SubmissionScene,
  SubmissionSDF,
} from "./submission";
import { FALLBACK_TEX_KEY } from "./submission";
import { AO_WGSL, UPSAMPLE_WGSL, WGSL } from "./submission-shaders";
import {
  packPointShadowUniforms,
  shadowDrawCalls,
  shadowPlan,
} from "./submission-shadow";
import {
  IDENTITY,
  modelDeterminantSign,
  packCSMUniforms,
  packPBRUniforms,
  packSubmissionUniforms,
  resolveAlphaMode,
} from "./submission-uniforms";
import {
  generateMipChain,
  resolveTexture,
  type SubmissionTexture,
} from "./textures";
import { hashFloats, type PoolStats, UniformPool } from "./uniform-pool";

/** WebGPU lane renderer: pipelines, bind groups, shadow/probe textures, and submission for the submission layer. */
export class WebGPURenderer implements EngineRenderer {
  readonly backend: SubmissionBackend = "webgpu";
  presentCount = 0;
  private canvas: any;
  private device: any;
  private context: any;
  format: string;
  private presentEnabled = true;
  // Dawn/SwiftShader: any getCurrentTexture() call permanently breaks
  // every later mapAsync ("valid external Instance reference no longer
  // exists" — probed: second call, re-configure, and 200ms wait all
  // still fail). So presentation and readback are mutually exclusive
  // per context lifetime. Default: present from the first frame (the
  // visitor path). Sample gates opt into deferring presentation
  // until their first sample() completes via deferPresentUntilSample.
  private hasSampled = false;
  private deferPresentUntilSample = false;
  // Canvas size the offscreen textures were last created at; render()
  // recreates them (and reconfigures the context) when demo.html
  // resizes the canvas, so depthTex never mismatches the swapchain.
  private texW = 0;
  private texH = 0;
  // True while a popErrorScope promise from the last render() is
  // still pending — guards against overlapping scopes (Dawn reports
  // "Instance dropped in popErrorScope" on a second push).
  private errorScopePending = false;
  private pipelines = new Map<string, any>();
  private mkPipeline!: (
    topology: string,
    tex: boolean,
    cull: "back" | "none",
    depthWrite: boolean,
    flip: boolean,
  ) => any;
  private layout: any;
  private texLayout: any;
  private clusterLayout: any;
  private clusterComputeLayout: any;
  private clusterPipelineCache = new Map<string, any>();
  private dummyClusterGroup: any;
  private materialTextures = new WeakMap<object, { tex: any; sampler: any }>();
  private depthTex: any;
  private frameTex: any;
  private sceneTex: any;
  private aoHalfTex: any;
  private aoPipeline: any;
  private upPipeline: any;
  private depthPipeline: any;
  private depthTexPipeline: any;
  private depthLayout: any;
  private depthTexLayout: any;
  private depthTexGroup1Layout: any;
  private shadowTex: any;
  private shadowRes = 0;
  // Bumped when shadowTex is recreated (resolution change): pooled
  // bind groups hold a view of the old texture, so the bind key
  // must change or receivers sample stale depth (#250/#257).
  private shadowTexGen = 0;
  private dummyShadow: any;
  private aoLayout: any;
  private upLayout: any;
  private buffers = new WeakMap<object, { vbo: any; ibo: any }>();
  private envTextures = new WeakMap<object, any>();
  private envSampler: any;
  private dummyEnv: any;
  private giTextures = new WeakMap<object, any>();
  private giVersions = new WeakMap<object, number>();
  private dummyGi: any;
  private sdfTextures = new WeakMap<object, any>();
  private sdfVersions = new WeakMap<object, number>();
  private sdfIds = new WeakMap<object, number>();
  private sdfNextId = 1;
  private dummySdf: any;
  private sdfSampler: any;
  private lastScene: SubmissionScene | null = null;
  private lastError: string | null = null;
  // Pauses render() while sample() copies/maps: Dawn on the
  // SwiftShader-Vulkan lane breaks every later mapAsync once
  // getCurrentTexture() is called, so a racing RAF render submit
  // aborts the map with "A valid external Instance reference no
  // longer exists".
  private sampling = false;
  // #257 pooling: content-keyed uniform/bind-group caches. Reset
  // per frameAllocations only for the frame counter; pools persist
  // across frames so a steady scene allocates ~0 per frame.
  private uniformPool = new UniformPool<any>();
  private bindGroupPool = new UniformPool<any>();
  private depthPool = new UniformPool<any>();
  private frameAllocations = 0;
  private totalBuffersCreated = 0;
  private totalBindGroupsCreated = 0;

  private constructor(canvas: any) {
    this.canvas = canvas;
    this.format = "bgra8unorm";
  }

  static async create(
    canvas: any,
    knownAdapter?: any,
    present = true,
    deferPresentUntilSample = false,
  ): Promise<WebGPURenderer> {
    const nav = (globalThis as any).navigator;
    if (!nav?.gpu) throw new Error("no navigator.gpu");
    let adapter = knownAdapter ?? null;
    // Cold SwiftShader/Dawn ICD enumeration in CI can return null for
    // several seconds. Retry with capped backoff until a 60s deadline
    // instead of a fixed 3 attempts — a null adapter is cold start, not "no GPU".
    if (!adapter) {
      const deadline = Date.now() + 60000;
      let delay = 500;
      while (!adapter && Date.now() < deadline) {
        try {
          adapter = await nav.gpu.requestAdapter();
        } catch {
          adapter = null;
        }
        if (!adapter && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, Math.min(delay, 2000)));
        delay *= 2;
      }
    }
    if (!adapter) throw new Error("no adapter");
    const r = new WebGPURenderer(canvas);
    r.presentEnabled = present;
    r.deferPresentUntilSample = deferPresentUntilSample;
    // #304: depth24plus is a core texture format, so the shadow
    // sampler needs no feature gate — requestDevice takes none.
    // requestDevice can throw "A valid external Instance reference no
    // longer exists" when the adapter's GPU instance dies between
    // requestAdapter and requestDevice (Dawn/SwiftShader in CI, both
    // lanes: texture-check + screen-probes-check on 52f8263). The
    // adapter retry above only covers a null adapter, so retry the
    // device too — with a fresh requestAdapter on each failure, since
    // a dead instance invalidates the old adapter.
    let lastDeviceError: any = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        r.device = await adapter.requestDevice();
        lastDeviceError = null;
        break;
      } catch (e: any) {
        lastDeviceError = e;
        if (attempt === 5) break;
        try {
          adapter = await nav.gpu.requestAdapter();
        } catch {
          adapter = null;
        }
        if (!adapter) throw new Error("no adapter");
        await new Promise((res) =>
          setTimeout(res, Math.min(500 * attempt, 2000)),
        );
      }
    }
    if (lastDeviceError) throw lastDeviceError;
    r.device.addEventListener("uncapturederror", (e: any) => {
      r.lastError = e.error?.message ?? "uncapturederror";
    });
    r.context = canvas.getContext("webgpu");
    r.format = nav.gpu.getPreferredCanvasFormat?.() ?? "bgra8unorm";
    r.context.configure({
      device: r.device,
      format: r.format,
      size: [canvas.width, canvas.height],
      alphaMode: "opaque",
    });
    const module = r.device.createShaderModule({ code: WGSL });
    r.layout = r.device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 0x1 | 0x2, // VERTEX | FRAGMENT
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: 0x2, // FRAGMENT
          texture: { sampleType: "float", viewDimension: "cube" },
        },
        {
          binding: 2,
          visibility: 0x2, // FRAGMENT
          sampler: { type: "filtering" },
        },
        {
          binding: 3,
          visibility: 0x2, // FRAGMENT
          buffer: { type: "uniform" },
        },
        {
          binding: 4,
          visibility: 0x2, // FRAGMENT
          texture: { sampleType: "depth", viewDimension: "2d-array" },
        },
        {
          binding: 5,
          visibility: 0x2, // FRAGMENT
          // #304: non-filtering — Dawn rejects a filtering sampler
          // on a depth texture sampled with textureSampleLevel,
          // and textureSampleCompare needs a uniform array_index
          // (face/ci is data-dependent), so the 4-tap PCF below
          // is the filter; no feature gate (depth24plus is core).
          sampler: { type: "non-filtering" },
        },
        {
          binding: 6,
          visibility: 0x2, // FRAGMENT
          buffer: { type: "uniform" },
        },
        {
          binding: 7,
          visibility: 0x2, // FRAGMENT
          texture: { sampleType: "unfilterable-float", viewDimension: "2d" },
        },
        {
          binding: 8,
          visibility: 0x2, // FRAGMENT
          // #415 SDF volume: r16float is filterable in core.
          texture: { sampleType: "float", viewDimension: "3d" },
        },
        {
          binding: 9,
          visibility: 0x2, // FRAGMENT
          sampler: { type: "filtering" },
        },
      ],
    });
    const pipelineLayout = r.device.createPipelineLayout({
      bindGroupLayouts: [r.layout],
    });
    // #260 textured pipeline: same group(0), plus @group(1) material
    // textures (bindings 0-9: baseColor/MR/normal/emissive/occlusion
    // texture+sampler each) and UV+tangent vertex buffers.
    r.texLayout = r.device.createBindGroupLayout({
      entries: Array.from({ length: 10 }, (_, i) => ({
        binding: i,
        visibility: 0x2, // FRAGMENT
        ...(i % 2 === 0
          ? { texture: { sampleType: "float", viewDimension: "2d" } }
          : { sampler: { type: "filtering" } }),
      })),
    });
    const texPipelineLayout = r.device.createPipelineLayout({
      bindGroupLayouts: [r.layout, r.texLayout],
    });
    // #418: @group(2) cluster buffers, read by the fragment shader.
    r.clusterLayout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x2, buffer: { type: "storage" } },
        { binding: 2, visibility: 0x2, buffer: { type: "storage" } },
        { binding: 3, visibility: 0x2, buffer: { type: "storage" } },
        { binding: 4, visibility: 0x2, buffer: { type: "storage" } },
      ],
    });
    // Compute layout for the count -> prefix -> fill passes.
    r.clusterComputeLayout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x4, buffer: { type: "uniform" } },
        {
          binding: 1,
          visibility: 0x4,
          buffer: { type: "storage", hasDynamicOffset: false },
        },
        {
          binding: 2,
          visibility: 0x4,
          buffer: { type: "storage", hasDynamicOffset: false },
        },
        {
          binding: 3,
          visibility: 0x4,
          buffer: { type: "storage", hasDynamicOffset: false },
        },
        {
          binding: 4,
          visibility: 0x4,
          buffer: { type: "storage", hasDynamicOffset: false },
        },
        {
          binding: 5,
          visibility: 0x4,
          buffer: { type: "storage", hasDynamicOffset: false },
        },
      ],
    });
    // Rebuild texPipelineLayout with @group(2) (mkPipeline below uses
    // it): the fragment shader declares clusterU unconditionally.
    const texPipelineLayoutWithClusters = r.device.createPipelineLayout({
      bindGroupLayouts: [r.layout, r.texLayout, r.clusterLayout],
    });
    // #261: variants by cull / depthWrite (BLEND) / winding flip.
    const mkPipeline = (
      topology: string,
      tex: boolean,
      cull: "back" | "none",
      depthWrite: boolean,
      flip: boolean,
    ) =>
      r.device.createRenderPipeline({
        layout: texPipelineLayoutWithClusters,
        vertex: {
          module,
          entryPoint: tex ? "vsTex" : "vs",
          buffers: tex
            ? [
                {
                  arrayStride: 36,
                  attributes: [
                    { format: "float32x3", offset: 0, shaderLocation: 0 },
                    { format: "float32x3", offset: 12, shaderLocation: 1 },
                    { format: "float32x3", offset: 24, shaderLocation: 2 },
                  ],
                },
                {
                  arrayStride: 8,
                  attributes: [
                    { format: "float32x2", offset: 0, shaderLocation: 3 },
                  ],
                },
                {
                  arrayStride: 16,
                  attributes: [
                    { format: "float32x4", offset: 0, shaderLocation: 4 },
                  ],
                },
              ]
            : [
                {
                  arrayStride: 36,
                  attributes: [
                    { format: "float32x3", offset: 0, shaderLocation: 0 },
                    { format: "float32x3", offset: 12, shaderLocation: 1 },
                    { format: "float32x3", offset: 24, shaderLocation: 2 },
                  ],
                },
              ],
        },
        fragment: {
          module,
          entryPoint: "fs",
          targets: [
            depthWrite
              ? { format: r.format }
              : {
                  format: r.format,
                  blend: {
                    color: {
                      srcFactor: "src-alpha",
                      dstFactor: "one-minus-src-alpha",
                      operation: "add",
                    },
                    alpha: {
                      srcFactor: "one",
                      dstFactor: "one",
                      operation: "add",
                    },
                  },
                },
          ],
        },
        primitive: {
          topology,
          cullMode: cull,
          frontFace: flip ? "cw" : "ccw",
        },
        depthStencil: {
          format: "depth24plus",
          depthWriteEnabled: depthWrite,
          depthCompare: "less",
        },
      });
    r.mkPipeline = mkPipeline;
    for (const topology of ["triangle-list", "line-list"]) {
      r.pipelines.set(
        `${topology}-std`,
        mkPipeline(topology, false, "back", true, false),
      );
      r.pipelines.set(
        `${topology}-tex-std`,
        mkPipeline(topology, true, "back", true, false),
      );
    }
    r.depthTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: "depth24plus",
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING (SSAO)
    });
    r.frameTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: r.format,
      usage: 0x10 | 0x01, // RENDER_ATTACHMENT | COPY_SRC
    });
    r.sceneTex = r.device.createTexture({
      size: [canvas.width, canvas.height],
      format: r.format,
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
    });
    r.aoHalfTex = r.device.createTexture({
      size: [
        Math.max(1, Math.floor(canvas.width / 2)),
        Math.max(1, Math.floor(canvas.height / 2)),
      ],
      format: r.format,
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
    });
    const aoModule = r.device.createShaderModule({ code: AO_WGSL });
    r.aoLayout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x2, texture: { sampleType: "depth" } },
        { binding: 2, visibility: 0x2, sampler: { type: "non-filtering" } },
        { binding: 3, visibility: 0x2, texture: { sampleType: "float" } },
        { binding: 4, visibility: 0x2, sampler: { type: "filtering" } },
      ],
    });
    r.aoPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [r.aoLayout] }),
      vertex: { module: aoModule, entryPoint: "vs" },
      fragment: {
        module: aoModule,
        entryPoint: "fs",
        targets: [{ format: r.format }],
      },
      primitive: { topology: "triangle-list" },
    });
    const upModule = r.device.createShaderModule({ code: UPSAMPLE_WGSL });
    r.upLayout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x2, buffer: { type: "uniform" } },
        { binding: 1, visibility: 0x2, texture: { sampleType: "float" } },
        { binding: 2, visibility: 0x2, sampler: { type: "filtering" } },
        { binding: 3, visibility: 0x2, texture: { sampleType: "depth" } },
        { binding: 4, visibility: 0x2, sampler: { type: "non-filtering" } },
        { binding: 5, visibility: 0x2, texture: { sampleType: "float" } },
        { binding: 6, visibility: 0x2, sampler: { type: "filtering" } },
      ],
    });
    r.upPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({ bindGroupLayouts: [r.upLayout] }),
      vertex: { module: upModule, entryPoint: "vs" },
      fragment: {
        module: upModule,
        entryPoint: "fs",
        targets: [{ format: r.format }],
      },
      primitive: { topology: "triangle-list" },
    });
    const depthModule = r.device.createShaderModule({
      code: `
struct Uniforms { shadowVP: mat4x4f, model: mat4x4f, alphaMode: f32, alphaCutoff: f32, hasTex: f32, pad: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
@vertex fn vs(@location(0) position: vec3f) -> @builtin(position) vec4f {
  return u.shadowVP * u.model * vec4f(position, 1.0); }`,
    });
    const depthTexModule = r.device.createShaderModule({
      code: `
struct Uniforms { shadowVP: mat4x4f, model: mat4x4f, alphaMode: f32, alphaCutoff: f32, hasTex: f32, pad: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(1) @binding(0) var baseColorTex: texture_2d<f32>;
@group(1) @binding(1) var baseColorSamp: sampler;
struct DepthOut { @builtin(position) pos: vec4f, @location(3) uv: vec2f }
@vertex fn vs(@location(0) position: vec3f, @location(3) uvIn: vec2f) -> DepthOut {
  return DepthOut(u.shadowVP * u.model * vec4f(position, 1.0), uvIn); }
@fragment fn fs(in: DepthOut) -> @location(0) vec4f {
  if (u.hasTex > 0.5 && u.alphaMode > 0.5 && u.alphaMode < 1.5 &&
      textureSample(baseColorTex, baseColorSamp, in.uv).a < u.alphaCutoff) { discard; }
  return vec4f(1.0); }`,
    });
    r.depthLayout = r.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 0x1, buffer: { type: "uniform" } }],
    });
    r.depthTexLayout = r.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 0x3, buffer: { type: "uniform" } }],
    });
    r.depthTexGroup1Layout = r.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 0x2, texture: { sampleType: "float" } },
        { binding: 1, visibility: 0x2, sampler: { type: "filtering" } },
      ],
    });
    r.depthPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({
        bindGroupLayouts: [r.depthLayout],
      }),
      vertex: {
        module: depthModule,
        entryPoint: "vs",
        buffers: [
          {
            arrayStride: 36,
            attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }],
          },
        ],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less",
      },
    });
    r.depthTexPipeline = r.device.createRenderPipeline({
      layout: r.device.createPipelineLayout({
        bindGroupLayouts: [r.depthTexLayout, r.depthTexGroup1Layout],
      }),
      vertex: {
        module: depthTexModule,
        entryPoint: "vs",
        buffers: [
          {
            arrayStride: 36,
            attributes: [{ format: "float32x3", offset: 0, shaderLocation: 0 }],
          },
          {
            arrayStride: 8,
            attributes: [{ format: "float32x2", offset: 0, shaderLocation: 3 }],
          },
        ],
      },
      fragment: { module: depthTexModule, entryPoint: "fs", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less",
      },
    });
    r.dummyShadow = r.device.createTexture({
      size: [1, 1, 6],
      format: "depth24plus",
      usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
    });
    return r;
  }

  private bufferFor(geo: SubmissionGeometry, dynamic = false) {
    let entry: { vbo: any; ibo: any; uvb?: any; tanb?: any } | undefined =
      this.buffers.get(geo);
    if (entry && dynamic) {
      if (
        entry.vbo.size >= geo.data.byteLength &&
        entry.ibo.size >= geo.indices.length * 4
      ) {
        this.device.queue.writeBuffer(entry.vbo, 0, geo.data);
        this.device.queue.writeBuffer(
          entry.ibo,
          0,
          geo.indices instanceof Uint32Array
            ? geo.indices
            : new Uint32Array(geo.indices),
        );
        return entry;
      }
      entry = undefined;
    }
    if (entry) return entry;
    const usage = { VERTEX: 0x20, INDEX: 0x10, COPY_DST: 0x08 };
    const vbo = this.device.createBuffer({
      size: geo.data.byteLength,
      usage: usage.VERTEX | usage.COPY_DST,
    });
    this.device.queue.writeBuffer(vbo, 0, geo.data);
    const indexData =
      geo.indices instanceof Uint32Array
        ? geo.indices
        : new Uint32Array(geo.indices);
    const ibo = this.device.createBuffer({
      size: indexData.byteLength,
      usage: usage.INDEX | usage.COPY_DST,
    });
    this.device.queue.writeBuffer(ibo, 0, indexData);
    entry = { vbo, ibo };
    if (geo.uvs) {
      const uvb = this.device.createBuffer({
        size: geo.uvs.byteLength,
        usage: usage.VERTEX | usage.COPY_DST,
      });
      this.device.queue.writeBuffer(uvb, 0, geo.uvs);
      entry.uvb = uvb;
      const tangents =
        geo.tangents ?? new Float32Array((geo.data.length / 9) * 4);
      const tanb = this.device.createBuffer({
        size: tangents.byteLength,
        usage: usage.VERTEX | usage.COPY_DST,
      });
      this.device.queue.writeBuffer(tanb, 0, tangents);
      entry.tanb = tanb;
    }
    this.buffers.set(geo, entry);
    return entry;
  }

  /** Material texture upload (#260): full mip chain, sRGB format for
   *  baseColor/emissive, sampler from the texture's SubmissionSampler
   *  (anisotropy clamped to 16). */
  private materialTexture(
    tex: SubmissionTexture | undefined,
    slot: string,
  ): { tex: any; sampler: any } {
    if (!tex) {
      let entry = this.materialTextures.get(FALLBACK_TEX_KEY);
      if (!entry) {
        const t = this.device.createTexture({
          size: [1, 1],
          format: "rgba8unorm",
          usage: 0x04 | 0x02,
        });
        this.device.queue.writeTexture(
          { texture: t },
          new Uint8Array([255, 255, 255, 255]),
          { bytesPerRow: 4, rowsPerImage: 1 },
          [1, 1, 1],
        );
        entry = {
          tex: t,
          sampler: this.device.createSampler({}),
        };
        this.materialTextures.set(FALLBACK_TEX_KEY, entry);
      }
      return entry;
    }
    const resolved = resolveTexture(tex, slot);
    if (resolved.warning) console.warn(`[submission] ${resolved.warning}`);
    const src = resolved.texture;
    let entry = this.materialTextures.get(src);
    if (entry) return entry;
    const chain = generateMipChain(src);
    const t = this.device.createTexture({
      size: [src.width, src.height],
      mipLevelCount: chain.length,
      format: src.srgb ? "rgba8unorm-srgb" : "rgba8unorm",
      usage: 0x04 | 0x02,
    });
    chain.forEach((level, lvl) => {
      this.device.queue.writeTexture(
        { texture: t, mipLevel: lvl },
        level.data,
        { bytesPerRow: level.width * 4, rowsPerImage: level.height },
        [level.width, level.height, 1],
      );
    });
    const samp = src.sampler ?? {
      wrap: "repeat",
      magFilter: "linear",
      minFilter: "linear-mipmap-linear",
    };
    const sampler = this.device.createSampler({
      addressModeU:
        samp.wrap === "mirror"
          ? "repeat-mirrored"
          : samp.wrap === "clamp"
            ? "clamp-to-edge"
            : "repeat",
      addressModeV:
        samp.wrap === "mirror"
          ? "repeat-mirrored"
          : samp.wrap === "clamp"
            ? "clamp-to-edge"
            : "repeat",
      magFilter: samp.magFilter === "nearest" ? "nearest" : "linear",
      minFilter: samp.minFilter === "nearest" ? "nearest" : "linear",
      mipmapFilter:
        samp.minFilter === "nearest-mipmap-nearest"
          ? "nearest"
          : samp.minFilter === "nearest" || samp.minFilter === "linear"
            ? "nearest"
            : "linear",
      anisotropy: Math.min(16, samp.anisotropy ?? 1),
    });
    entry = { tex: t, sampler };
    this.materialTextures.set(src, entry);
    return entry;
  }

  private materialBindGroup(mesh: SubmissionMesh) {
    const slots: [string, SubmissionTexture | undefined][] = [
      ["baseColor", mesh.material?.textures?.baseColor],
      ["metallicRoughness", mesh.material?.textures?.metallicRoughness],
      ["normal", mesh.material?.textures?.normal],
      ["emissive", mesh.material?.textures?.emissive],
      ["occlusion", mesh.material?.textures?.occlusion],
    ];
    return this.device.createBindGroup({
      layout: this.texLayout,
      entries: slots.flatMap(([slot, tex], i) => {
        const { tex: t, sampler } = this.materialTexture(tex, slot);
        return [
          { binding: i * 2, resource: t.createView() },
          { binding: i * 2 + 1, resource: sampler },
        ];
      }),
    });
  }

  private envTexture(chain: Uint8Array[][] | undefined) {
    if (!this.envSampler) {
      this.envSampler = this.device.createSampler({
        magFilter: "linear",
        minFilter: "linear",
        mipmapFilter: "linear",
      });
      const tex = this.device.createTexture({
        size: [1, 1, 6],
        format: "rgba8unorm",
        usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
      });
      for (let f = 0; f < 6; f++)
        this.device.queue.writeTexture(
          { texture: tex, origin: [0, 0, f] },
          new Uint8Array([0, 0, 0, 255]),
          { bytesPerRow: 4, rowsPerImage: 1 },
          [1, 1, 1],
        );
      this.dummyEnv = tex;
    }
    if (!chain) return this.dummyEnv;
    let tex = this.envTextures.get(chain);
    if (tex) return tex;
    const base = Math.sqrt(chain[0]![0]!.length / 4);
    tex = this.device.createTexture({
      size: [base, base, 6],
      mipLevelCount: chain.length,
      format: "rgba8unorm",
      usage: 0x04 | 0x02,
    });
    chain.forEach((level, lvl) => {
      const size = Math.sqrt(level[0]!.length / 4);
      level.forEach((face, f) => {
        this.device.queue.writeTexture(
          { texture: tex, mipLevel: lvl, origin: [0, 0, f] },
          face,
          { bytesPerRow: size * 4, rowsPerImage: size },
          [size, size, 1],
        );
      });
    });
    this.envTextures.set(chain, tex);
    return tex;
  }

  /** GI probe-grid data texture (#234): 9 x probeCount rgba32float,
   *  cached per grid object, re-uploaded when `gi.version` changes
   *  (dynamic relight); dummy 9x1 without GI. */
  private giTexture(gi: SubmissionGI | undefined) {
    if (!this.dummyGi) {
      this.dummyGi = this.device.createTexture({
        size: [9, 1],
        format: "rgba32float",
        usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: this.dummyGi },
        new Float32Array(9 * 4),
        { bytesPerRow: 9 * 16, rowsPerImage: 1 },
        [9, 1, 1],
      );
    }
    if (!gi) return this.dummyGi;
    let tex = this.giTextures.get(gi);
    if (tex && this.giVersions.get(gi) === (gi.version ?? 0)) return tex;
    const probeCount = gi.dims[0] * gi.dims[1] * gi.dims[2];
    const data = new Float32Array(9 * probeCount * 4);
    for (let probe = 0; probe < probeCount; probe++)
      for (let k = 0; k < 9; k++) {
        const dst = (probe * 9 + k) * 4;
        data[dst] = gi.coefficients[probe * 27 + k * 3] ?? 0;
        data[dst + 1] = gi.coefficients[probe * 27 + k * 3 + 1] ?? 0;
        data[dst + 2] = gi.coefficients[probe * 27 + k * 3 + 2] ?? 0;
        // Alpha = visibility moment k (#252 L1); -1 sentinel
        // when absent (shaders then weight corners by 1).
        data[dst + 3] = gi.visibility?.[probe * 9 + k] ?? -1;
      }
    if (!tex)
      tex = this.device.createTexture({
        size: [9, probeCount],
        format: "rgba32float",
        usage: 0x04 | 0x02,
      });
    this.device.queue.writeTexture(
      { texture: tex },
      data,
      { bytesPerRow: 9 * 16, rowsPerImage: probeCount },
      [9, probeCount, 1],
    );
    this.giTextures.set(gi, tex);
    this.giVersions.set(gi, gi.version ?? 0);
    return tex;
  }

  /** #418: dispatch count -> prefix -> fill compute passes for
   * scene.clusters and return the @group(2) bind group the main
   * render pass binds. Lights are transformed to view space for
   * the compute passes (WGSL AABBs are view-space); the fragment
   * group carries world-space lights + the view matrix. */
  private dispatchClusters(encoder: any, scene: SubmissionScene): any {
    const clusters = scene.clusters!;
    const grid: ClusterGrid = clusters.grid;
    const view = clusters.view;
    const w = this.canvas?.width ?? 1;
    const h = this.canvas?.height ?? 1;
    const d = this.device;
    const STORAGE = 0x20,
      COPY_DST = 0x08,
      UNIFORM = 0x40;
    const sizes = clusterBufferSizes(grid);
    const viewLights: PointLight[] = clusters.lights.map((l) => {
      const p = l.position;
      const x = view[0]! * p[0] + view[4]! * p[1] + view[8]! * p[2] + view[12]!;
      const y = view[1]! * p[0] + view[5]! * p[1] + view[9]! * p[2] + view[13]!;
      const z =
        view[2]! * p[0] + view[6]! * p[1] + view[10]! * p[2] + view[14]!;
      return {
        position: [x, y, z] as [number, number, number],
        radius: l.radius,
      };
    });
    const mk = (bytes: number) =>
      d.createBuffer({ size: Math.max(4, bytes), usage: STORAGE | COPY_DST });
    const zeroU32 = (n: number) => {
      const buf = mk(n * 4);
      d.queue.writeBuffer(buf, 0, new Uint32Array(n));
      return buf;
    };
    const computeLightsBuf = mk(encodeClusterLights(viewLights).byteLength);
    d.queue.writeBuffer(computeLightsBuf, 0, encodeClusterLights(viewLights));
    const indicesBuf = mk(sizes.indices * 4);
    const offsetsBuf = zeroU32(sizes.offsets);
    const countsBuf = zeroU32(sizes.counts);
    const rawCountsBuf = zeroU32(sizes.rawCounts);
    const paramsBuf = d.createBuffer({ size: 32, usage: UNIFORM | COPY_DST });
    d.queue.writeBuffer(paramsBuf, 0, encodeClusterParams(grid));
    const key = `${grid.clusterX}x${grid.clusterY}x${grid.depthSlices}x${grid.maxLightsPerCluster}`;
    let pipeline: any = this.clusterPipelineCache.get(key);
    if (!pipeline) {
      const module = d.createShaderModule({
        code: clusterAssignmentWgsl(grid),
      });
      pipeline = d.createComputePipeline({
        layout: d.createPipelineLayout({
          bindGroupLayouts: [this.clusterComputeLayout],
        }),
        compute: { module, entryPoint: "countMain" },
      });
      // One pipeline per entry point: count and fill share the
      // layout; prefix uses the same bind group.
      this.clusterPipelineCache.set(key, {
        count: pipeline,
        prefix: d.createComputePipeline({
          layout: d.createPipelineLayout({
            bindGroupLayouts: [this.clusterComputeLayout],
          }),
          compute: { module, entryPoint: "prefixMain" },
        }),
        fill: d.createComputePipeline({
          layout: d.createPipelineLayout({
            bindGroupLayouts: [this.clusterComputeLayout],
          }),
          compute: { module, entryPoint: "fillMain" },
        }),
      });
      pipeline = this.clusterPipelineCache.get(key);
    }
    const computeGroup = d.createBindGroup({
      layout: this.clusterComputeLayout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: { buffer: computeLightsBuf } },
        { binding: 2, resource: { buffer: indicesBuf } },
        { binding: 3, resource: { buffer: offsetsBuf } },
        { binding: 4, resource: { buffer: countsBuf } },
        { binding: 5, resource: { buffer: rawCountsBuf } },
      ],
    });
    const disp = clusterDispatch(grid);
    const run = (p: any, xyz: [number, number, number]) => {
      const pass = encoder.beginComputePass();
      pass.setPipeline(p);
      pass.setBindGroup(0, computeGroup);
      pass.dispatchWorkgroups(xyz[0], xyz[1], xyz[2]);
      pass.end();
    };
    run(pipeline.count, disp.count);
    run(pipeline.prefix, disp.prefix);
    run(pipeline.fill, disp.fill);
    // Fragment group: world-space lights + view matrix.
    const fragLightsBuf = mk(
      encodeSubmissionClusterLights(clusters.lights).byteLength,
    );
    d.queue.writeBuffer(
      fragLightsBuf,
      0,
      encodeSubmissionClusterLights(clusters.lights),
    );
    const clusterUniformBuf = d.createBuffer({
      size: 128,
      usage: UNIFORM | COPY_DST,
    });
    d.queue.writeBuffer(
      clusterUniformBuf,
      0,
      packClusterUniforms(grid, view, [w, h], true),
    );
    return d.createBindGroup({
      layout: this.clusterLayout,
      entries: [
        { binding: 0, resource: { buffer: clusterUniformBuf } },
        { binding: 1, resource: { buffer: fragLightsBuf } },
        { binding: 2, resource: { buffer: indicesBuf } },
        { binding: 3, resource: { buffer: offsetsBuf } },
        { binding: 4, resource: { buffer: countsBuf } },
      ],
    });
  }

  private dummyClusterBindGroup(): any {
    if (this.dummyClusterGroup) return this.dummyClusterGroup;
    const d = this.device;
    const STORAGE = 0x20,
      COPY_DST = 0x08,
      UNIFORM = 0x40;
    const one = d.createBuffer({ size: 4, usage: STORAGE | COPY_DST });
    const uniformBuf = d.createBuffer({ size: 128, usage: UNIFORM | COPY_DST });
    d.queue.writeBuffer(
      uniformBuf,
      0,
      packClusterUniforms(
        {
          clusterX: 1,
          clusterY: 1,
          depthSlices: 1,
          fovY: Math.PI / 3,
          aspect: 1,
          near: 0.1,
          far: 100,
          maxLightsPerCluster: 1,
        },
        new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        [1, 1],
        false,
      ),
    );
    this.dummyClusterGroup = d.createBindGroup({
      layout: this.clusterLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: { buffer: one } },
        { binding: 2, resource: { buffer: one } },
        { binding: 3, resource: { buffer: one } },
        { binding: 4, resource: { buffer: one } },
      ],
    });
    return this.dummyClusterGroup;
  }

  /** SDF volume texture (#415): r16float 3D, cached per field
   *  object, re-uploaded on version bump; dummy 1^3 without SDF. */
  private sdfTexture(sdf: SubmissionSDF | undefined) {
    if (!this.sdfSampler)
      this.sdfSampler = this.device.createSampler({
        magFilter: "linear",
        minFilter: "linear",
        addressModeU: "clamp-to-edge",
        addressModeV: "clamp-to-edge",
        addressModeW: "clamp-to-edge",
      });
    if (!this.dummySdf) {
      this.dummySdf = this.device.createTexture({
        size: [1, 1, 1],
        dimension: "3d",
        format: "r16float",
        usage: 0x04 | 0x02,
      });
      this.device.queue.writeTexture(
        { texture: this.dummySdf },
        new Uint16Array(128).fill(0x3c00),
        { bytesPerRow: 256, rowsPerImage: 1 },
        [1, 1, 1],
      );
    }
    if (!sdf) return this.dummySdf;
    const field = sdf.field;
    let tex = this.sdfTextures.get(field);
    if (tex && this.sdfVersions.get(field) === (sdf.version ?? 0)) return tex;
    const res = field.resolution;
    if (!tex)
      tex = this.device.createTexture({
        size: [res, res, res],
        dimension: "3d",
        format: "r16float",
        usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
      });
    // writeTexture rows must be 256-byte aligned: pad each x-row.
    const half = encodeSDFHalf(field);
    const rowFloats = Math.ceil((res * 2) / 256) * 128;
    const padded = new Uint16Array(rowFloats * res * res);
    for (let z = 0; z < res; z++)
      for (let y = 0; y < res; y++)
        padded.set(
          half.subarray((z * res + y) * res, (z * res + y + 1) * res),
          (z * res + y) * rowFloats,
        );
    this.device.queue.writeTexture(
      { texture: tex },
      padded,
      { bytesPerRow: rowFloats * 2, rowsPerImage: res },
      [res, res, res],
    );
    this.sdfTextures.set(field, tex);
    this.sdfVersions.set(field, sdf.version ?? 0);
    return tex;
  }

  private draw(scene: SubmissionScene, target: any): any {
    this.frameAllocations = 0;
    const allocBuf = (size: number) => {
      this.frameAllocations++;
      this.totalBuffersCreated++;
      return this.device.createBuffer({
        size,
        usage: 0x40 | 0x08, // UNIFORM | COPY_DST
      });
    };
    const allocBindGroup = (layout: any, entries: any[]) => {
      this.frameAllocations++;
      this.totalBindGroupsCreated++;
      return this.device.createBindGroup({ layout, entries });
    };
    const clear = scene.clearColor ?? [0.02, 0.04, 0.12, 1];
    const encoder = this.device.createCommandEncoder();
    const clusterGroup = scene.clusters
      ? this.dispatchClusters(encoder, scene)
      : this.dummyClusterBindGroup();
    let shadowTriangles = 0;
    const plan = shadowPlan(scene, true);
    if (plan) {
      const res = plan.resolution;
      if (this.shadowRes !== res || !this.shadowTex) {
        this.shadowRes = res;
        this.shadowTexGen++;
        this.shadowTex = this.device.createTexture({
          size: [res, res, 6],
          format: "depth24plus",
          usage: 0x10 | 0x04, // RENDER_ATTACHMENT | TEXTURE_BINDING
        });
      }
      for (let ci = 0; ci < 6; ci++) {
        const pass = encoder.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: this.shadowTex.createView({
              dimension: "2d-array",
              baseArrayLayer: ci,
              arrayLayerCount: 1,
            }),
            depthClearValue: 1.0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
        });
        pass.setPipeline(this.depthPipeline);
        for (const mesh of plan.casters) {
          // #261: MASK with UVs uses the tex depth pipeline
          // (discard below cutoff); BLEND/lines/castShadow:false
          // are already out via casters. plan.vps is CSM cascades
          // or point-shadow cube faces (#250), whichever owns the
          // layers — scene.csm is undefined in the point case.
          const alpha = resolveAlphaMode(mesh.material);
          const { vbo, ibo, uvb } = this.bufferFor(mesh.geometry, mesh.dynamic);
          const useTex = !!(uvb && mesh.material?.textures?.baseColor);
          const data = new Float32Array(36);
          data.set(plan.vps[ci]!.subarray(0, 16), 0);
          data.set((mesh.model ?? IDENTITY).subarray(0, 16), 16);
          data[32] = alpha.mode === "MASK" ? 1 : 0;
          data[33] = alpha.cutoff;
          data[34] = useTex ? 1 : 0;
          const buf = this.device.createBuffer({
            size: data.byteLength,
            usage: 0x40 | 0x08, // UNIFORM | COPY_DST
          });
          this.device.queue.writeBuffer(buf, 0, data);
          if (useTex) {
            pass.setPipeline(this.depthTexPipeline);
            pass.setBindGroup(
              0,
              this.device.createBindGroup({
                layout: this.depthTexLayout,
                entries: [{ binding: 0, resource: { buffer: buf } }],
              }),
            );
            pass.setBindGroup(
              1,
              this.device.createBindGroup({
                layout: this.depthTexGroup1Layout,
                entries: [
                  {
                    binding: 0,
                    resource: this.materialTexture(
                      mesh.material!.textures!.baseColor,
                      "baseColor",
                    ).tex.createView(),
                  },
                  {
                    binding: 1,
                    resource: this.materialTexture(
                      mesh.material!.textures!.baseColor,
                      "baseColor",
                    ).sampler,
                  },
                ],
              }),
            );
            pass.setVertexBuffer(0, vbo);
            pass.setVertexBuffer(1, uvb);
          } else {
            pass.setPipeline(this.depthPipeline);
            pass.setBindGroup(
              0,
              this.device.createBindGroup({
                layout: this.depthLayout,
                entries: [{ binding: 0, resource: { buffer: buf } }],
              }),
            );
            pass.setVertexBuffer(0, vbo);
          }
          pass.setIndexBuffer(ibo, "uint32");
          pass.drawIndexed(mesh.geometry.indices.length, 1, 0);
          shadowTriangles += mesh.geometry.indices.length / 3;
        }
        pass.end();
      }
    }
    const aoActive = !!(scene.gtao ?? scene.ssao);
    const sceneTarget = aoActive ? this.sceneTex : target;
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: sceneTarget.createView(),
          loadOp: "clear",
          clearValue: { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: this.depthTex.createView(),
        depthClearValue: 1.0,
        depthLoadOp: "clear",
        depthStoreOp: aoActive ? "store" : "discard",
      },
    });
    let triangles = 0;
    // Scene-level resources are computed once per frame, not per
    // draw (#257): CSM/PBR blocks are identical for every mesh, and
    // env/GI/shadow views + the shadow sampler are frame constants.
    // Binding 3 carries CSM cascades or point-shadow cube faces
    // (#250) in the same 136-float layout; hashing the packed
    // block keys the pool, so a moving point light re-keys it.
    const csmData = scene.csm
      ? packCSMUniforms(scene.csm, true)
      : packPointShadowUniforms(scene, true);
    const pbrData = packPBRUniforms(scene.pbr);
    const csmHash = csmData ? hashFloats(csmData) : "none";
    const pbrHash = pbrData ? hashFloats(pbrData) : "none";
    const envView = this.envTexture(scene.envChain).createView({
      dimension: "cube",
    });
    const giView = this.giTexture(scene.gi).createView();
    const sdfView = this.sdfTexture(scene.sdf).createView({
      dimension: "3d",
    });
    let sdfKey = "none";
    if (scene.sdf) {
      let id = this.sdfIds.get(scene.sdf.field);
      if (!id) {
        id = this.sdfNextId++;
        this.sdfIds.set(scene.sdf.field, id);
      }
      sdfKey = `${id}:${scene.sdf.version ?? 0}`;
    }
    const shadowView = (
      plan && this.shadowTex ? this.shadowTex : this.dummyShadow
    ).createView({ dimension: "2d-array" });
    // #304: nearest sampler + 4-tap PCF (see layout note above);
    // depth24plus is core, no feature gate needed.
    const shadowSampler = this.device.createSampler({});
    this.frameAllocations++; // one shared shadow sampler per frame
    const sharedCsmBuffer = (() => {
      let buf = this.uniformPool.get(`csm:${csmHash}`);
      if (!buf) {
        buf = allocBuf(csmData.byteLength);
        this.device.queue.writeBuffer(buf, 0, csmData);
        this.uniformPool.set(`csm:${csmHash}`, buf);
      }
      return buf;
    })();
    const sharedPbrBuffer = (() => {
      let buf = this.uniformPool.get(`pbr:${pbrHash}`);
      if (!buf) {
        buf = allocBuf(pbrData.byteLength);
        this.device.queue.writeBuffer(buf, 0, pbrData);
        this.uniformPool.set(`pbr:${pbrHash}`, buf);
      }
      return buf;
    })();
    // #261: opaque/MASK first, BLEND second (no depth write, alpha
    // blend) — stable scene order within each pass.
    const orderedMeshes = [
      ...scene.meshes.filter((m) => !resolveAlphaMode(m.material).blend),
      ...scene.meshes.filter((m) => resolveAlphaMode(m.material).blend),
    ];
    for (const mesh of orderedMeshes) {
      const uniforms = packSubmissionUniforms(scene, mesh);
      const mainHash = hashFloats(uniforms);
      const bindKey = `${mainHash}|${csmHash}|${pbrHash}|${scene.gi?.version ?? 0}|${this.shadowTexGen}|sdf:${sdfKey}`;
      let bindGroup = this.bindGroupPool.get(bindKey);
      if (!bindGroup) {
        let uniformBuffer = this.uniformPool.get(`main:${mainHash}`);
        if (!uniformBuffer) {
          uniformBuffer = allocBuf(uniforms.byteLength);
          this.device.queue.writeBuffer(uniformBuffer, 0, uniforms);
          this.uniformPool.set(`main:${mainHash}`, uniformBuffer);
        }
        bindGroup = allocBindGroup(this.layout, [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: envView },
          { binding: 2, resource: this.envSampler },
          {
            binding: 3,
            resource: { buffer: sharedCsmBuffer },
          },
          { binding: 4, resource: shadowView },
          { binding: 5, resource: shadowSampler },
          { binding: 7, resource: giView },
          { binding: 8, resource: sdfView },
          { binding: 9, resource: this.sdfSampler },
          {
            binding: 6,
            resource: { buffer: sharedPbrBuffer },
          },
        ]);
        this.bindGroupPool.set(bindKey, bindGroup);
      }
      const { vbo, ibo, uvb, tanb } = this.bufferFor(
        mesh.geometry,
        mesh.dynamic,
      );
      const tex = !!mesh.geometry.uvs;
      // #261: lazy pipeline variant by cull / depthWrite / winding flip.
      const alpha = resolveAlphaMode(mesh.material);
      const flip = modelDeterminantSign(mesh.model) < 0;
      const pkey = `${mesh.lines ? "line-list" : "triangle-list"}${tex ? "-tex" : ""}-${alpha.cull}-${alpha.depthWrite}-${flip ? "flip" : "std"}`;
      let pipeline = this.pipelines.get(pkey);
      if (!pipeline) {
        pipeline = this.mkPipeline(
          mesh.lines ? "line-list" : "triangle-list",
          tex,
          alpha.cull,
          alpha.depthWrite,
          flip,
        );
        this.pipelines.set(pkey, pipeline);
      }
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setBindGroup(1, this.materialBindGroup(mesh));
      pass.setBindGroup(2, clusterGroup);
      pass.setVertexBuffer(0, vbo);
      if (uvb && tanb) {
        pass.setVertexBuffer(1, uvb);
        pass.setVertexBuffer(2, tanb);
      }
      pass.setIndexBuffer(ibo, "uint32");
      pass.drawIndexed(mesh.geometry.indices.length, 1, 0);
      if (!mesh.lines) triangles += mesh.geometry.indices.length / 3;
    }
    pass.end();
    if (aoActive) {
      const ao = scene.gtao ?? scene.ssao!;
      const mkUniform = (data: Float32Array) => {
        const buf = allocBuf(data.byteLength);
        this.device.queue.writeBuffer(buf, 0, data);
        return buf;
      };
      const aoBind = (w: number, h: number, mode: number) => {
        const data = new Float32Array(40);
        data.set(ao.invProj.subarray(0, 16), 0);
        data.set(ao.proj.subarray(0, 16), 16);
        data[32] = w;
        data[33] = h;
        data[34] = ao.radius;
        data[35] = ao.bias;
        data[36] = ao.intensity;
        data[37] = ao.multiBounce === false ? 0 : 1;
        data[38] = mode;
        return allocBindGroup(this.aoLayout, [
          { binding: 0, resource: { buffer: mkUniform(data) } },
          { binding: 1, resource: this.depthTex.createView() },
          { binding: 2, resource: this.device.createSampler({}) },
          { binding: 3, resource: this.sceneTex.createView() },
          {
            binding: 4,
            resource: this.device.createSampler({
              magFilter: "linear",
              minFilter: "linear",
            }),
          },
        ]);
      };
      if (!ao.halfRes) {
        const aoPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: target.createView(),
              loadOp: "clear",
              clearValue: {
                r: clear[0],
                g: clear[1],
                b: clear[2],
                a: clear[3],
              },
              storeOp: "store",
            },
          ],
        });
        aoPass.setPipeline(this.aoPipeline);
        aoPass.setBindGroup(
          0,
          aoBind(this.canvas.width, this.canvas.height, 0),
        );
        aoPass.draw(3);
        aoPass.end();
        triangles += 1;
      } else {
        const hw = Math.max(1, Math.floor(this.canvas.width / 2));
        const hh = Math.max(1, Math.floor(this.canvas.height / 2));
        const halfPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: this.aoHalfTex.createView(),
              loadOp: "clear",
              clearValue: { r: 1, g: 0, b: 0, a: 1 },
              storeOp: "store",
            },
          ],
        });
        halfPass.setPipeline(this.aoPipeline);
        halfPass.setBindGroup(0, aoBind(hw, hh, 1));
        halfPass.draw(3);
        halfPass.end();
        const upData = new Float32Array(6);
        upData[0] = this.canvas.width;
        upData[1] = this.canvas.height;
        upData[2] = 1 / hw;
        upData[3] = 1 / hh;
        upData[4] = 0.01;
        upData[5] = 0.1;
        const upPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: target.createView(),
              loadOp: "clear",
              clearValue: {
                r: clear[0],
                g: clear[1],
                b: clear[2],
                a: clear[3],
              },
              storeOp: "store",
            },
          ],
        });
        upPass.setPipeline(this.upPipeline);
        upPass.setBindGroup(
          0,
          allocBindGroup(this.upLayout, [
            { binding: 0, resource: { buffer: mkUniform(upData) } },
            { binding: 1, resource: this.aoHalfTex.createView() },
            {
              binding: 2,
              resource: this.device.createSampler({
                magFilter: "linear",
                minFilter: "linear",
              }),
            },
            { binding: 3, resource: this.depthTex.createView() },
            { binding: 4, resource: this.device.createSampler({}) },
            { binding: 5, resource: this.sceneTex.createView() },
            {
              binding: 6,
              resource: this.device.createSampler({
                magFilter: "linear",
                minFilter: "linear",
              }),
            },
          ]),
        );
        upPass.draw(3);
        upPass.end();
        triangles += 2;
      }
    }
    return { encoder, triangles: triangles + shadowTriangles, plan };
  }

  render(scene: SubmissionScene) {
    this.lastScene = scene;
    const w = this.canvas.width,
      h = this.canvas.height;
    if ((w && w !== this.texW) || (h && h !== this.texH)) {
      this.texW = w;
      this.texH = h;
      this.depthTex = this.device.createTexture({
        size: [w, h],
        format: "depth24plus",
        usage: 0x10 | 0x04,
      });
      this.frameTex = this.device.createTexture({
        size: [w, h],
        format: this.format,
        usage: 0x10 | 0x01,
      });
      this.sceneTex = this.device.createTexture({
        size: [w, h],
        format: this.format,
        usage: 0x10 | 0x04,
      });
      this.aoHalfTex = this.device.createTexture({
        size: [Math.max(1, Math.floor(w / 2)), Math.max(1, Math.floor(h / 2))],
        format: this.format,
        usage: 0x10 | 0x04,
      });
      this.context.configure({
        device: this.device,
        format: this.format,
        size: [w, h],
        alphaMode: "opaque",
      });
    }
    if (this.sampling)
      return {
        drawCalls: 0,
        triangles: 0,
        mainDrawCalls: 0,
        mainTriangles: 0,
        presented: false,
      };

    // Present to the swapchain from the first frame by default.
    // Only when deferPresentUntilSample is set (sample gates) draw
    // to the offscreen frameTex until the first sample() completes:
    // sample() re-draws frameTex and copies it without touching the
    // swapchain, so the Dawn/SwiftShader mapAsync poison (any
    // getCurrentTexture() breaks all later mapAsync) only bites
    // after readback is done.
    // Presentation draws directly to getCurrentTexture(): a
    // copyTextureToTexture blit composites as solid white in this
    // Dawn build (no present() on GPUCanvasContext, Chrome 159),
    // so only a direct render target flushes the surface.
    let presentTarget = null;
    if (
      this.presentEnabled &&
      (this.hasSampled || !this.deferPresentUntilSample)
    ) {
      try {
        presentTarget = this.context.getCurrentTexture();
      } catch (e) {
        this.lastError = String(e instanceof Error ? e.message : e);
      }
    }
    const { encoder, triangles, plan } = this.draw(
      scene,
      presentTarget ?? this.frameTex,
    );
    // Capture validation errors without overlapping scopes: push/pop
    // are fire-and-forget, and a second push while a previous pop is
    // still pending makes Dawn report "Instance dropped in
    // popErrorScope" as a spurious page error. Only scope when the
    // previous pop has resolved.
    if (!this.errorScopePending) {
      this.device.pushErrorScope("validation");
      this.device.queue.submit([encoder.finish()]);
      this.errorScopePending = true;
      this.device
        .popErrorScope()
        .then((e: any) => {
          if (e) this.lastError = e.message ?? String(e);
        })
        .catch(() => {})
        .finally(() => {
          this.errorScopePending = false;
        });
    } else {
      this.device.queue.submit([encoder.finish()]);
    }
    if (presentTarget) this.presentCount++;
    const aoDraws =
      (scene.gtao ?? scene.ssao)
        ? (scene.gtao ?? scene.ssao)!.halfRes
          ? 2
          : 1
        : 0;
    return {
      drawCalls: scene.meshes.length + shadowDrawCalls(plan) + aoDraws,
      triangles,
      mainDrawCalls: scene.meshes.length,
      mainTriangles:
        triangles -
        aoDraws -
        (plan
          ? plan.casters.reduce(
              (a: number, m: SubmissionMesh) =>
                a + m.geometry.indices.length / 3,
              0,
            ) * 6
          : 0),
      presented: presentTarget !== null,
    };
  }

  async sample(): Promise<SubmissionSample> {
    if (!this.lastScene) throw new Error("sample before render");
    this.sampling = true;
    try {
      const result = await this.sampleInner();
      this.hasSampled = true;
      return result;
    } finally {
      // Release the present gate even on failure: a proof sample()
      // that throws must not leave render() drawing forever to the
      // offscreen frameTex with a blank canvas (frame() gates on
      // hasSampled || !deferPresentUntilSample).
      this.hasSampled = true;
      this.sampling = false;
    }
  }

  releasePresentGate(): void {
    this.hasSampled = true;
  }

  private async sampleInner(): Promise<SubmissionSample> {
    const scene = this.lastScene!;
    const w = this.canvas.width,
      h = this.canvas.height;
    const { encoder } = this.draw(scene, this.frameTex);
    const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
    const buffer = this.device.createBuffer({
      size: bytesPerRow * h,
      usage: 0x08 | 0x01, // COPY_DST | MAP_READ
    });
    encoder.copyTextureToBuffer(
      { texture: this.frameTex, mipLevel: 0 },
      { buffer, bytesPerRow, rowsPerImage: h },
      [w, h, 1],
    );
    this.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(0x01, 0, buffer.size); // MAP_READ
    const src = new Uint8Array(buffer.getMappedRange());
    const px = new Array(w * h * 4);
    const bgra = this.format.startsWith("bgra");
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const si = y * bytesPerRow + x * 4,
          di = (y * w + x) * 4;
        px[di] = src[si + (bgra ? 2 : 0)];
        px[di + 1] = src[si + 1];
        px[di + 2] = src[si + (bgra ? 0 : 2)];
        px[di + 3] = src[si + 3];
      }
    buffer.unmap();
    return { w, h, px };
  }

  info() {
    return { backend: this.backend, version: "WebGPU" };
  }

  error(): string | null {
    return this.lastError;
  }

  poolStats(): PoolStats {
    return {
      frameAllocations: this.frameAllocations,
      totalBuffersCreated: this.totalBuffersCreated,
      totalBindGroupsCreated: this.totalBindGroupsCreated,
      cacheHits:
        this.uniformPool.hits + this.bindGroupPool.hits + this.depthPool.hits,
      cacheMisses:
        this.uniformPool.misses +
        this.bindGroupPool.misses +
        this.depthPool.misses,
      cacheSize:
        this.uniformPool.size + this.bindGroupPool.size + this.depthPool.size,
    };
  }
}
