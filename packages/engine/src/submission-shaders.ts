/**
 * Shader source strings for the dual-lane submission renderers (#256
 * slice 2). Pure string constants: WGSL + AO WGSL for the WebGPU lane,
 * GLSL vertex/fragment for the WebGL2 lane. No dependencies; the lane
 * renderers in submission.ts reference them by name. Extracted verbatim
 * from submission.ts — behaviour, mode switch, and uniform layouts
 * unchanged.
 */

/** WebGPU lane shader (WGSL): shared shading-mode switch. */
export const WGSL = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f, model: mat4x4f,
  cameraPos: vec3f, mode: f32,
  lightPos: vec3f, ambient: f32,
  lightColor: vec3f, intensity: f32,
  color: vec3f, pad0: f32,
  emissive: vec3f, pad1: f32,
  sh: array<vec4f, 9>,
  metalness: f32, useFace: f32, texFlags: f32, normalScale: f32,
  giOrigin: vec3f, giIntensity: f32,
  giSpacing: vec3f, giPad: f32,
  giDims: vec3f, occlusionStrength: f32,
  alphaMode: f32, alphaCutoff: f32, receiveShadow: f32, tonemap: f32,
  shadowParams: vec4f, shadowParams2: vec4f,
  sdfOrigin: vec3f, sdfEnabled: f32,
  sdfExtent: vec3f, sdfVoxel: f32,
  sdfParams: vec4f,
}
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var envTex: texture_cube<f32>;
@group(0) @binding(2) var envSamp: sampler;
struct CSMUniforms {
  shadowView: mat4x4f, cascadeVP: array<mat4x4f, 6>,
  splits: array<vec4f, 2>, cascadeBias: array<vec4f, 2>,
  keyPos: vec3f, texel: f32, keyColor: vec3f, normalBias: f32,
}
fn splitAt(i: i32) -> f32 { return csm.splits[i / 4][i % 4]; }
fn biasAt(i: i32) -> f32 { return csm.cascadeBias[i / 4][i % 4]; }
struct PBRUniforms {
  lightPos: array<vec4f, 8>, lightColor: array<vec4f, 8>,
  envRadiance: vec3f, lightRadius: f32,
  fillPos: vec3f, pad: f32, fillColor: vec3f, pad2: f32,
}
@group(0) @binding(6) var<uniform> pbr: PBRUniforms;
@group(0) @binding(7) var giTex: texture_2d<f32>;
@group(0) @binding(8) var sdfTex: texture_3d<f32>;
@group(0) @binding(9) var sdfSamp: sampler;
@group(0) @binding(3) var<uniform> csm: CSMUniforms;
@group(0) @binding(4) var shadowTex: texture_depth_2d_array;
@group(0) @binding(5) var shadowSamp: sampler;
struct VertexOut {
  @location(0) worldPos: vec3f, @location(1) normal: vec3f,
  @location(2) color: vec3f, @builtin(position) position: vec4f,
  @location(3) uv: vec2f, @location(4) tangent: vec4f,
}
@vertex fn vs(@location(0) position: vec3f, @location(1) normal: vec3f,
              @location(2) color: vec3f) -> VertexOut {
  var o: VertexOut;
  let world = u.model * vec4f(position, 1.0);
  o.worldPos = world.xyz;
  o.normal = normalize((u.model * vec4f(normal, 0.0)).xyz);
  o.color = color;
  o.position = u.viewProj * world;
  o.uv = vec2f(0.0);
  o.tangent = vec4f(0.0);
  return o;
}
// Textured entry (#260): same output, plus UV + tangent attributes.
@vertex fn vsTex(@location(0) position: vec3f, @location(1) normal: vec3f,
              @location(2) color: vec3f, @location(3) uvIn: vec2f,
              @location(4) tangentIn: vec4f) -> VertexOut {
  var o: VertexOut;
  let world = u.model * vec4f(position, 1.0);
  o.worldPos = world.xyz;
  o.normal = normalize((u.model * vec4f(normal, 0.0)).xyz);
  o.color = color;
  o.position = u.viewProj * world;
  o.uv = uvIn;
  o.tangent = tangentIn;
  return o;
}
// Per-material textures (#260): bindings 0-9 = baseColor, metallicRoughness,
// normal, emissive, occlusion (texture, sampler each). Unit map is
// documented in the PR; group(0) stays env/CSM/PBR/GI as before.
@group(1) @binding(0) var baseColorTex: texture_2d<f32>;
@group(1) @binding(1) var baseColorSamp: sampler;
@group(1) @binding(2) var mrTex: texture_2d<f32>;
@group(1) @binding(3) var mrSamp: sampler;
@group(1) @binding(4) var normalTex: texture_2d<f32>;
@group(1) @binding(5) var normalSamp: sampler;
@group(1) @binding(6) var emissiveTex: texture_2d<f32>;
@group(1) @binding(7) var emissiveSamp: sampler;
@group(1) @binding(8) var occlusionTex: texture_2d<f32>;
@group(1) @binding(9) var occlusionSamp: sampler;
fn hasTex(flag: f32) -> bool { return (i32(u.texFlags) & i32(flag)) != 0; }
fn perturbNormal(nIn: vec3f, tangentIn: vec4f, uvIn: vec2f) -> vec3f {
  let n = normalize(nIn);
  let map = textureSample(normalTex, normalSamp, uvIn).rgb * 2.0 - 1.0;
  let xy = map.xy * u.normalScale;
  var t: vec3f;
  if (hasTex(32.0)) {
    t = normalize(tangentIn.xyz - n * dot(tangentIn.xyz, n));
  } else {
    // No tangent attribute: pick any vector perpendicular to n.
    let a = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0),
      abs(n.x) > 0.9);
    t = normalize(a - n * dot(a, n));
  }
  let b = normalize(cross(n, t) * select(1.0, -1.0, hasTex(32.0) && tangentIn.w < 0.0));
  return normalize(t * xy.x + b * xy.y + n * map.z);
}
fn shIrradiance(nIn: vec3f) -> vec3f {
  let n = normalize(nIn);
  let basis = array<f32, 9>(0.28209479, 0.48860252*n.y, 0.48860252*n.z,
    0.48860252*n.x, 1.158825*(n.x*n.x - n.y*n.y), 2.31765*n.x*n.y,
    2.31765*n.z*n.x, 2.31765*n.y*n.z, 0.15769568*(3.0*n.z*n.z - 1.0));
  var irr = vec3f(0.0);
  for (var i: i32 = 0; i < 9; i = i + 1) { irr += u.sh[i].xyz * basis[i]; }
  return irr;
}
fn giIrradiance(worldPos: vec3f, nIn: vec3f) -> vec3f {
  // Trilinear SH2 probe-grid interpolation (#234) with per-corner
  // Chebyshev visibility weighting, renormalized (#252 L1);
  // mirrors sampleGIProbeGrid in gi.ts. Texture: width 9
  // (coefficient), height probeCount, x-fastest probe order;
  // alpha texel k = visibility moment k (0..5 axis-bin mean
  // distance [-x,+x,-y,+y,-z,+z], 6..8 axis-pair variance),
  // alpha < 0 = no visibility data, weight 1.
  // #425 anti-tiling (mirrors sampleGIProbeGrid): normal-biased
  // sample point (0.25 x min spacing) + smoothstep fractions.
  let n = normalize(nIn);
  let samplePos = worldPos + n * 0.25
    * min(u.giSpacing.x, min(u.giSpacing.y, u.giSpacing.z));
  let g = clamp((samplePos - u.giOrigin) / u.giSpacing,
    vec3f(0.0), u.giDims - vec3f(1.0));
  let base = min(floor(g), u.giDims - vec3f(2.0));
  let f0 = g - base;
  let frac = f0 * f0 * (vec3f(3.0) - 2.0 * f0);
  let basis = array<f32, 9>(0.28209479, 0.48860252*n.y, 0.48860252*n.z,
    0.48860252*n.x, 1.158825*(n.x*n.x - n.y*n.y), 2.31765*n.x*n.y,
    2.31765*n.z*n.x, 2.31765*n.y*n.z, 0.15769568*(3.0*n.z*n.z - 1.0));
  var rawWeights = array<f32, 8>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  var weights = array<f32, 8>(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  var weightSum = 0.0;
  var corner = 0;
  for (var cz = 0; cz < 2; cz = cz + 1) {
    for (var cy = 0; cy < 2; cy = cy + 1) {
      for (var cx = 0; cx < 2; cx = cx + 1) {
        let tri = select(1.0 - frac.x, frac.x, cx == 1)
          * select(1.0 - frac.y, frac.y, cy == 1)
          * select(1.0 - frac.z, frac.z, cz == 1);
        let probe = i32(base.x) + cx
          + i32(u.giDims.x) * (i32(base.y) + cy
            + i32(u.giDims.y) * (i32(base.z) + cz));
        let probePos = u.giOrigin
          + (base + vec3f(f32(cx), f32(cy), f32(cz))) * u.giSpacing;
        let toPoint = samplePos - probePos;
        let dist = length(toPoint);
        let dir = toPoint / max(dist, 0.0001);
        let ad = abs(dir);
        var axis = 0;
        var sign = select(0, 1, dir.x > 0.0);
        if (ad.y >= ad.x && ad.y >= ad.z) {
          axis = 1; sign = select(0, 1, dir.y > 0.0);
        } else if (ad.z >= ad.x && ad.z >= ad.y) {
          axis = 2; sign = select(0, 1, dir.z > 0.0);
        }
        let mean = textureLoad(giTex, vec2i(axis * 2 + sign, probe), 0).a;
        let variance = textureLoad(giTex, vec2i(6 + axis, probe), 0).a;
        var vis = 1.0;
        if (mean >= 0.0 && dist > mean) {
          let diff = dist - mean;
          let cheb = variance / (variance + diff * diff);
          vis = cheb * cheb;
        }
        rawWeights[corner] = tri;
        weights[corner] = tri * vis;
        weightSum += tri * vis;
        corner = corner + 1;
      }
    }
  }
  var irr = vec3f(0.0);
  corner = 0;
  for (var cz = 0; cz < 2; cz = cz + 1) {
    for (var cy = 0; cy < 2; cy = cy + 1) {
      for (var cx = 0; cx < 2; cx = cx + 1) {
        // Renormalize; every corner occluded falls back to plain
        // trilinear, never black.
        var w = rawWeights[corner];
        if (weightSum > 0.000000001) { w = weights[corner] / weightSum; }
        let probe = i32(base.x) + cx
          + i32(u.giDims.x) * (i32(base.y) + cy
            + i32(u.giDims.y) * (i32(base.z) + cz));
        for (var k = 0; k < 9; k = k + 1) {
          irr += w * basis[k]
            * textureLoad(giTex, vec2i(k, probe), 0).rgb;
        }
        corner = corner + 1;
      }
    }
  }
  return max(irr, vec3f(0.0));
}
fn pointShadow(worldPos: vec3f, n: vec3f) -> f32 {
  // Cube shadow map (#250): six faces in the CSM depth array,
  // face picked by dominant axis of (receiver - light); the face
  // VPs ride in csm.cascadeVP. PCF4 diagonal taps like CSM.
  // shadowParams = (enabled, bias, normalBias, texel);
  // shadowParams2 = (near, far, exposure, -) (#436: .z is
  // scene exposure, pre-ACES; default 1). Face VPs carry the
  // [0,1] clip-z remap on this lane, so receiver depth is
  // sClip.z / sClip.w directly; v flips because WebGPU texture
  // v=0 is the top row while clip y is up.
  if (u.shadowParams.x < 0.5 || u.receiveShadow < 0.5) { return 1.0; }
  let pos = worldPos + n * u.shadowParams.z;
  let dir = pos - u.lightPos;
  let ad = abs(dir);
  var face = 0;
  if (ad.x >= ad.y && ad.x >= ad.z) { face = select(1, 0, dir.x > 0.0); }
  else if (ad.y >= ad.z) { face = select(3, 2, dir.y > 0.0); }
  else { face = select(5, 4, dir.z > 0.0); }
  let sClip = csm.cascadeVP[face] * vec4f(pos, 1.0);
  if (sClip.w <= 0.0) { return 1.0; }
  let ndc = sClip.xyz / sClip.w;
  if (ndc.z <= 0.0 || ndc.z >= 1.0) { return 1.0; }
  let suv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let d = ndc.z;
  let texel = u.shadowParams.w;
  let bias = u.shadowParams.y;
  var lit = 0.0;
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), face, 0));
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), face, 0));
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), face, 0));
  lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), face, 0));
  return lit * 0.25;
}

