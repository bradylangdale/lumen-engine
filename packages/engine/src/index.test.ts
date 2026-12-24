import { describe, expect, it } from "vitest";
import { ENGINE_VERSION } from "./index";

describe("engine stub", () => {
  it("exposes a version", () => {
    expect(ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
