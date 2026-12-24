// M1+: engine entry. M0 is the capability spike in /spikes/m0.
export const ENGINE_VERSION = "0.0.0";
export type Backend = "webgpu" | "webgl2";
export interface Capabilities {
  backend: Backend;
  compute: boolean;
  hdr: boolean;
  msaa: number;
  maxLights: number;
}