fn sdfDistanceAt(p: vec3f) -> f32 {
  // Outside the baked volume: distance to the box, so the march
  // exits instead of clamping to an edge voxel (#415).
  let q = max(u.sdfOrigin - p, p - (u.sdfOrigin + u.sdfExtent));
  let outside = length(max(q, vec3f(0.0)));
  if (outside > 0.0) { return outside + u.sdfVoxel; }
  let uvw = (p - u.sdfOrigin) / u.sdfExtent;
  return textureSampleLevel(sdfTex, sdfSamp, uvw, 0.0).r;
}
fn sdfSoftShadow(worldPos: vec3f, n: vec3f, fragXY: vec2f) -> f32 {
  // iq soft shadow (#415): sphere-trace the baked SDF toward the
  // point light; sdfParams = (softness k, maxSteps, bias, intensity).
  if (u.sdfEnabled < 0.5 || u.receiveShadow < 0.5) { return 1.0; }
  let toLight = u.lightPos - worldPos;
  let len = length(toLight);
  if (len < 0.0001) { return 1.0; }
  let dir = toLight / len;
  // Per-pixel jitter breaks voxel step-lattice contour bands on
  // grazing floors (no temporal accumulation in this slice).
  let jitter = fract(52.9829189 * fract(dot(fragXY,
    vec2f(0.06711056, 0.00583715))));
  var t = max(u.sdfParams.z, 0.001) + jitter * u.sdfVoxel * 2.0;
  var res = 1.0;
  let steps = i32(u.sdfParams.y);
  for (var i: i32 = 0; i < 64; i = i + 1) {
    if (i >= steps || t >= len - max(0.25, u.sdfVoxel * 4.0)) { break; }
    let d = sdfDistanceAt(worldPos + n * u.sdfParams.z + dir * t);
    if (d < 0.001) { res = 0.0; break; }
    res = min(res, u.sdfParams.x * d / t);
    t += max(d * 0.85, u.sdfVoxel * 0.15);
  }
  return mix(1.0, clamp(res, 0.0, 1.0), u.sdfParams.w);
}
@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
  // #261 alpha: MASK discards below cutoff (textured baseColor only);
  // BLEND passes texture alpha through to the framebuffer alpha.
  var outAlpha = 1.0;
  if (hasTex(1.0)) {
    let a = textureSample(baseColorTex, baseColorSamp, in.uv).a;
    if (u.alphaMode > 0.5 && u.alphaMode < 1.5 && a < u.alphaCutoff) { discard; }
    if (u.alphaMode > 1.5) { outAlpha = a; }
  }
  let base = in.color * u.color;
  var rgb = base;
  if (u.mode < 0.5) {
    let n = normalize(in.normal);
    let toLight = u.lightPos - in.worldPos;
    let dist = length(toLight);
    let l = toLight / max(dist, 0.0001);
    let diff = max(dot(n, l), 0.0);
    let atten = u.intensity / (1.0 + 0.12 * dist * dist);
    let v = normalize(u.cameraPos - in.worldPos);
    let h = normalize(l + v);
    let spec = pow(max(dot(n, h), 0.0), 48.0) * 0.35;
    let shadow = pointShadow(in.worldPos, n) * sdfSoftShadow(in.worldPos, n, in.position.xy);
    rgb = base * (u.ambient + u.lightColor * diff * atten * shadow)
        + u.lightColor * spec * atten * shadow;
  } else if (u.mode > 4.5 && u.mode < 5.5) {
    // Textured material (#260): flags select which slots sample.
    // Factor-only meshes (flags 0) take the exact pre-#260 path.
    var n = normalize(in.normal);
    var metal = u.metalness;
    var rough = u.pad0;
    var albedo = select(base, in.color, u.useFace > 0.5);
    var occ = 1.0;
    if (hasTex(1.0)) { albedo = textureSample(baseColorTex, baseColorSamp, in.uv).rgb * u.color; }
    if (hasTex(2.0)) {
      let mr = textureSample(mrTex, mrSamp, in.uv);
      metal = u.metalness * mr.b;
      rough = u.pad0 * mr.g;
    }
    if (hasTex(4.0)) { n = perturbNormal(in.normal, in.tangent, in.uv); }
    if (hasTex(16.0)) { occ = mix(1.0, textureSample(occlusionTex, occlusionSamp, in.uv).r, u.occlusionStrength); }
    var radiance = vec3f(0.0);
    for (var i: i32 = 0; i < 8; i = i + 1) {
      let toLight = pbr.lightPos[i].xyz - in.worldPos;
      let dist = length(toLight);
      if (dist < pbr.lightRadius && dist > 0.0001) {
        let l = toLight / dist;
        let atten = pow(1.0 - dist / pbr.lightRadius, 2.0);
        let ndl = max(dot(n, l), 0.0);
        let h = normalize(l + vec3f(0.0, 0.0, -1.0));
        let spec = pow(max(dot(n, h), 0.0), mix(32.0, 4.0, rough)) * metal;
        radiance += albedo * occ * pbr.lightColor[i].xyz * ndl * atten
          + pbr.lightColor[i].xyz * spec * atten;
      }
    }
    // Normal bias: sample from worldPos pushed along the normal
    // (mirrors pointShadow) so shadow edges attach to the caster
    // footprint instead of peter-panning off it.
    let sPos = in.worldPos + n * csm.normalBias;
    let lPos = csm.shadowView * vec4f(sPos, 1.0);
    var ci = 5;
    for (var i: i32 = 0; i < 6; i = i + 1) {
      if (-lPos.z < splitAt(i + 1)) { ci = i; break; } }
    var shadow = 1.0;
    let sClip = csm.cascadeVP[ci] * vec4f(sPos, 1.0);
    if (all(abs(sClip.xy) < vec2(1.0))) {
      // WebGPU: cascadeVP remapped to clip z ∈ [0, w] (shadowPlan /
      // packCSMUniforms remapDepth), so d is NDC z, and texture
      // v=0 is the top row while clip y is up (same as pointShadow).
      let suv = vec2f(sClip.x * 0.5 + 0.5, 0.5 - sClip.y * 0.5);
      let d = sClip.z / sClip.w;
      let texel = select(1.0 / 1024.0, csm.texel, csm.texel > 0.0);
      let bias = biasAt(ci);
      var lit = 0.0;
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), ci, 0));
      shadow = lit * 0.25; }
    let keyDir = normalize(csm.keyPos - in.worldPos);
    let keyNdl = max(dot(n, keyDir), 0.0);
    let kh = normalize(keyDir + vec3f(0.0, 0.0, -1.0));
    let keySpec = pow(max(dot(n, kh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * csm.keyColor * keyNdl * shadow
      + csm.keyColor * keySpec * shadow;
    let fillDir = normalize(pbr.fillPos - in.worldPos);
    let fillNdl = max(dot(n, fillDir), 0.0);
    let fh = normalize(fillDir + vec3f(0.0, 0.0, -1.0));
    let fillSpec = pow(max(dot(n, fh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * pbr.fillColor * fillNdl + pbr.fillColor * fillSpec;
    let f0 = mix(vec3f(0.04), albedo, metal);
    radiance += albedo * occ * pbr.envRadiance * (1.0 - metal)
      + f0 * pbr.envRadiance * (1.0 - rough) * (0.4 + 0.6 * max(n.y, 0.0));
    let x = max(radiance, vec3f(0.0)) * u.shadowParams2.z; // #436 exposure, pre-ACES
    let aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14),
      vec3f(0.0), vec3f(1.0));
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3f(1.0 / 2.4)) - 0.055,
      step(vec3f(0.0031308), aces));
  } else if (u.mode > 3.5 && u.mode < 4.5) {
    let n = normalize(in.normal);
    let viewDir = normalize(in.worldPos - u.cameraPos);
    let refl = reflect(viewDir, n);
    let spec = textureSampleLevel(envTex, envSamp, refl,
      clamp(u.pad0, 0.0, 1.0) * u.pad1).rgb;
    let diff = textureSampleLevel(envTex, envSamp, n, u.pad1).rgb;
    let probe = shIrradiance(in.normal);
    // Normal bias: sample from worldPos pushed along the normal
    // (mirrors pointShadow) so shadow edges attach to the caster
    // footprint instead of peter-panning off it.
    let sPos = in.worldPos + n * csm.normalBias;
    let lPos = csm.shadowView * vec4f(sPos, 1.0);
    var ci = 5;
    for (var i: i32 = 0; i < 6; i = i + 1) {
      if (-lPos.z < splitAt(i + 1)) { ci = i; break; } }
    var shadow = 1.0;
    let sClip = csm.cascadeVP[ci] * vec4f(sPos, 1.0);
    if (all(abs(sClip.xy) < vec2(1.0))) {
      // WebGPU: cascadeVP remapped to clip z ∈ [0, w] (shadowPlan /
      // packCSMUniforms remapDepth), so d is NDC z, and texture
      // v=0 is the top row while clip y is up (same as pointShadow).
      let suv = vec2f(sClip.x * 0.5 + 0.5, 0.5 - sClip.y * 0.5);
      let d = sClip.z / sClip.w;
      let texel = select(1.0 / 1024.0, csm.texel, csm.texel > 0.0);
      let bias = biasAt(ci);
      var lit = 0.0;
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), ci, 0));
      shadow = lit * 0.25; }
    let keyDir = normalize(csm.keyPos - in.worldPos);
    let key = max(dot(n, keyDir), 0.0) * shadow;
    // Combined (#355): IBL + GI probe + shadowed key, then ACES +
    // sRGB encode — the same filmic tail as modes 5 and 7.
    // Coefficients retuned for the filmic tail (#357): the unshadowed
    // floor (0.15/diff/spec/probe) dominated the shadowed key, so
    // ACES+sRGB flattened ground/shadow to 230/219 (1.05x). Floor
    // x0.4 + key x1.5 restores lit/shadow to ~219/169 (1.29x) in
    // ACES math, matching the pre-#355 239/170 contrast.
    var combined = base * (0.06 + diff * 0.12 + spec * 0.2 + probe * 0.18 / 3.14159265
        + csm.keyColor * key * 1.5);
    let x = max(combined, vec3f(0.0)) * u.shadowParams2.z; // #436 exposure, pre-ACES
    let aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14),
      vec3f(0.0), vec3f(1.0));
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3f(1.0 / 2.4)) - 0.055,
      step(vec3f(0.0031308), aces));
  } else if (u.mode > 2.5 && u.mode < 3.5) {
    let n = normalize(in.normal);
    let viewDir = normalize(in.worldPos - u.cameraPos);
    let refl = reflect(viewDir, n);
    let spec = textureSampleLevel(envTex, envSamp, refl,
      clamp(u.pad0, 0.0, 1.0) * u.pad1).rgb;
    let diff = textureSampleLevel(envTex, envSamp, n, u.pad1).rgb;
    rgb = base * (0.15 + diff * 0.4 + spec * 1.2);
  } else if (u.mode > 6.5 && u.mode < 7.5) {
    // Merged (#262, #355): textured albedo x (CSM-shadowed key +
    // point direct + GI probe indirect + env/fill term) + ACES. GI
    // is NOT shadow-mapped again (probes already integrate
    // occlusion/bounce).
    var n = normalize(in.normal);
    var metal = u.metalness;
    var rough = u.pad0;
    var albedo = select(base, in.color, u.useFace > 0.5);
    var occ = 1.0;
    if (hasTex(1.0)) { albedo = textureSample(baseColorTex, baseColorSamp, in.uv).rgb * u.color; }
    if (hasTex(2.0)) {
      let mr = textureSample(mrTex, mrSamp, in.uv);
      metal = u.metalness * mr.b;
      rough = u.pad0 * mr.g;
    }
    if (hasTex(4.0)) { n = perturbNormal(in.normal, in.tangent, in.uv); }
    if (hasTex(16.0)) { occ = mix(1.0, textureSample(occlusionTex, occlusionSamp, in.uv).r, u.occlusionStrength); }
    // Normal bias: sample from worldPos pushed along the normal
    // (mirrors pointShadow) so shadow edges attach to the caster
    // footprint instead of peter-panning off it.
    let sPos = in.worldPos + n * csm.normalBias;
    let lPos = csm.shadowView * vec4f(sPos, 1.0);
    var ci = 5;
    for (var i: i32 = 0; i < 6; i = i + 1) {
      if (-lPos.z < splitAt(i + 1)) { ci = i; break; } }
    var shadow = 1.0;
    let sClip = csm.cascadeVP[ci] * vec4f(sPos, 1.0);
    if (all(abs(sClip.xy) < vec2(1.0))) {
      // WebGPU: cascadeVP remapped to clip z ∈ [0, w] (shadowPlan /
      // packCSMUniforms remapDepth), so d is NDC z, and texture
      // v=0 is the top row while clip y is up (same as pointShadow).
      let suv = vec2f(sClip.x * 0.5 + 0.5, 0.5 - sClip.y * 0.5);
      let d = sClip.z / sClip.w;
      let texel = select(1.0 / 1024.0, csm.texel, csm.texel > 0.0);
      let bias = biasAt(ci);
      var lit = 0.0;
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, -texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(-texel, texel), ci, 0));
      lit += step(d - bias, textureSampleLevel(shadowTex, shadowSamp, suv + vec2(texel, texel), ci, 0));
      shadow = lit * 0.25; }
    var radiance = vec3f(0.0);
    let keyDir = normalize(csm.keyPos - in.worldPos);
    let keyNdl = max(dot(n, keyDir), 0.0);
    let kh = normalize(keyDir + vec3f(0.0, 0.0, -1.0));
    let keySpec = pow(max(dot(n, kh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * csm.keyColor * keyNdl * shadow
      + csm.keyColor * keySpec * shadow;
    let toLight = u.lightPos - in.worldPos;
    let dist = length(toLight);
    let l = toLight / max(dist, 0.0001);
    let diff = max(dot(n, l), 0.0);
    let atten = u.intensity / (1.0 + 0.12 * dist * dist);
    let v = normalize(u.cameraPos - in.worldPos);
    let h = normalize(l + v);
    let spec = pow(max(dot(n, h), 0.0), 48.0) * 0.35 * metal;
    radiance += albedo * occ * u.lightColor * diff * atten
      + u.lightColor * spec * atten;
    radiance += albedo * occ * u.giIntensity * giIrradiance(in.worldPos, n) / 3.14159265;
    // Env/fill term (#355): same PBR env form as mode 5 — diffuse
    // fill scaled by (1 - metal), plus Fresnel-weighted specular.
    // pbr.envRadiance is the zero-filled PBR pack when scene.pbr
    // is absent, so the term is exact-zero without a PBR scene.
    let f0 = mix(vec3f(0.04), albedo, metal);
    radiance += albedo * occ * pbr.envRadiance * (1.0 - metal)
      + f0 * pbr.envRadiance * (1.0 - rough) * (0.4 + 0.6 * max(n.y, 0.0));
    let x = max(radiance, vec3f(0.0)) * u.shadowParams2.z; // #436 exposure, pre-ACES
    let aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14),
      vec3f(0.0), vec3f(1.0));
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3f(1.0 / 2.4)) - 0.055,
      step(vec3f(0.0031308), aces));
  } else if (u.mode > 5.5 && u.mode < 6.5) {
    // GI (#234): direct point light + baked probe-grid irradiance.
    let n = normalize(in.normal);
    let toLight = u.lightPos - in.worldPos;
    let dist = length(toLight);
    let l = toLight / max(dist, 0.0001);
    let diff = max(dot(n, l), 0.0);
    let atten = u.intensity / (1.0 + 0.12 * dist * dist);
    let v = normalize(u.cameraPos - in.worldPos);
    let h = normalize(l + v);
    let spec = pow(max(dot(n, h), 0.0), 48.0) * 0.12;
    // Direct term shadowed (#250); GI probe term unshadowed.
    let shadow = pointShadow(in.worldPos, n) * sdfSoftShadow(in.worldPos, n, in.position.xy);
    rgb = base * (u.ambient + u.lightColor * diff * atten * shadow
        + u.giIntensity * giIrradiance(in.worldPos, n) / 3.14159265)
        + u.lightColor * spec * atten * shadow;
  } else if (u.mode > 1.5 && u.mode < 2.5) {
    rgb = base * (0.15 + shIrradiance(in.normal) / 3.14159265);
  }
  // Scene-level tonemap (#356): ACES + sRGB tail for modes without
  // their own baked tonemap (4 combined / 5 pbr / 7 merged already
  // apply it inline, so the flag is ignored there — otherwise
  // exposure (#436) would apply twice). Emissive stays additive
  // after the tail, matching the 4/5/7 path.
  let sceneTonemap = u.tonemap > 0.5
    && !((u.mode > 3.5 && u.mode < 5.5) || (u.mode > 6.5 && u.mode < 7.5));
  if (sceneTonemap) {
    let x = max(rgb, vec3f(0.0)) * u.shadowParams2.z; // #436 exposure, pre-ACES
    let aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14),
      vec3f(0.0), vec3f(1.0));
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3f(1.0 / 2.4)) - 0.055,
      step(vec3f(0.0031308), aces));
  }
  // Interleaved-gradient-noise dither (+/-0.5/255): smooth gradients
  // (point-light falloff) otherwise quantize to visible 8-bit contour
  // bands on the rgba8 canvas (Brady, 2026-12-28).
  let ign = fract(52.9829189 * fract(dot(in.position.xy,
    vec2f(0.06711056, 0.00583715))));
  let emissive = select(u.emissive, u.emissive * textureSample(emissiveTex, emissiveSamp, in.uv).rgb, hasTex(8.0));
  return vec4f(rgb + emissive + (ign - 0.5) / 255.0, outAlpha);
}`;

/** WebGPU GTAO pass shader (WGSL, #314).
 *  Horizon integration in the tangent plane: reconstruct view
 *  position from depth, estimate the normal from the depth
 *  gradient, then for 16 golden-angle directions x 12 jittered
 * steps find the steepest occluder (sin of elevation:
 * height over occluder length, step-distance falloff)
 * and take visibility from the horizon
 *  angle (mirrors gtao.ts). Multi-bounce uses the
 *  scene colour luminance as the bounce albedo. `mode` 0 =
 *  modulate colour in place; 1 = write the AO factor alone
 *  (half-res buffer for the bilateral upsample pass). The
 *  depth24plus texture stores raw GL NDC z (clip z/w in
 *  [-1, 1]) for the GL-style projection the demos use, so
 *  reconstruct takes `ndc.z = depth` and the hit test uses
 *  `expected = clip.z / clip.w` (#314 HOLD #1). */
export const AO_WGSL = /* wgsl */ `
struct AOUniforms { invVP: mat4x4f, proj: mat4x4f, resolution: vec2f,
  radius: f32, bias: f32, intensity: f32, multiBounce: f32, mode: f32, pad: f32 }
