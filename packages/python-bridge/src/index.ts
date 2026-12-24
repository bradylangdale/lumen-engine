// ADR-004: Pyodide in a worker, `lumen` module injected.
// M4 implements the bridge; this stub fixes the shape now.
export interface PythonBridge {
  load(source: string): Promise<void>;
  run(code: string): Promise<unknown>;
  dispose(): void;
}
export const PYTHON_MODULE = "lumen";
