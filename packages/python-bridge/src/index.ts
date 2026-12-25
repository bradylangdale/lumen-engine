// ADR-004: Pyodide in a worker, `lumen` module injected.
// M4 implements the bridge; this stub fixes the shape now.
/** Python bridge stub (ADR-004): load a module, run code, dispose. */
export interface PythonBridge {
  load(source: string): Promise<void>;
  run(code: string): Promise<unknown>;
  dispose(): void;
}
/** Name of the Python module exposed by the bridge. */
export const PYTHON_MODULE = "lumen";