@group(0) @binding(0) var<uniform> ao: AOUniforms;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var depthSampler: sampler;
@group(0) @binding(3) var colorTex: texture_2d<f32>;
@group(0) @binding(4) var colorSampler: sampler;
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[idx], 0.0, 1.0); }
fn reconstruct(uv: vec2f) -> vec3f {
  let depth = textureSampleLevel(depthTex, depthSampler, uv, 0);
  // Raw GL NDC z: the depth texture stores clip z/w in [-1, 1]
  // for the GL-style projection (#314 HOLD #1) — no *2-1 remap.
  let ndc = vec3(uv.x * 2.0 - 1.0, -(uv.y * 2.0 - 1.0), depth);
  var vp = ao.invVP * vec4f(ndc, 1.0);
  return vp.xyz / vp.w; }
@fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let uv = position.xy / ao.resolution;
  let viewPos = reconstruct(uv);
  let texel = 1.0 / ao.resolution;
  let px = reconstruct(uv + vec2(texel.x, 0.0)) - viewPos;
  let py = reconstruct(uv + vec2(0.0, texel.y)) - viewPos;
  var normal = normalize(cross(py, px));
  if (dot(normal, viewPos) > 0.0) { normal = -normal; }
  let arb = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(normal.x) > 0.9);
  let tangent = normalize(arb - normal * dot(arb, normal));
  let bitangent = normalize(cross(normal, tangent));
  let depth = textureSampleLevel(depthTex, depthSampler, uv, 0);
  let color = textureSampleLevel(colorTex, colorSampler, uv, 0).rgb;
  var ambient = 0.0;
  for (var d: i32 = 0; d < 16; d = d + 1) {
    let theta = 2.39996322972865 * f32(d);
    let dir = tangent * cos(theta) + bitangent * sin(theta);
    // Per-direction jitter (golden-ratio fractional part) so the
    // step lattice never draws a stationary ring edge.
    let jitter = fract(f32(d) * 0.618033988749895);
    var maxRatio = 0.0;
    for (var step: i32 = 0; step < 12; step = step + 1) {
      let dist = ao.radius * (f32(step) + 0.5 + (jitter - 0.5) * 0.5) / 12.0;
      let samplePos = viewPos + dir * dist;
      let clip = ao.proj * vec4f(samplePos, 1.0);
      if (clip.w <= 0.0001) { continue; }
      var suv = vec2(clip.xy / clip.w * 0.5 + 0.5);
      suv.y = 1.0 - suv.y;
      if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) { continue; }
      // Raw NDC expected depth, matching reconstruct (#314 HOLD #1).
      let expected = clip.z / clip.w;
      let sampled = textureSampleLevel(depthTex, depthSampler, suv, 0);
      if (sampled < expected) {
        let occluder = reconstruct(suv) - viewPos;
        let tangentDist = dot(occluder, dir);
        let height = dot(occluder, normal);
        if (tangentDist > 0.000001 && height > ao.bias) {
          let falloff = 1.0 - 0.5 * min(1.0, dist / ao.radius);
          maxRatio = max(maxRatio, height / length(occluder) * falloff); } } }
    // Linear-in-sin visibility (gtao.ts GTAO_VISIBILITY_GAIN):
    // cos(asin(ratio)) under-darkened ~10x vs Suzanne reference;
    // tan gains drew the face band. World-space height bias.
    ambient += clamp(1.0 - 0.85 * maxRatio, 0.0, 1.0); }
  ambient /= 16.0;
  // Multi-bounce: bounce albedo from colour luminance.
  let albedo = clamp(0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b, 0.0, 1.0);
  if (ao.multiBounce > 0.5) {
    for (var i: i32 = 0; i < 2; i = i + 1) {
      ambient = ambient + (1.0 - ambient) * albedo * ambient; } }
  ambient = clamp(ambient, 0.0, 1.0);
  let factor = 1.0 - (1.0 - ambient * ambient) * ao.intensity;
  if (ao.mode > 0.5) { return vec4f(factor, 0.0, 0.0, 1.0); }
  let ign = fract(52.9829189 * fract(dot(position.xy,
    vec2f(0.06711056, 0.00583715))));
  return vec4f(color * factor + (ign - 0.5) / 255.0, 1.0); }`;

/** Alias: the AO pass is GTAO since #314. */
export const GTAO_WGSL = AO_WGSL;

/** WebGPU half-res bilateral upsample (WGSL, #314): blends the
 *  four half-res AO neighbours of a full-res pixel, weighted by
 *  depth and luminance Gaussians against the centre sample
 *  (mirrors bilateralWeight in gtao.ts). */
export const UPSAMPLE_WGSL = /* wgsl */ `
struct UpUniforms { resolution: vec2f, halfTexel: vec2f, sigmaDepth: f32, sigmaLum: f32 }
@group(0) @binding(0) var<uniform> up: UpUniforms;
@group(0) @binding(1) var aoHalfTex: texture_2d<f32>;
@group(0) @binding(2) var aoSampler: sampler;
@group(0) @binding(3) var depthTex: texture_depth_2d;
@group(0) @binding(4) var depthSampler: sampler;
@group(0) @binding(5) var colorTex: texture_2d<f32>;
@group(0) @binding(6) var colorSampler: sampler;
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[idx], 0.0, 1.0); }
fn lum(rgb: vec3f) -> f32 { return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b; }
@fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let uv = position.xy / up.resolution;
  let centerDepth = textureSampleLevel(depthTex, depthSampler, uv, 0);
  let centerColor = textureSampleLevel(colorTex, colorSampler, uv, 0).rgb;
  var sum = 0.0; var wsum = 0.0;
  for (var oy: i32 = -1; oy <= 1; oy = oy + 2) {
    for (var ox: i32 = -1; ox <= 1; ox = ox + 2) {
      let nuv = uv + vec2(f32(ox), f32(oy)) * up.halfTexel;
      let w = exp(-0.5 * (pow((centerDepth - textureSampleLevel(depthTex, depthSampler, nuv, 0)) / up.sigmaDepth, 2.0)
        + pow((lum(centerColor) - lum(textureSampleLevel(colorTex, colorSampler, nuv, 0).rgb)) / up.sigmaLum, 2.0)));
      sum += w * textureSampleLevel(aoHalfTex, aoSampler, nuv, 0).r; wsum += w; } }
  let ign = fract(52.9829189 * fract(dot(position.xy,
    vec2f(0.06711056, 0.00583715))));
  return vec4f(centerColor * (sum / max(wsum, 1e-6)) + (ign - 0.5) / 255.0, 1.0); }`;

/**
 * GI relight compute (#413): one thread per probe over the packed
 * capture (gi.ts GIRelightCapture), mirroring the CPU relight in
 * gi.ts exactly — cached-hit direct (shadow-ray occluded point
 * lights + sun), previous-grid indirect feedback through the
 * visibility-folded trilinear corners, SH2 projection with the
 * precomputed basis weights, hysteresis blend against the previous
 * texture. Reads prevTex (textureLoad), writes nextTex (storage);
 * alpha (visibility moments) is carried through unchanged.
 * Inside-geometry probes average their valid neighbours' previous
 * coefficients (CPU averages the fresh ones; one frame of lag at
 * hysteresis rates, steady state identical).
 */
export const GI_RELIGHT_WGSL = /* wgsl */ `
struct RelightUniforms {
  probeCount: u32, samples: u32, boxCount: u32, lightCount: u32,
  blend: f32, pad0: f32, pad1: f32, pad2: f32,
  sunDir: vec4f, sunColor: vec4f,
}
@group(0) @binding(0) var<uniform> u: RelightUniforms;
@group(0) @binding(1) var<storage, read> hits: array<vec4f>;
@group(0) @binding(2) var<storage, read> basisW: array<vec4f>;
@group(0) @binding(3) var<storage, read> missRad: array<vec4f>;
@group(0) @binding(4) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(5) var<storage, read> probeInfo: array<vec4f>;
@group(0) @binding(6) var<storage, read> lights: array<vec4f>;
@group(0) @binding(7) var prevTex: texture_2d<f32>;
@group(0) @binding(8) var nextTex: texture_storage_2d<rgba32float, write>;
@group(0) @binding(9) var<storage, read_write> probeIrr: array<vec4f>;

