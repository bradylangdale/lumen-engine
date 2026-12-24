import { describe, expect, it } from "vitest";
import {
  acesFilm,
  applyTonemap,
  directLight,
  ggxDistribution,
  ggxGeometric,
  linearToSrgb,
  PBR_PRESETS,
  resolveColorTarget,
  schlickFresnel,
  srgbToLinear,
  srgbToLinearChannel,
  validatePBRParams,
} from "./pbr";
import { glslPbrFor, wgslPbrFor } from "./shaders";

const EPS = 1e-4;

function near(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) < EPS;
}

describe("sRGB <-> linear", () => {
  it("maps endpoints exactly", () => {
    expect(srgbToLinearChannel(0)).toBe(0);
    expect(srgbToLinearChannel(1)).toBeCloseTo(1, 10);
    expect(linearToSrgb([0, 0, 0])).toEqual([0, 0, 0]);
  });
  it("decodes 0.5 sRGB to ~0.214 linear", () => {
    expect(near(srgbToLinearChannel(0.5), 0.21404)).toBe(true);
  });
  it("round-trips through both directions", () => {
    for (const v of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const back = linearToSrgb([srgbToLinearChannel(v), 0, 0])[0];
      expect(near(back ?? -1, v)).toBe(true);
    }
  });
  it("decodes a colour tuple channel-wise", () => {
    const out = srgbToLinear([1, 0.5, 0]);
    expect(out[0]).toBeCloseTo(1, 10);
    expect(near(out[1], 0.21404)).toBe(true);
    expect(out[2]).toBe(0);
  });
});

describe("ACES / tonemap family", () => {
  it("ACES maps 0 to 0 and ~0.80 at 1.0", () => {
    expect(acesFilm([0, 0, 0])).toEqual([0, 0, 0]);
    expect(near(acesFilm([1, 1, 1])[0], 0.8038)).toBe(true);
  });
  it("ACES is monotonic and compresses highlights", () => {
    let prev = -Infinity;
    for (const x of [0, 0.25, 0.5, 1, 2, 4, 8]) {
      const y = acesFilm([x, 0, 0])[0]!;
      expect(y).toBeGreaterThan(prev);
      expect(y).toBeLessThanOrEqual(Math.max(x, 1));
      prev = y;
    }
  });
  it("defaults to ACES and dispatches debug modes", () => {
    expect(applyTonemap([1, 1, 1])).toEqual(acesFilm([1, 1, 1]));
    expect(applyTonemap([1, 1, 1], "neutral")).not.toEqual(acesFilm([1, 1, 1]));
    expect(applyTonemap([1, 1, 1], "agx")).not.toEqual(acesFilm([1, 1, 1]));
  });
  it("debug tonemaps are monotonic with 0 -> 0", () => {
    for (const mode of ["neutral", "agx"] as const) {
      expect(applyTonemap([0, 0, 0], mode)).toEqual([0, 0, 0]);
      expect(applyTonemap([1, 1, 1], mode)[0]).toBeGreaterThan(
        applyTonemap([0.5, 0.5, 0.5], mode)[0],
      );
    }
  });
  it("throws on an unknown tonemap mode", () => {
    expect(() => applyTonemap([1, 1, 1], "reinhard" as never)).toThrow(
      /unknown tonemap/,
    );
  });
});

describe("GGX", () => {
  it("D at NdotH=1 is 1/(π·α²)", () => {
    expect(near(ggxDistribution(1, 0.01), 1 / (Math.PI * 0.01 * 0.01))).toBe(
      true,
    );
    expect(near(ggxDistribution(1, 0.25), 1 / (Math.PI * 0.25 * 0.25))).toBe(
      true,
    );
  });
  it("D falls off with grazing NdotH", () => {
    expect(ggxDistribution(0.5, 0.1)).toBeLessThan(ggxDistribution(1, 0.1));
  });
  it("Smith G is 1/4 when both cosines are 1 (each G1 is 1/2)", () => {
    expect(near(ggxGeometric(1, 1, 0.1), 0.25)).toBe(true);
  });
  it("Schlick F hits F0 head-on and 1 at grazing", () => {
    expect(near(schlickFresnel(0.04, 1), 0.04)).toBe(true);
    expect(near(schlickFresnel(0.04, 0), 1)).toBe(true);
  });
});

describe("directLight", () => {
  const front: [number, number, number] = [0, 1, 0];
  const light = {
    direction: [0, 1, 0] as [number, number, number],
    color: [1, 1, 1] as [number, number, number],
  };
  const plastic = {
    albedo: [0.5, 0.5, 0.5] as [number, number, number],
    metalness: 0,
    roughness: 0.5,
  };

  it("returns zero for a light behind the surface", () => {
    expect(
      directLight(
        front,
        [0, 1, 0],
        { ...light, direction: [0, -1, 0] },
        plastic,
      ),
    ).toEqual([0, 0, 0]);
  });
  it("lights a diffuse surface head-on", () => {
    const out = directLight(front, [0, 1, 0], light, plastic);
    expect(out[0]).toBeGreaterThan(0);
  });
  it("roughness changes specular strength", () => {
    const rough = directLight(front, [0, 1, 0], light, {
      ...plastic,
      roughness: 0.9,
    });
    const smooth = directLight(front, [0, 1, 0], light, {
      ...plastic,
      roughness: 0.1,
    });
    expect(rough[0]).not.toBeCloseTo(smooth[0], 6);
  });
  it("metals reflect the base colour as F0", () => {
    const metal = directLight(front, [0, 1, 0], light, {
      albedo: [1, 0, 0],
      metalness: 1,
      roughness: 0.1,
    });
    expect(metal[0]).toBeGreaterThan(0);
    // Pure red metal: green/blue F0 = 0, so no diffuse or specular spill.
    expect(metal[1]).toBe(0);
  });
  it("rejects out-of-range factors", () => {
    expect(() =>
      directLight(front, [0, 1, 0], light, { ...plastic, roughness: 1.2 }),
    ).toThrow(/roughness/);
    expect(() =>
      directLight(front, [0, 1, 0], light, { ...plastic, metalness: -0.1 }),
    ).toThrow(/metalness/);
  });
});

