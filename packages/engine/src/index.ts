// @lumen/engine — M1-1 foundation: scene graph, bounds/frustum culling,
// box/plane primitives, and the RenderDevice abstraction (issue #39).
// M1-3: PBR GGX math + WGSL/GLSL shader pair + colour management (#41).
// M1-5: forward+ renderer skeleton — single pass + Tier 0 depth pre-pass (#43).
// M1-4: HDR env precompute — equirect -> prefiltered cubemap mip chain (#42).
// M1-6: clustered light culling — compute (WebGPU) + CPU texture (WebGL2) (#44).
// M0 capability probe lives in spikes/m0 (#2); no three.js runtime (ADR-002).
/** Semver of the @lumen/engine package. */
export const ENGINE_VERSION = "0.1.0";

export * from "./bounds";
export * from "./camera";
export * from "./clusters";
export * from "./counts";
export * from "./device";
export * from "./env";
export * from "./gltf";
export * from "./math";
export * from "./node";
export * from "./pbr";
export * from "./primitives";
export * from "./renderer";
export * from "./shaders";
export * from "./smoke-demo";