fn axisNormal(ndir: i32) -> vec3f {
  let axis = ndir / 2;
  let sign = select(-1.0, 1.0, (ndir % 2) == 1);
  var n = vec3f(0.0);
  if (axis == 0) { n.x = sign; } else if (axis == 1) { n.y = sign; }
  else { n.z = sign; }
  return n;
}
fn shBasis(n: vec3f) -> array<f32, 9> {
  return array<f32, 9>(0.28209479, 0.48860252*n.y, 0.48860252*n.z,
    0.48860252*n.x, 1.158825*(n.x*n.x - n.y*n.y), 2.31765*n.x*n.y,
    2.31765*n.z*n.x, 2.31765*n.y*n.z, 0.15769568*(3.0*n.z*n.z - 1.0));
}
fn occluded(o: vec3f, invL: vec3f, maxT: f32, ownBox: i32) -> bool {
  for (var b = 0u; b < u.boxCount; b = b + 1u) {
    if (i32(b) == ownBox) { continue; }
    let mn = boxes[b * 2u].xyz;
    let mx = boxes[b * 2u + 1u].xyz;
    let t1 = (mn - o) * invL;
    let t2 = (mx - o) * invL;
    let tMin = max(max(min(t1.x, t2.x), min(t1.y, t2.y)), min(t1.z, t2.z));
    let tMax = min(min(max(t1.x, t2.x), max(t1.y, t2.y)), max(t1.z, t2.z));
    if (tMin > 0.000001 && tMin <= tMax && tMin < maxT) { return true; }
  }
  return false;
}
fn invComp(v: f32) -> f32 { return select(1.0 / v, 1e9, v == 0.0); }

// Pass 1: per-probe irradiance for the 6 axis normals from the
// previous coefficients (mirrors CPU refreshProbeIrradiance), so
// pass 2's indirect term is 8 buffer reads per hit, not 72
// texture loads.
@compute @workgroup_size(64)
fn probeIrradiance(@builtin(global_invocation_id) gid: vec3u) {
  let probe = gid.x;
  if (probe >= u.probeCount) { return; }
  for (var dir = 0; dir < 6; dir = dir + 1) {
    let basis = shBasis(axisNormal(dir));
    var irr = vec3f(0.0);
    for (var k = 0; k < 9; k = k + 1) {
      irr += basis[k]
        * textureLoad(prevTex, vec2i(k, i32(probe)), 0).rgb;
    }
    probeIrr[probe * 6u + u32(dir)] = vec4f(irr, 0.0);
  }
}

