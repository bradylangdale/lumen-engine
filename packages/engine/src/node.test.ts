import { describe, expect, it } from "vitest";
import { Node } from "./node";

describe("Node hierarchy", () => {
  it("composes parent translation with child translation", () => {
    const parent = new Node("parent").setPosition([10, 0, 0]);
    const child = new Node("child").setPosition([1, 2, 3]);
    parent.add(child);
    const origin = child.localToWorld([0, 0, 0]);
    expect(origin).toEqual([11, 2, 3]);
  });

  it("composes parent rotation with child offset", () => {
    // Parent rotated +90 deg about Z; child at local +X appears at +Y.
    const parent = new Node("parent").setRotation([0, 0, Math.PI / 2]);
    const child = new Node("child").setPosition([1, 0, 0]);
    parent.add(child);
    const world = child.localToWorld([0, 0, 0]);
    expect(Math.abs(world[0])).toBeLessThan(1e-5);
    expect(Math.abs(world[1] - 1)).toBeLessThan(1e-5);
    expect(Math.abs(world[2])).toBeLessThan(1e-5);
  });

  it("nested scale multiplies down the chain", () => {
    const parent = new Node("parent").setScale([2, 2, 2]);
    const child = new Node("child").setScale([3, 3, 3]);
    parent.add(child);
    const world = child.localToWorld([1, 1, 1]);
    expect(world).toEqual([6, 6, 6]);
  });

  it("adding detaches from the previous parent", () => {
    const a = new Node("a");
    const b = new Node("b");
    const child = new Node("child");
    a.add(child);
    b.add(child);
    expect(a.children).toEqual([]);
    expect(child.parent).toBe(b);
    expect(b.children).toEqual([child]);
  });

  it("rejects cycles", () => {
    const parent = new Node("parent");
    const child = new Node("child");
    parent.add(child);
    expect(() => child.add(parent)).toThrow(Error);
    expect(() => parent.add(parent)).toThrow(Error);
  });

  it("traverse visits parent first, depth-first, and can stop early", () => {
    const root = new Node("root");
    const left = new Node("left");
    const right = new Node("right");
    const leaf = new Node("leaf");
    root.add(left);
    root.add(right);
    left.add(leaf);
    const seen: string[] = [];
    root.traverse((node) => {
      seen.push(node.name);
      return undefined;
    });
    expect(seen).toEqual(["root", "left", "leaf", "right"]);

    const partial: string[] = [];
    root.traverse((node) => {
      partial.push(node.name);
      return node.name !== "left";
    });
    expect(partial).toEqual(["root", "left"]);
  });
});
