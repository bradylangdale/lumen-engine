---
title: Demos
---

Every demo below runs from this site — the same pages used for product
verification. The M1 smoke demo publishes `window.__lumen*` counters and a
final `DEMO_JSON`/`PERF_JSON` line; the M0 spikes publish their `*_JSON`
contract the same way.

| Demo | What it proves | Issue |
|---|---|---|
| [M1 smoke demo](../demos/smoke/index.html) | PBR box + glTF quad, orbit camera, forward+, HDR env — the product-verification page. | #46 |
| [M0 capabilities](../demos/m0/capabilities.html) | WebGPU/WebGL2, compute, HDR and MSAA detection. | #2 |
| [M0 triangle](../demos/m0/triangle.html) | Same triangle via raw WebGPU and raw WebGL2. | #3 |
| [M0 Pyodide](../demos/m0/pyodide.html) | Real CPython in a Web Worker — the Python scripting proof. | #4 |
| [M0 frame-time harness](../demos/m0/perf.html) | fps, p50/p95/max frame time and JS heap. | #5 |