@compute @workgroup_size(64)
fn relight(@builtin(global_invocation_id) gid: vec3u) {
  let probe = gid.x;
  if (probe >= u.probeCount) { return; }
  let info0 = probeInfo[probe * 2u];
  let info1 = probeInfo[probe * 2u + 1u];
  var acc = array<vec3f, 9>(vec3f(0.0), vec3f(0.0), vec3f(0.0),
    vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0),
    vec3f(0.0));
  if (info0.x > 0.5) {
    // Inside geometry: neighbour fill from previous coefficients.
    let fillCount = i32(info0.y);
    if (fillCount > 0) {
      let neighbours = array<i32, 6>(i32(info0.z), i32(info0.w),
        i32(info1.x), i32(info1.y), i32(info1.z), i32(info1.w));
      for (var j = 0; j < fillCount; j = j + 1) {
        for (var k = 0; k < 9; k = k + 1) {
          acc[k] += textureLoad(prevTex,
            vec2i(k, neighbours[j]), 0).rgb / f32(fillCount);
        }
      }
    }
  } else {
    for (var s = 0u; s < u.samples; s = s + 1u) {
      let hit = (probe * u.samples + s) * 7u;
      let posNdir = hits[hit];
      let albedoBox = hits[hit + 1u];
      var rad = vec3f(0.0);
      if (albedoBox.w < -0.5) {
        rad = missRad[s].xyz;
        if (all(rad == vec3f(0.0))) { continue; }
      } else {
        let hp = posNdir.xyz;
        let n = axisNormal(i32(posNdir.w));
        var direct = vec3f(0.0);
        for (var l = 0u; l < u.lightCount; l = l + 1u) {
          let toLight = lights[l * 2u].xyz - hp;
          let dist2 = dot(toLight, toLight);
          if (dist2 < 1e-12) { continue; }
          let dist = sqrt(dist2);
          let ld = toLight / dist;
          let ndl = dot(n, ld);
          if (ndl <= 0.0) { continue; }
          let invL = vec3f(invComp(ld.x), invComp(ld.y), invComp(ld.z));
          if (occluded(hp + n * 0.0001, invL, dist - 0.0001,
              i32(albedoBox.w))) { continue; }
          direct += lights[l * 2u + 1u].xyz * (ndl / (1.0 + 0.12 * dist2));
        }
        if (u.sunDir.w > 0.5) {
          let sd = u.sunDir.xyz;
          let sundl = dot(n, sd);
          if (sundl > 0.0) {
            let invL = vec3f(invComp(sd.x), invComp(sd.y), invComp(sd.z));
            if (!occluded(hp + n * 0.0001, invL, 1e30,
                i32(albedoBox.w))) {
              direct += u.sunColor.xyz * sundl;
            }
          }
        }
        // Indirect: previous grid at the hit point, axis-normal
        // irradiance per visibility-folded trilinear corner.
        var indirect = vec3f(0.0);
        let corners0 = hits[hit + 3u];
        let corners1 = hits[hit + 4u];
        let weights0 = hits[hit + 5u];
        let weights1 = hits[hit + 6u];
        let cornerIdx = array<i32, 8>(i32(corners0.x), i32(corners0.y),
          i32(corners0.z), i32(corners0.w), i32(corners1.x),
          i32(corners1.y), i32(corners1.z), i32(corners1.w));
        let cornerW = array<f32, 8>(weights0.x, weights0.y, weights0.z,
          weights0.w, weights1.x, weights1.y, weights1.z, weights1.w);
        for (var c = 0; c < 8; c = c + 1) {
          let w = cornerW[c];
          if (w == 0.0) { continue; }
          indirect += w * probeIrr[
            u32(cornerIdx[c]) * 6u + u32(posNdir.w)].xyz;
        }
        indirect = max(indirect, vec3f(0.0));
        rad = albedoBox.xyz * (direct + indirect) + hits[hit + 2u].xyz;
      }
      let bw0 = basisW[s * 3u];
      let bw1 = basisW[s * 3u + 1u];
      let bw2 = basisW[s * 3u + 2u];
      let weights = array<f32, 9>(bw0.x, bw0.y, bw0.z, bw1.x, bw1.y,
        bw1.z, bw2.x, bw2.y, bw2.z);
      for (var k = 0; k < 9; k = k + 1) { acc[k] += rad * weights[k]; }
    }
  }
  let keep = select(0.0, u.blend, info0.x < 0.5);
  for (var k = 0; k < 9; k = k + 1) {
    let prev = textureLoad(prevTex, vec2i(k, i32(probe)), 0);
    let fresh = acc[k];
    let value = keep * prev.rgb + (1.0 - keep) * fresh;
    textureStore(nextTex, vec2i(k, i32(probe)),
      vec4f(value, prev.a));
  }
}
`;

/** WebGL2 lane vertex shader (GLSL). */
export const GLSL_VERT = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 color;
layout(location=3) in vec2 uvIn;
layout(location=4) in vec4 tangentIn;
uniform mat4 uViewProj; uniform mat4 uModel;
out vec3 vWorld; out vec3 vNormal; out vec3 vColor;
out vec2 vUv; out vec4 vTangent;

void main() {
  vec4 world = uModel * vec4(position, 1.0);
  vWorld = world.xyz;
  vNormal = normalize(mat3(uModel) * normal);
  vColor = color;
  vUv = uvIn;
  vTangent = tangentIn;
  gl_Position = uViewProj * world;
}`;

