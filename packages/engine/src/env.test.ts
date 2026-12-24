import { describe, expect, it } from "vitest";
import {
  directionToFace,
  EnvCache,
  type EquirectSource,
  environmentRadiance,
  faceToDirection,
  lodToRoughness,
  prefilterEquirectangular,
  roughnessToLod,
  samplePrefiltered,
} from "./env";

/** Uniform 0.2 grey with a bright (8.0) Gaussian spot at +Z (u=0.75, v=0.5). */
function spotSource(width = 64, height = 32): EquirectSource {
  const data = new Float32Array(width * height * 3).fill(0.2);
  const cx = width * 0.75;
  const cy = height * 0.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d2 = (x - cx) ** 2 + (y - cy) ** 2;
      const add = 8 * Math.exp(-d2 / 4);
      const idx = (y * width + x) * 3;
      data[idx] = 0.2 + add;
      data[idx + 1] = 0.2 + add;
      data[idx + 2] = 0.2 + add;
    }
  }
  return { data, width, height };
}

describe("lodToRoughness / roughnessToLod", () => {
  it("maps level 0 to mirror and the coarsest level to roughness 1", () => {
    expect(lodToRoughness(0, 4)).toBe(0);
    expect(lodToRoughness(4, 4)).toBe(1);
    expect(lodToRoughness(2, 4)).toBeCloseTo(0.5, 10);
    expect(lodToRoughness(0, 0)).toBe(0);
  });
  it("round-trips through roughnessToLod", () => {
    for (let level = 0; level <= 4; level++) {
      expect(roughnessToLod(lodToRoughness(level, 4), 4)).toBe(level);
    }
    expect(roughnessToLod(0, 4)).toBe(0);
    expect(roughnessToLod(1, 4)).toBe(4);
    expect(roughnessToLod(1, 0)).toBe(0);
    expect(roughnessToLod(-1, 4)).toBe(0);
    expect(roughnessToLod(2, 4)).toBe(4);
  });
});

describe("face <-> direction", () => {
  it("round-trips through directionToFace / faceToDirection", () => {
    const dirs: [number, number, number][] = [
      [1, 0, 0],
      [-1, 0.2, 0.1],
      [0, 1, 0],
      [0.3, -1, -0.2],
      [0.1, 0.2, 1],
      [-0.4, -0.3, -1],
      [1, 1, 1],
      [-1, -1, 1],
    ];
    for (const dir of dirs) {
      const [face, fx, fy] = directionToFace(dir);
      const back = faceToDirection(face, fx, fy);
      const len = Math.hypot(dir[0], dir[1], dir[2]);
      expect(back[0]).toBeCloseTo(dir[0] / len, 5);
      expect(back[1]).toBeCloseTo(dir[1] / len, 5);
      expect(back[2]).toBeCloseTo(dir[2] / len, 5);
    }
  });
});

