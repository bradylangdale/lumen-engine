import {
  type Euler,
  type Mat4,
  type MutableVec3,
  mat4FromTRS,
  mat4Identity,
  mat4Multiply,
  type Vec3,
} from "./math";

/**
 * Scene-graph node with local TRS -> world-matrix composition.
 * Shape borrows the standard Object3D concept (parent/children, local
 * transform, traversal); implemented raw, no three.js runtime (ADR-002).
 *
 * World matrices are computed on demand from the ancestor chain, so a
 * changed local transform is reflected by the next `getWorldMatrix()`
 * call with no explicit update pass. Callers that walk a tree once per
 * frame should still call `updateWorldMatrix()` on the root first when
 * they cache results externally.
 */
export class Node {
  readonly name: string;
  parent: Node | null = null;
  readonly children: Node[] = [];
  /** Local position relative to the parent. Mutate via setPosition(). */
  position: MutableVec3 = [0, 0, 0];
  /** Local rotation, Euler radians (x, y, z), applied X then Y then Z. */
  rotation: MutableVec3 = [0, 0, 0];
  /** Local scale. A zero component collapses the subtree; allowed. */
  scale: MutableVec3 = [1, 1, 1];

  constructor(name = "") {
    this.name = name;
  }

  setPosition(position: Vec3): this {
    this.position = [position[0], position[1], position[2]];
    return this;
  }

  setRotation(rotation: Euler): this {
    this.rotation = [rotation[0], rotation[1], rotation[2]];
    return this;
  }

  setScale(scale: Vec3): this {
    this.scale = [scale[0], scale[1], scale[2]];
    return this;
  }

  /** Attach `child`, detaching it from any previous parent. A node cannot be its own ancestor. */
  add(child: Node): this {
    if (
      child === this ||
      child.isDescendantOf(this) ||
      this.isDescendantOf(child)
    ) {
      throw new Error("Node.add: adding would create a cycle");
    }
    child.removeFromParent();
    child.parent = this;
    this.children.push(child);
    return this;
  }

  /** Detach `child` if it is a direct child; otherwise no-op. */
  remove(child: Node): this {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
      child.parent = null;
    }
    return this;
  }

  removeFromParent(): this {
    if (this.parent) this.parent.remove(this);
    return this;
  }

  isDescendantOf(ancestor: Node): boolean {
    let node: Node | null = this.parent;
    while (node) {
      if (node === ancestor) return true;
      node = node.parent;
    }
    return false;
  }

  /** Local matrix: T * R * S for this node's own transform. */
  localMatrix(): Mat4 {
    return mat4FromTRS(this.position, this.rotation, this.scale);
  }

  /** World matrix: parent world matrix composed with this node's local matrix. */
  getWorldMatrix(): Mat4 {
    if (!this.parent) return this.localMatrix();
    return mat4Multiply(this.parent.getWorldMatrix(), this.localMatrix());
  }

  /** Convenience for renderers: compute the world matrix for the subtree root. Alias of getWorldMatrix(). */
  updateWorldMatrix(): Mat4 {
    return this.getWorldMatrix();
  }

  /** Depth-first traversal, parent first. The callback may return false to stop walking. */
  traverse(callback: (node: Node) => boolean | undefined): void {
    const visit = (node: Node): boolean => {
      if (callback(node) === false) return false;
      for (const child of node.children) {
        if (!visit(child)) return false;
      }
      return true;
    };
    visit(this);
  }

  /** Transform a point from this node's local space into world space. */
  localToWorld(point: Vec3): MutableVec3 {
    const [x, y, z] = point;
    const m = this.getWorldMatrix();
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
    if (w === 0) throw new Error("localToWorld: point maps to infinity");
    return [
      (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w,
      (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w,
      (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w,
    ];
  }

  static identityMatrix(): Mat4 {
    return mat4Identity();
  }
}