/** WebGL2 lane fragment shader (GLSL): shared shading-mode switch. */
export const GLSL_FRAG = `#version 300 es
precision highp float;
in vec3 vWorld; in vec3 vNormal; in vec3 vColor;
in vec2 vUv; in vec4 vTangent;
uniform vec3 uCameraPos; uniform float uMode;
uniform vec3 uLightPos; uniform float uAmbient;
uniform vec3 uLightColor; uniform float uIntensity;
uniform vec3 uColor; uniform vec3 uEmissive;
uniform vec3 uSh[9];
uniform sampler2D uBaseColorTex; uniform sampler2D uMrTex;
uniform sampler2D uNormalTex; uniform sampler2D uEmissiveTex;
uniform sampler2D uOcclusionTex;
uniform samplerCube uEnvTex; uniform float uRoughness; uniform float uMaxLevel;
uniform sampler2D uShadowMaps[6]; uniform mat4 uShadowVPs[6];
uniform mat4 uShadowView; uniform float uSplits[7]; uniform float uCascadeBias[6];
uniform vec3 uKeyPos; uniform vec3 uKeyColor; uniform float uTexel; uniform float uNormalBias;
uniform float uMetalness; uniform float uUseFace;
uniform float uTexFlags; uniform float uNormalScale; uniform float uOcclusionStrength;
uniform float uAlphaMode; uniform float uAlphaCutoff;
uniform float uTonemap; // #356 scene-level tonemap flag (packed slot 107)
uniform float uExposure; // #436 scene exposure, pre-ACES (packed slot 114)
uniform vec3 uLightPos8[8]; uniform vec3 uLightColor8[8];
uniform float uLightRadius; uniform vec3 uEnvRadiance;
uniform vec3 uFillPos; uniform vec3 uFillColor;
uniform sampler2D uGiTex;
uniform vec4 uShadowParams; uniform float uReceiveShadow;
uniform vec3 uGiOrigin; uniform float uGiIntensity;
uniform vec3 uGiSpacing; uniform vec3 uGiDims;
precision highp sampler3D;
uniform sampler3D uSdfTex;
uniform vec3 uSdfOrigin; uniform float uSdfEnabled;
uniform vec3 uSdfExtent; uniform float uSdfVoxel;
uniform vec4 uSdfParams;
out vec4 fragColor;
vec3 shIrradiance(vec3 nIn) {
  vec3 n = normalize(nIn);
  float basis[9];
  basis[0] = 0.28209479; basis[1] = 0.48860252*n.y; basis[2] = 0.48860252*n.z;
  basis[3] = 0.48860252*n.x; basis[4] = 1.158825*(n.x*n.x - n.y*n.y);
  basis[5] = 2.31765*n.x*n.y; basis[6] = 2.31765*n.z*n.x;
  basis[7] = 2.31765*n.y*n.z; basis[8] = 0.15769568*(3.0*n.z*n.z - 1.0);
  vec3 irr = vec3(0.0);
  for (int i = 0; i < 9; i++) irr += uSh[i] * basis[i];
  return irr;
}
vec3 giIrradiance(vec3 worldPos, vec3 nIn) {
  // Trilinear SH2 probe-grid interpolation (#234) with per-corner
  // Chebyshev visibility weighting, renormalized (#252 L1), GLSL
  // mirror of the WGSL giIrradiance / gi.ts sampleGIProbeGrid.
  // Alpha texel k = visibility moment k (0..5 axis-bin mean
  // distance [-x,+x,-y,+y,-z,+z], 6..8 axis-pair variance),
  // alpha < 0 = no visibility data, weight 1.
  // #425 anti-tiling (mirrors sampleGIProbeGrid): normal-biased
  // sample point (0.25 x min spacing) + smoothstep fractions.
  vec3 n = normalize(nIn);
  vec3 samplePos = worldPos + n * 0.25
    * min(uGiSpacing.x, min(uGiSpacing.y, uGiSpacing.z));
  vec3 g = clamp((samplePos - uGiOrigin) / uGiSpacing,
    vec3(0.0), uGiDims - vec3(1.0));
  vec3 base = min(floor(g), uGiDims - vec3(2.0));
  vec3 f0 = g - base;
  vec3 frac = f0 * f0 * (vec3(3.0) - 2.0 * f0);
  float basis[9];
  basis[0] = 0.28209479; basis[1] = 0.48860252*n.y; basis[2] = 0.48860252*n.z;
  basis[3] = 0.48860252*n.x; basis[4] = 1.158825*(n.x*n.x - n.y*n.y);
  basis[5] = 2.31765*n.x*n.y; basis[6] = 2.31765*n.z*n.x;
  basis[7] = 2.31765*n.y*n.z; basis[8] = 0.15769568*(3.0*n.z*n.z - 1.0);
  float rawWeights[8];
  float weights[8];
  float weightSum = 0.0;
  int corner = 0;
  for (int cz = 0; cz < 2; cz++)
    for (int cy = 0; cy < 2; cy++)
      for (int cx = 0; cx < 2; cx++) {
        float tri = (cx == 1 ? frac.x : 1.0 - frac.x)
          * (cy == 1 ? frac.y : 1.0 - frac.y)
          * (cz == 1 ? frac.z : 1.0 - frac.z);
        int probe = int(base.x) + cx
          + int(uGiDims.x) * (int(base.y) + cy
            + int(uGiDims.y) * (int(base.z) + cz));
        vec3 probePos = uGiOrigin
          + (base + vec3(float(cx), float(cy), float(cz))) * uGiSpacing;
        vec3 toPoint = samplePos - probePos;
        float dist = length(toPoint);
        vec3 dir = toPoint / max(dist, 0.0001);
        vec3 ad = abs(dir);
        int axis = 0;
        int sign = dir.x > 0.0 ? 1 : 0;
        if (ad.y >= ad.x && ad.y >= ad.z) {
          axis = 1; sign = dir.y > 0.0 ? 1 : 0;
        } else if (ad.z >= ad.x && ad.z >= ad.y) {
          axis = 2; sign = dir.z > 0.0 ? 1 : 0;
        }
        float mean = texelFetch(uGiTex, ivec2(axis * 2 + sign, probe), 0).a;
        float variance = texelFetch(uGiTex, ivec2(6 + axis, probe), 0).a;
        float vis = 1.0;
        if (mean >= 0.0 && dist > mean) {
          float diff = dist - mean;
          float cheb = variance / (variance + diff * diff);
          vis = cheb * cheb;
        }
        rawWeights[corner] = tri;
        weights[corner] = tri * vis;
        weightSum += tri * vis;
        corner++;
      }
  vec3 irr = vec3(0.0);
  corner = 0;
  for (int cz = 0; cz < 2; cz++)
    for (int cy = 0; cy < 2; cy++)
      for (int cx = 0; cx < 2; cx++) {
        // Renormalize; every corner occluded falls back to plain
        // trilinear, never black.
        float w = rawWeights[corner];
        if (weightSum > 0.000000001) w = weights[corner] / weightSum;
        int probe = int(base.x) + cx
          + int(uGiDims.x) * (int(base.y) + cy
            + int(uGiDims.y) * (int(base.z) + cz));
        for (int k = 0; k < 9; k++)
          irr += w * basis[k] * texelFetch(uGiTex, ivec2(k, probe), 0).rgb;
        corner++;
      }
  return max(irr, vec3(0.0));
}
float pcf4(sampler2D depthMap, vec2 uv, float d, float texel, float bias);
float pointShadow(vec3 worldPos, vec3 n) {
  // Cube shadow map (#250), GLSL mirror of the WGSL pointShadow:
  // six faces in the CSM shadow-map units, face by dominant axis,
  // face VPs in uShadowVPs. GL clip space, so receiver depth is
  // ndc.z * 0.5 + 0.5 and v needs no flip.
  // uShadowParams = (enabled, bias, normalBias, texel).
  if (uShadowParams.x < 0.5 || uReceiveShadow < 0.5) return 1.0;
  vec3 pos = worldPos + n * uShadowParams.z;
  vec3 dir = pos - uLightPos;
  vec3 ad = abs(dir);
  int face = 0;
  if (ad.x >= ad.y && ad.x >= ad.z) face = dir.x > 0.0 ? 0 : 1;
  else if (ad.y >= ad.z) face = dir.y > 0.0 ? 2 : 3;
  else face = dir.z > 0.0 ? 4 : 5;
  vec4 sClip = vec4(0.0);
  if (face == 0) sClip = uShadowVPs[0] * vec4(pos, 1.0);
  if (face == 1) sClip = uShadowVPs[1] * vec4(pos, 1.0);
  if (face == 2) sClip = uShadowVPs[2] * vec4(pos, 1.0);
  if (face == 3) sClip = uShadowVPs[3] * vec4(pos, 1.0);
  if (face == 4) sClip = uShadowVPs[4] * vec4(pos, 1.0);
  if (face == 5) sClip = uShadowVPs[5] * vec4(pos, 1.0);
  if (sClip.w <= 0.0) return 1.0;
  vec3 ndc = sClip.xyz / sClip.w;
  if (ndc.z <= -1.0 || ndc.z >= 1.0) return 1.0;
  vec2 suv = ndc.xy * 0.5 + 0.5;
  float d = ndc.z * 0.5 + 0.5;
  float texel = uShadowParams.w;
  float bias = uShadowParams.y;
  float lit = 0.0;
  if (face == 0) lit = pcf4(uShadowMaps[0], suv, d, texel, bias) * 4.0;
  if (face == 1) lit = pcf4(uShadowMaps[1], suv, d, texel, bias) * 4.0;
  if (face == 2) lit = pcf4(uShadowMaps[2], suv, d, texel, bias) * 4.0;
  if (face == 3) lit = pcf4(uShadowMaps[3], suv, d, texel, bias) * 4.0;
  if (face == 4) lit = pcf4(uShadowMaps[4], suv, d, texel, bias) * 4.0;
  if (face == 5) lit = pcf4(uShadowMaps[5], suv, d, texel, bias) * 4.0;
  return lit * 0.25;
}
float pcf4(sampler2D depthMap, vec2 uv, float d, float texel, float bias) {
  float lit = 0.0;
  lit += step(d - bias, texture(depthMap, uv + vec2(-texel, -texel)).r);
  lit += step(d - bias, texture(depthMap, uv + vec2(texel, -texel)).r);
  lit += step(d - bias, texture(depthMap, uv + vec2(-texel, texel)).r);
  lit += step(d - bias, texture(depthMap, uv + vec2(texel, texel)).r);
  return lit * 0.25;
}
bool hasTex(float flag) { return (int(uTexFlags) & int(flag)) != 0; }
vec3 perturbNormal(vec3 nIn, vec4 tangentIn, vec2 uvIn) {
  vec3 n = normalize(nIn);
  vec3 map = textureLod(uNormalTex, uvIn, 0.0).rgb * 2.0 - 1.0;
  vec2 xy = map.xy * uNormalScale;
  vec3 t;
  if (hasTex(32.0)) {
    t = normalize(tangentIn.xyz - n * dot(tangentIn.xyz, n));
  } else {
    vec3 a = abs(n.x) > 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    t = normalize(a - n * dot(a, n));
  }
  vec3 b = normalize(cross(n, t) * ((hasTex(32.0) && tangentIn.w < 0.0) ? -1.0 : 1.0));
  return normalize(t * xy.x + b * xy.y + n * map.z);
}
float sdfDistanceAt(vec3 p) {
  vec3 q = max(uSdfOrigin - p, p - (uSdfOrigin + uSdfExtent));
  float outside = length(max(q, vec3(0.0)));
  if (outside > 0.0) return outside + uSdfVoxel;
  return textureLod(uSdfTex, (p - uSdfOrigin) / uSdfExtent, 0.0).r;
}
float sdfSoftShadow(vec3 worldPos, vec3 n) {
  // iq soft shadow (#415), GLSL mirror of the WGSL march.
  if (uSdfEnabled < 0.5 || uReceiveShadow < 0.5) return 1.0;
  vec3 toLight = uLightPos - worldPos;
  float len = length(toLight);
  if (len < 0.0001) return 1.0;
  vec3 dir = toLight / len;
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy,
    vec2(0.06711056, 0.00583715))));
  float t = max(uSdfParams.z, 0.001) + jitter * uSdfVoxel * 2.0;
  float res = 1.0;
  int steps = int(uSdfParams.y);
  for (int i = 0; i < 64; i++) {
    if (i >= steps || t >= len - max(0.25, uSdfVoxel * 4.0)) break;
    float d = sdfDistanceAt(worldPos + n * uSdfParams.z + dir * t);
    if (d < 0.001) { res = 0.0; break; }
    res = min(res, uSdfParams.x * d / t);
    t += max(d * 0.85, uSdfVoxel * 0.15);
  }
  return mix(1.0, clamp(res, 0.0, 1.0), uSdfParams.w);
}
void main() {
  // #261 alpha: MASK discards below cutoff (textured baseColor only);
  // BLEND passes texture alpha through to the framebuffer alpha.
  float outAlpha = 1.0;
  if (hasTex(1.0)) {
    float a = textureLod(uBaseColorTex, vUv, 0.0).a;
    if (uAlphaMode > 0.5 && uAlphaMode < 1.5 && a < uAlphaCutoff) discard;
    if (uAlphaMode > 1.5) outAlpha = a;
  }
  vec3 base = vColor * uColor;
  vec3 rgb = base;
  if (uMode < 0.5) {
    vec3 n = normalize(vNormal);
    vec3 toLight = uLightPos - vWorld;
    float dist = length(toLight);
    vec3 l = toLight / max(dist, 0.0001);
    float diff = max(dot(n, l), 0.0);
    float atten = uIntensity / (1.0 + 0.12 * dist * dist);
    vec3 v = normalize(uCameraPos - vWorld);
    vec3 h = normalize(l + v);
    float spec = pow(max(dot(n, h), 0.0), 48.0) * 0.35;
    float shadow = pointShadow(vWorld, n) * sdfSoftShadow(vWorld, n);
    rgb = base * (uAmbient + uLightColor * diff * atten * shadow)
        + uLightColor * spec * atten * shadow;
  } else if (uMode > 3.5 && uMode < 4.5) {
    vec3 n = normalize(vNormal);
    vec3 viewDir = normalize(vWorld - uCameraPos);
    vec3 refl = reflect(viewDir, n);
    vec3 spec = textureLod(uEnvTex, refl, clamp(uRoughness, 0.0, 1.0) * uMaxLevel).rgb;
    vec3 diff = textureLod(uEnvTex, n, uMaxLevel).rgb;
    vec3 probe = shIrradiance(vNormal);
    // Normal bias: sample from vWorld pushed along n (mirrors
    // pointShadow) so shadow edges attach to the caster footprint
    // instead of peter-panning off it.
    vec3 sPos = vWorld + n * uNormalBias;
    vec4 lPos = uShadowView * vec4(sPos, 1.0);
    int ci = 5;
    for (int i = 0; i < 6; i++) { if (-lPos.z < uSplits[i + 1]) { ci = i; break; } }
    float shadow = 1.0;
    vec4 sClip = vec4(0.0);
    if (ci == 0) sClip = uShadowVPs[0] * vec4(sPos, 1.0);
    if (ci == 1) sClip = uShadowVPs[1] * vec4(sPos, 1.0);
    if (ci == 2) sClip = uShadowVPs[2] * vec4(sPos, 1.0);
    if (ci == 3) sClip = uShadowVPs[3] * vec4(sPos, 1.0);
    if (ci == 4) sClip = uShadowVPs[4] * vec4(sPos, 1.0);
    if (ci == 5) sClip = uShadowVPs[5] * vec4(sPos, 1.0);
    if (all(lessThan(abs(sClip.xy), vec2(1.0)))) {
      vec2 suv = sClip.xy * 0.5 + 0.5;
      float d = sClip.z * 0.5 + 0.5;
      float texel = uTexel > 0.0 ? uTexel : 1.0 / 1024.0;
      if (ci == 0) shadow = pcf4(uShadowMaps[0], suv, d, texel, uCascadeBias[0]);
      if (ci == 1) shadow = pcf4(uShadowMaps[1], suv, d, texel, uCascadeBias[1]);
      if (ci == 2) shadow = pcf4(uShadowMaps[2], suv, d, texel, uCascadeBias[2]);
      if (ci == 3) shadow = pcf4(uShadowMaps[3], suv, d, texel, uCascadeBias[3]);
      if (ci == 4) shadow = pcf4(uShadowMaps[4], suv, d, texel, uCascadeBias[4]);
      if (ci == 5) shadow = pcf4(uShadowMaps[5], suv, d, texel, uCascadeBias[5]);
    }
    vec3 keyDir = normalize(uKeyPos - vWorld);
    float key = max(dot(n, keyDir), 0.0) * shadow;
    // Combined (#355): IBL + GI probe + shadowed key, then ACES +
    // sRGB encode — the same filmic tail as modes 5 and 7.
    // Coefficients retuned for the filmic tail (#357): the unshadowed
    // floor (0.15/diff/spec/probe) dominated the shadowed key, so
    // ACES+sRGB flattened ground/shadow to 230/219 (1.05x). Floor
    // x0.4 + key x1.5 restores lit/shadow to ~219/169 (1.29x) in
    // ACES math, matching the pre-#355 239/170 contrast.
    vec3 combined = base * (0.06 + diff * 0.12 + spec * 0.2 + probe * 0.18 / 3.14159265
        + uKeyColor * key * 1.5);
    vec3 x = max(combined, vec3(0.0)) * uExposure; // #436 exposure, pre-ACES
    vec3 aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3(1.0 / 2.4)) - 0.055,
      step(0.0031308, aces));
  } else if (uMode > 4.5 && uMode < 5.5) {
    // Textured material (#260): flags select which slots sample.
    vec3 n = normalize(vNormal);
    float metal = uMetalness;
    float rough = uRoughness;
    vec3 albedo = uUseFace > 0.5 ? vColor : base;
    float occ = 1.0;
    if (hasTex(1.0)) albedo = textureLod(uBaseColorTex, vUv, 0.0).rgb * uColor;
    if (hasTex(2.0)) {
      vec4 mr = textureLod(uMrTex, vUv, 0.0);
      metal = uMetalness * mr.b;
      rough = uRoughness * mr.g;
    }
    if (hasTex(4.0)) n = perturbNormal(vNormal, vTangent, vUv);
    if (hasTex(16.0)) occ = mix(1.0, textureLod(uOcclusionTex, vUv, 0.0).r, uOcclusionStrength);
    vec3 radiance = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      vec3 toLight = uLightPos8[i] - vWorld;
      float dist = length(toLight);
      if (dist < uLightRadius && dist > 0.0001) {
        vec3 l = toLight / dist;
        float atten = pow(1.0 - dist / uLightRadius, 2.0);
        float ndl = max(dot(n, l), 0.0);
        vec3 h = normalize(l + vec3(0.0, 0.0, -1.0));
        float spec = pow(max(dot(n, h), 0.0), mix(32.0, 4.0, rough)) * metal;
        radiance += albedo * occ * uLightColor8[i] * ndl * atten
          + uLightColor8[i] * spec * atten;
      }
    }
    // Normal bias: sample from vWorld pushed along n (mirrors
    // pointShadow) so shadow edges attach to the caster footprint
    // instead of peter-panning off it.
    vec3 sPos = vWorld + n * uNormalBias;
    vec4 lPos = uShadowView * vec4(sPos, 1.0);
    int ci = 5;
    for (int i = 0; i < 6; i++) { if (-lPos.z < uSplits[i + 1]) { ci = i; break; } }
    float shadow = 1.0;
    vec4 sClip = vec4(0.0);
    if (ci == 0) sClip = uShadowVPs[0] * vec4(sPos, 1.0);
    if (ci == 1) sClip = uShadowVPs[1] * vec4(sPos, 1.0);
    if (ci == 2) sClip = uShadowVPs[2] * vec4(sPos, 1.0);
    if (ci == 3) sClip = uShadowVPs[3] * vec4(sPos, 1.0);
    if (ci == 4) sClip = uShadowVPs[4] * vec4(sPos, 1.0);
    if (ci == 5) sClip = uShadowVPs[5] * vec4(sPos, 1.0);
    if (all(lessThan(abs(sClip.xy), vec2(1.0)))) {
      vec2 suv = sClip.xy * 0.5 + 0.5;
      float d = sClip.z * 0.5 + 0.5;
      float texel = uTexel > 0.0 ? uTexel : 1.0 / 1024.0;
      if (ci == 0) shadow = pcf4(uShadowMaps[0], suv, d, texel, uCascadeBias[0]);
      if (ci == 1) shadow = pcf4(uShadowMaps[1], suv, d, texel, uCascadeBias[1]);
      if (ci == 2) shadow = pcf4(uShadowMaps[2], suv, d, texel, uCascadeBias[2]);
      if (ci == 3) shadow = pcf4(uShadowMaps[3], suv, d, texel, uCascadeBias[3]);
      if (ci == 4) shadow = pcf4(uShadowMaps[4], suv, d, texel, uCascadeBias[4]);
      if (ci == 5) shadow = pcf4(uShadowMaps[5], suv, d, texel, uCascadeBias[5]);
    }
    vec3 keyDir = normalize(uKeyPos - vWorld);
    float keyNdl = max(dot(n, keyDir), 0.0);
    vec3 kh = normalize(keyDir + vec3(0.0, 0.0, -1.0));
    float keySpec = pow(max(dot(n, kh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * uKeyColor * keyNdl * shadow + uKeyColor * keySpec * shadow;
    vec3 fillDir = normalize(uFillPos - vWorld);
    float fillNdl = max(dot(n, fillDir), 0.0);
    vec3 fh = normalize(fillDir + vec3(0.0, 0.0, -1.0));
    float fillSpec = pow(max(dot(n, fh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * uFillColor * fillNdl + uFillColor * fillSpec;
    vec3 f0 = mix(vec3(0.04), albedo, metal);
    radiance += albedo * occ * uEnvRadiance * (1.0 - metal)
      + f0 * uEnvRadiance * (1.0 - rough) * (0.4 + 0.6 * max(n.y, 0.0));
    vec3 x = max(radiance, vec3(0.0)) * uExposure; // #436 exposure, pre-ACES
    vec3 aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3(1.0 / 2.4)) - 0.055,
      step(vec3(0.0031308), aces));
  } else if (uMode > 2.5 && uMode < 3.5) {
    vec3 n = normalize(vNormal);
    vec3 viewDir = normalize(vWorld - uCameraPos);
    vec3 refl = reflect(viewDir, n);
    vec3 spec = textureLod(uEnvTex, refl, clamp(uRoughness, 0.0, 1.0) * uMaxLevel).rgb;
    vec3 diff = textureLod(uEnvTex, n, uMaxLevel).rgb;
    rgb = base * (0.15 + diff * 0.4 + spec * 1.2);
  } else if (uMode > 6.5 && uMode < 7.5) {
    // Merged (#262, #355): textured albedo x (CSM-shadowed key +
    // point direct + GI probe indirect + env/fill term) + ACES. GI
    // is NOT shadow-mapped again (probes already integrate
    // occlusion/bounce).
    vec3 n = normalize(vNormal);
    float metal = uMetalness;
    float rough = uRoughness;
    vec3 albedo = uUseFace > 0.5 ? vColor : base;
    float occ = 1.0;
    if (hasTex(1.0)) albedo = textureLod(uBaseColorTex, vUv, 0.0).rgb * uColor;
    if (hasTex(2.0)) {
      vec4 mr = textureLod(uMrTex, vUv, 0.0);
      metal = uMetalness * mr.b;
      rough = uRoughness * mr.g;
    }
    if (hasTex(4.0)) n = perturbNormal(vNormal, vTangent, vUv);
    if (hasTex(16.0)) occ = mix(1.0, textureLod(uOcclusionTex, vUv, 0.0).r, uOcclusionStrength);
    // Normal bias: sample from vWorld pushed along n (mirrors
    // pointShadow) so shadow edges attach to the caster footprint
    // instead of peter-panning off it.
    vec3 sPos = vWorld + n * uNormalBias;
    vec4 lPos = uShadowView * vec4(sPos, 1.0);
    int ci = 5;
    for (int i = 0; i < 6; i++) { if (-lPos.z < uSplits[i + 1]) { ci = i; break; } }
    float shadow = 1.0;
    vec4 sClip = vec4(0.0);
    if (ci == 0) sClip = uShadowVPs[0] * vec4(sPos, 1.0);
    if (ci == 1) sClip = uShadowVPs[1] * vec4(sPos, 1.0);
    if (ci == 2) sClip = uShadowVPs[2] * vec4(sPos, 1.0);
    if (ci == 3) sClip = uShadowVPs[3] * vec4(sPos, 1.0);
    if (ci == 4) sClip = uShadowVPs[4] * vec4(sPos, 1.0);
    if (ci == 5) sClip = uShadowVPs[5] * vec4(sPos, 1.0);
    if (all(lessThan(abs(sClip.xy), vec2(1.0)))) {
      vec2 suv = sClip.xy * 0.5 + 0.5;
      float d = sClip.z * 0.5 + 0.5;
      float texel = uTexel > 0.0 ? uTexel : 1.0 / 1024.0;
      if (ci == 0) shadow = pcf4(uShadowMaps[0], suv, d, texel, uCascadeBias[0]);
      if (ci == 1) shadow = pcf4(uShadowMaps[1], suv, d, texel, uCascadeBias[1]);
      if (ci == 2) shadow = pcf4(uShadowMaps[2], suv, d, texel, uCascadeBias[2]);
      if (ci == 3) shadow = pcf4(uShadowMaps[3], suv, d, texel, uCascadeBias[3]);
      if (ci == 4) shadow = pcf4(uShadowMaps[4], suv, d, texel, uCascadeBias[4]);
      if (ci == 5) shadow = pcf4(uShadowMaps[5], suv, d, texel, uCascadeBias[5]);
    }
    vec3 radiance = vec3(0.0);
    vec3 keyDir = normalize(uKeyPos - vWorld);
    float keyNdl = max(dot(n, keyDir), 0.0);
    vec3 kh = normalize(keyDir + vec3(0.0, 0.0, -1.0));
    float keySpec = pow(max(dot(n, kh), 0.0), mix(32.0, 4.0, rough)) * metal;
    radiance += albedo * occ * uKeyColor * keyNdl * shadow + uKeyColor * keySpec * shadow;
    vec3 toLight = uLightPos - vWorld;
    float dist = length(toLight);
    vec3 l = toLight / max(dist, 0.0001);
    float diff = max(dot(n, l), 0.0);
    float atten = uIntensity / (1.0 + 0.12 * dist * dist);
    vec3 v = normalize(uCameraPos - vWorld);
    vec3 h = normalize(l + v);
    float spec = pow(max(dot(n, h), 0.0), 48.0) * 0.35 * metal;
    radiance += albedo * occ * uLightColor * diff * atten + uLightColor * spec * atten;
    radiance += albedo * occ * uGiIntensity * giIrradiance(vWorld, n) / 3.14159265;
    // Env/fill term (#355): same PBR env form as mode 5 — diffuse
    // fill scaled by (1 - metal), plus Fresnel-weighted specular.
    // uEnvRadiance is set from the PBR pack whenever scene.pbr is
    // present (submission-webgl2), zero otherwise.
    vec3 f0 = mix(vec3(0.04), albedo, metal);
    radiance += albedo * occ * uEnvRadiance * (1.0 - metal)
      + f0 * uEnvRadiance * (1.0 - rough) * (0.4 + 0.6 * max(n.y, 0.0));
    vec3 x = max(radiance, vec3(0.0)) * uExposure; // #436 exposure, pre-ACES
    vec3 aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3(1.0 / 2.4)) - 0.055,
      step(vec3(0.0031308), aces));
  } else if (uMode > 5.5 && uMode < 6.5) {
    vec3 n = normalize(vNormal);
    vec3 toLight = uLightPos - vWorld;
    float dist = length(toLight);
    vec3 l = toLight / max(dist, 0.0001);
    float diff = max(dot(n, l), 0.0);
    float atten = uIntensity / (1.0 + 0.12 * dist * dist);
    vec3 v = normalize(uCameraPos - vWorld);
    vec3 h = normalize(l + v);
    float spec = pow(max(dot(n, h), 0.0), 48.0) * 0.12;
    float shadow = pointShadow(vWorld, n) * sdfSoftShadow(vWorld, n);
    rgb = base * (uAmbient + uLightColor * diff * atten * shadow
        + uGiIntensity * giIrradiance(vWorld, n) / 3.14159265)
        + uLightColor * spec * atten * shadow;
  } else if (uMode > 1.5 && uMode < 2.5) {
    rgb = base * (0.15 + shIrradiance(vNormal) / 3.14159265);
  }
  // Scene-level tonemap (#356): ACES + sRGB tail for modes without
  // their own baked tonemap (4 combined / 5 pbr / 7 merged already
  // apply it inline, so the flag is ignored there — otherwise
  // exposure (#436) would apply twice). Emissive stays additive
  // after the tail, matching the 4/5/7 path.
  bool sceneTonemap = uTonemap > 0.5
    && !((uMode > 3.5 && uMode < 5.5) || (uMode > 6.5 && uMode < 7.5));
  if (sceneTonemap) {
    vec3 x = max(rgb, vec3(0.0)) * uExposure; // #436 exposure, pre-ACES
    vec3 aces = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    rgb = mix(12.92 * aces, 1.055 * pow(aces, vec3(1.0 / 2.4)) - 0.055,
      step(vec3(0.0031308), aces));
  }
  // IGN dither, matching the WebGPU lane (see WGSL fs).
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy,
    vec2(0.06711056, 0.00583715))));
  vec3 emissive = hasTex(8.0) ? uEmissive * textureLod(uEmissiveTex, vUv, 0.0).rgb : uEmissive;
  fragColor = vec4(rgb + emissive + (ign - 0.5) / 255.0, outAlpha);
}`;

