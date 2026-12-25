// ADR-005: Rapier WASM, fixed-step accumulator in the engine loop.
// M3 implements; shape fixed now so Python/TS call sites agree.
/** Rigid-body world stub (ADR-005): fixed-step, Rapier WASM, M3 implements. */
export interface PhysicsWorld {
  step(dt: number): void;
  addBody(kind: "box" | "sphere" | "capsule", size: number[]): string;
  raycast(origin: number[], dir: number[]): string | null;
}
