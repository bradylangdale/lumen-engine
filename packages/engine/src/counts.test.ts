import { describe, expect, it } from "vitest";
import { countMainPass } from "./counts";

describe("countMainPass (#87)", () => {
  it("counts main-pass draws only: box 12 + quad 2 = 2 calls, 14 triangles", () => {
    expect(countMainPass([{ count: 36 }, { count: 6 }])).toEqual({
      drawCalls: 2,
      triangles: 14,
    });
  });

  it("adding a main-pass mesh changes the count (ground 2 -> 3 calls, 16)", () => {
    expect(countMainPass([{ count: 36 }, { count: 6 }, { count: 6 }])).toEqual({
      drawCalls: 3,
      triangles: 16,
    });
  });

  it("excludes the shadow pass: shadow re-draws of box+quad add nothing", () => {
    expect(
      countMainPass(
        [{ count: 36 }, { count: 6 }],
        [{ count: 36 }, { count: 6 }],
      ),
    ).toEqual({ drawCalls: 2, triangles: 14 });
  });

  it("fails on a non-triple index count", () => {
    expect(() => countMainPass([{ count: 37 }])).toThrow(/multiple of 3/);
    expect(() => countMainPass([{ count: 36 }], [{ count: 5 }])).toThrow(
      /multiple of 3/,
    );
  });
});