/** WebGL2 fullscreen triangle vertex (no attributes). */
export const GTAO_VERT = `#version 300 es
void main() {
  vec2 p = (gl_VertexID == 0) ? vec2(-1.0, -1.0)
          : (gl_VertexID == 1) ? vec2(3.0, -1.0) : vec2(-1.0, 3.0);
  gl_Position = vec4(p, 0.0, 1.0); }`;

/** WebGL2 GTAO pass (GLSL, #314): horizon integration mirroring
 *  AO_WGSL / gtao.ts — 12 jittered steps, sin of elevation
 *  (height over occluder length, step-distance falloff), scale x1.
 *  `uMode` 0 = modulate colour, 1 = write AO
 *  factor alone (half-res buffer for the upsample pass). */
export const GTAO_FRAG = `#version 300 es
precision highp float;
uniform mat4 uInvVP; uniform mat4 uProj;
uniform vec2 uResolution; uniform float uRadius; uniform float uBias;
uniform float uIntensity; uniform float uMultiBounce; uniform float uMode;
uniform sampler2D uDepthTex; uniform sampler2D uColorTex;
out vec4 fragColor;
vec3 reconstruct(vec2 uv) {
  float depth = texture(uDepthTex, uv).r;
  vec3 ndc = vec3(uv.x * 2.0 - 1.0, uv.y * 2.0 - 1.0, depth * 2.0 - 1.0);
  vec4 vp = uInvVP * vec4(ndc, 1.0);
  return vp.xyz / vp.w; }
void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 viewPos = reconstruct(uv);
  vec2 texel = 1.0 / uResolution;
  vec3 px = reconstruct(uv + vec2(texel.x, 0.0)) - viewPos;
  vec3 py = reconstruct(uv + vec2(0.0, texel.y)) - viewPos;
  vec3 normal = normalize(cross(py, px));
  if (dot(normal, viewPos) > 0.0) normal = -normal;
  vec3 arb = abs(normal.x) > 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 tangent = normalize(arb - normal * dot(arb, normal));
  vec3 bitangent = normalize(cross(normal, tangent));
  float depth = texture(uDepthTex, uv).r;
  vec3 color = texture(uColorTex, uv).rgb;
  float ambient = 0.0;
  for (int d = 0; d < 16; d++) {
    float theta = 2.39996322972865 * float(d);
    vec3 dir = tangent * cos(theta) + bitangent * sin(theta);
    // Per-direction jitter (golden-ratio fractional part) so the
    // step lattice never draws a stationary ring edge.
    float jitter = fract(float(d) * 0.618033988749895);
    float maxRatio = 0.0;
    for (int step = 0; step < 12; step++) {
      float dist = uRadius * (float(step) + 0.5 + (jitter - 0.5) * 0.5) / 12.0;
      vec3 samplePos = viewPos + dir * dist;
      vec4 clip = uProj * vec4(samplePos, 1.0);
      if (clip.w <= 0.0001) continue;
      vec2 suv = clip.xy / clip.w * 0.5 + 0.5; // WebGL UV origin is bottom-left: no flip
      if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
      float expected = clip.z / clip.w * 0.5 + 0.5;
      float sampled = texture(uDepthTex, suv).r;
      if (sampled < expected) {
        vec3 occluder = reconstruct(suv) - viewPos;
        float tangentDist = dot(occluder, dir);
        float height = dot(occluder, normal);
        if (tangentDist > 0.000001 && height > uBias) {
          float falloff = 1.0 - 0.5 * min(1.0, dist / uRadius);
          maxRatio = max(maxRatio, height / length(occluder) * falloff); } } }
    // Linear-in-sin visibility, world-space height bias (gtao.ts).
    ambient += clamp(1.0 - 0.85 * maxRatio, 0.0, 1.0); }
  ambient /= 16.0;
  float albedo = clamp(0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b, 0.0, 1.0);
  if (uMultiBounce > 0.5) {
    for (int i = 0; i < 2; i++) ambient += (1.0 - ambient) * albedo * ambient; }
  ambient = clamp(ambient, 0.0, 1.0);
  float factor = 1.0 - (1.0 - ambient * ambient) * uIntensity;
  if (uMode > 0.5) { fragColor = vec4(factor, 0.0, 0.0, 1.0); return; }
  // IGN dither, matching AO_WGSL (same constants / +/-0.5/255).
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy,
    vec2(0.06711056, 0.00583715))));
  fragColor = vec4(color * factor + (ign - 0.5) / 255.0, 1.0); }`;