describe("prefilterEquirectangular", () => {
  it("rejects non-2:1 and mismatched data", () => {
    expect(() =>
      prefilterEquirectangular({
        data: new Float32Array(36),
        width: 4,
        height: 3,
      }),
    ).toThrow(/2:1/);
    expect(() =>
      prefilterEquirectangular({
        data: new Float32Array(6),
        width: 4,
        height: 2,
      }),
    ).toThrow(/data length/);
    expect(() =>
      prefilterEquirectangular(
        { data: new Float32Array(24).fill(-1), width: 4, height: 2 },
        { baseResolution: 2 },
      ),
    ).toThrow(/>= 0/);
  });

  it("prefilters a tiny 4x2 uniform source without NaNs", () => {
    // Regression: sampleEquirect read x0=-1 when u < 0.5/width, so a
    // 4-wide source produced NaNs; the 64-wide spot source rarely hit it.
    const env = prefilterEquirectangular(
      { data: new Float32Array(4 * 2 * 3).fill(1), width: 4, height: 2 },
      { baseResolution: 4, samples: 4 },
    );
    for (const mip of env.mips) {
      for (const face of mip.faces) {
        for (const v of face) expect(Number.isFinite(v)).toBe(true);
      }
    }
    const sample = samplePrefiltered(env, [0, 1, 0], 0.5);
    expect(sample.every(Number.isFinite)).toBe(true);
    expect(sample[0]).toBeCloseTo(1, 1);
  });

  it("produces a mip chain with halving sizes and roughness 0 -> 1", () => {
    const env = prefilterEquirectangular(spotSource(), {
      baseResolution: 8,
      samples: 16,
    });
    expect(env.maxLevel).toBe(3);
    expect(env.mips.map((m) => m.size)).toEqual([8, 4, 2, 1]);
    expect(env.mips.map((m) => m.roughness)).toEqual([0, 1 / 3, 2 / 3, 1]);
    for (const mip of env.mips) {
      expect(mip.faces).toHaveLength(6);
      for (const face of mip.faces) {
        expect(face.length).toBe(mip.size * mip.size * 3);
      }
    }
  });

  it("falls back to a single mip without a float target", () => {
    const env = prefilterEquirectangular(spotSource(), {
      baseResolution: 8,
      samples: 16,
      floatTarget: false,
    });
    expect(env.floatTarget).toBe(false);
    expect(env.maxLevel).toBe(0);
    expect(env.mips).toHaveLength(1);
    expect(env.mips[0]?.size).toBe(8);
    expect(env.mips[0]?.roughness).toBe(0);
  });

  it("is deterministic", () => {
    const a = prefilterEquirectangular(spotSource(), {
      baseResolution: 4,
      samples: 8,
    });
    const b = prefilterEquirectangular(spotSource(), {
      baseResolution: 4,
      samples: 8,
    });
    expect(a.mips[0]?.faces[0]).toEqual(b.mips[0]?.faces[0]);
  });

  it("mirror mip captures the bright spot; rough mip smooths it away", () => {
    const env = prefilterEquirectangular(spotSource(), {
      baseResolution: 8,
      samples: 64,
    });
    const mirror = samplePrefiltered(env, [0, 0, 1], 0)[0]!;
    const rough = samplePrefiltered(env, [0, 0, 1], 1)[0]!;
    expect(mirror).toBeGreaterThan(1);
    expect(rough).toBeLessThan(mirror);
    expect(rough).toBeGreaterThan(0.15);
  });

  it("throws when sampling a disposed env", () => {
    const env = prefilterEquirectangular(spotSource(), {
      baseResolution: 4,
      samples: 8,
    });
    env.dispose();
    expect(env.disposed).toBe(true);
    expect(() => samplePrefiltered(env, [1, 0, 0], 0)).toThrow(/disposed/);
  });
});

describe("EnvCache", () => {
  it("caches per key and disposes per scene", () => {
    const cache = new EnvCache();
    const opts = { baseResolution: 4, samples: 8 } as const;
    const first = cache.get("hdri-a", spotSource(), opts, "scene-a");
    const second = cache.get("hdri-a", spotSource(), opts, "scene-a");
    expect(second).toBe(first);
    expect(cache.has("hdri-a")).toBe(true);

    const other = cache.get("hdri-b", spotSource(), opts, "scene-b");
    expect(other).not.toBe(first);
    expect(cache.size).toBe(2);

    expect(cache.disposeForScene("scene-a")).toBe(1);
    expect(cache.has("hdri-a")).toBe(false);
    expect(cache.has("hdri-b")).toBe(true);
    expect(first.disposed).toBe(true);
    expect(other.disposed).toBe(false);

    cache.disposeAll();
    expect(cache.size).toBe(0);
    expect(other.disposed).toBe(true);
  });
});

describe("environmentRadiance (metal vs dielectric)", () => {
  it("metal reflects the bright spot; dielectric stays diffuse-grey", () => {
    const env = prefilterEquirectangular(spotSource(), {
      baseResolution: 8,
      samples: 64,
    });
    // Up-facing surface, viewer from -Z: reflection goes to +Z (the spot).
    const metal = environmentRadiance(
      [0, 1, 0],
      [0, 0, -1],
      { albedo: [1, 1, 1], metalness: 1, roughness: 0.1 },
      env,
    );
    const dielectric = environmentRadiance(
      [0, 1, 0],
      [0, 0, -1],
      { albedo: [0.8, 0.2, 0.2], metalness: 0, roughness: 0.5 },
      env,
    );
    expect(metal[0]).toBeGreaterThan(dielectric[0] * 2);
    expect(dielectric[0]).toBeGreaterThan(0);
    expect(dielectric[1]).toBeLessThan(dielectric[0]);
  });
});
