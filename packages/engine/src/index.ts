// @lumen/engine — M1-1 foundation: scene graph, bounds/frustum culling,
// box/plane primitives, and the RenderDevice abstraction (issue #39).
// M1-3: PBR GGX math + WGSL/GLSL shader pair + colour management (#41).
// M0 capability probe lives in spikes/m0 (#2); no three.js runtime (ADR-002).
export const ENGINE_VERSION = "0.1.0";

export * from "./bounds";
export * from "./camera";
export * from "./device";
export * from "./math";
export * from "./node";
export * from "./pbr";
export * from "./primitives";
export * from "./shaders";