describe("cheat-sheet presets", () => {
  it("cleanMetal: metalness 1.0, roughness 0.05-0.2", () => {
    expect(PBR_PRESETS.cleanMetal.metalness).toBe(1);
    expect(PBR_PRESETS.cleanMetal.roughness).toBeGreaterThanOrEqual(0.05);
    expect(PBR_PRESETS.cleanMetal.roughness).toBeLessThanOrEqual(0.2);
  });
  it("plastic: metalness 0.0, roughness 0.3-0.7", () => {
    expect(PBR_PRESETS.plastic.metalness).toBe(0);
    expect(PBR_PRESETS.plastic.roughness).toBeGreaterThanOrEqual(0.3);
    expect(PBR_PRESETS.plastic.roughness).toBeLessThanOrEqual(0.7);
  });
  it("rust: metalness 0.3-0.6, roughness 0.8-1.0", () => {
    expect(PBR_PRESETS.rust.metalness).toBeGreaterThanOrEqual(0.3);
    expect(PBR_PRESETS.rust.metalness).toBeLessThanOrEqual(0.6);
    expect(PBR_PRESETS.rust.roughness).toBeGreaterThanOrEqual(0.8);
    expect(PBR_PRESETS.rust.roughness).toBeLessThanOrEqual(1);
  });
  it("every preset validates", () => {
    for (const preset of Object.values(PBR_PRESETS)) {
      expect(() =>
        validatePBRParams({ albedo: [0.5, 0.5, 0.5], ...preset }),
      ).not.toThrow();
    }
  });
});

describe("resolveColorTarget", () => {
  it("WebGPU + HDR -> rgba16float, tonemap at display", () => {
    expect(resolveColorTarget({ backend: "webgpu", hdr: true })).toEqual({
      format: "rgba16float",
      hdr: true,
      tonemapInShader: false,
      requiresColorBufferFloat: false,
    });
  });
  it("WebGPU without HDR -> rgba8unorm, tonemap baked", () => {
    expect(resolveColorTarget({ backend: "webgpu", hdr: false })).toEqual({
      format: "rgba8unorm",
      hdr: false,
      tonemapInShader: true,
      requiresColorBufferFloat: false,
    });
  });
  it("WebGL2 + HDR -> float target needing EXT_color_buffer_float", () => {
    const d = resolveColorTarget({ backend: "webgl2", hdr: true });
    expect(d.format).toBe("rgba16float");
    expect(d.requiresColorBufferFloat).toBe(true);
  });
  it("WebGL2 without HDR -> rgba8unorm fallback", () => {
    expect(resolveColorTarget({ backend: "webgl2", hdr: false }).format).toBe(
      "rgba8unorm",
    );
  });
});

describe("shader pair", () => {
  it("WGSL is a fragment shader with GGX, maps, and tonemaps", () => {
    const s = wgslPbrFor({ ldr: false });
    expect(s).toContain("@fragment");
    expect(s).toContain("ggxDistribution");
    expect(s).toContain("baseColorTex");
    expect(s).toContain("normalTex");
    expect(s).toContain("roughnessTex");
    expect(s).toContain("metalnessTex");
    expect(s).toContain("aoTex");
    expect(s).toContain("acesFilm");
    expect(s).toContain("neutralTonemap");
    expect(s).toContain("agxTonemap");
  });
  it("GLSL is ES 3.0 with the same pipeline", () => {
    const s = glslPbrFor({ ldr: false });
    expect(s).toContain("#version 300 es");
    expect(s).toContain("ggxDistribution");
    expect(s).toContain("uBaseColorTex");
    expect(s).toContain("acesFilm");
  });
  it("LDR defines bake tonemap + sRGB encode, HDR defines do not", () => {
    expect(wgslPbrFor({ ldr: true })).toContain(
      "const LUMEN_LDR: bool = true;",
    );
    expect(wgslPbrFor({ ldr: false })).toContain(
      "const LUMEN_LDR: bool = false;",
    );
    expect(glslPbrFor({ ldr: true })).toContain("#define LUMEN_LDR");
    expect(glslPbrFor({ ldr: false })).not.toContain("#define LUMEN_LDR");
    expect(glslPbrFor({ ldr: true })).toContain(
      "linearToSrgb(applyTonemap(radiance))",
    );
  });
  it("debug tonemap selection is a compile-time define in both languages", () => {
    expect(wgslPbrFor({ ldr: false, tonemap: "neutral" })).toContain(
      "const LUMEN_TONEMAP: i32 = 1;",
    );
    expect(wgslPbrFor({ ldr: false, tonemap: "agx" })).toContain(
      "const LUMEN_TONEMAP: i32 = 2;",
    );
    expect(wgslPbrFor({ ldr: false })).toContain(
      "const LUMEN_TONEMAP: i32 = 0;",
    );
    expect(glslPbrFor({ ldr: false, tonemap: "neutral" })).toContain(
      "#define LUMEN_TONEMAP_NEUTRAL",
    );
    expect(glslPbrFor({ ldr: false, tonemap: "agx" })).toContain(
      "#define LUMEN_TONEMAP_AGX",
    );
    expect(glslPbrFor({ ldr: false })).not.toContain(
      "#define LUMEN_TONEMAP_NEUTRAL",
    );
  });
});