/** WebGL2 half-res bilateral upsample (GLSL, #314): mirror of
 *  UPSAMPLE_WGSL.
 */
export const UPSAMPLE_FRAG = `#version 300 es
precision highp float;
uniform vec2 uResolution; uniform vec2 uHalfTexel;
uniform float uSigmaDepth; uniform float uSigmaLum;
uniform sampler2D uAoHalfTex; uniform sampler2D uDepthTex; uniform sampler2D uColorTex;
out vec4 fragColor;
float lum(vec3 rgb) { return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b; }
void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  float centerDepth = texture(uDepthTex, uv).r;
  vec3 centerColor = texture(uColorTex, uv).rgb;
  float sum = 0.0; float wsum = 0.0;
  for (int oy = -1; oy <= 1; oy += 2) {
    for (int ox = -1; ox <= 1; ox += 2) {
      vec2 nuv = uv + vec2(float(ox), float(oy)) * uHalfTexel;
      float w = exp(-0.5 * (pow((centerDepth - texture(uDepthTex, nuv).r) / uSigmaDepth, 2.0)
        + pow((lum(centerColor) - lum(texture(uColorTex, nuv).rgb)) / uSigmaLum, 2.0)));
      sum += w * texture(uAoHalfTex, nuv).r; wsum += w; } }
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy,
    vec2(0.06711056, 0.00583715))));
  fragColor = vec4(centerColor * (sum / max(wsum, 1e-6)) + (ign - 0.5) / 255.0, 1.0); }`;
