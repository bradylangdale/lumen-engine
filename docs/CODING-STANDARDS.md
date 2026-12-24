# Coding standards

One file the three agents (worker, reviewer, PM) read before writing code.
Enforced mechanically by Biome (`biome.json`, `pnpm lint`); the rest is
reviewer-checked. Grow this when a real violation appears — do not invent
rules for languages not yet used (no CSS/JSX until the M1 demo, no Rust —
ADR-002).

## TypeScript (`packages/`)

- Files: kebab-case (`render-loop.ts`). Types, classes, interfaces,
  enums: PascalCase. Variables, functions, methods, properties:
  camelCase. Module-level constants: `UPPER_SNAKE_CASE`.
- `tsconfig.json` per package: `strict: true` plus
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noImplicitOverride`, `noFallthroughCasesInSwitch`,
  `forceConsistentCasingInFileNames`; target/module `ESNext`,
  `moduleResolution: bundler`.
- No `any` without a comment saying why it is unavoidable.
- ESM only (`import`/`export`); import order handled by
  `biome check --write` (organize imports). Prefer template literals
  over string concatenation; `node:` protocol for Node builtins.
- Formatting: 2-space indent, double quotes, semicolons, trailing
  commas (`all`) — all via `biome.json`. Run `pnpm lint` (check) or
  `pnpm format` (fix) before opening a PR.

## Python (`scripts/`)

- Stdlib only, unless a non-stdlib import is justified in the file's
  docstring (docs tooling stays stdlib-only by design).
- PEP 8; 4-space indent. Script entry points guard with
  `if __name__ == "__main__":` and return an exit code from `main()`.
- Fail loudly: return non-zero / raise rather than silently producing
  empty output. `--check` style flags validate without writing.
- No global mutable state; scripts are re-runnable and idempotent.

## HTML spikes (`spikes/m0/`)

- No build step, raw APIs only (WebGPU / WebGL2 / Pyodide as-is).
- Machine-readable result: a `window.__lumen*__` global plus a final
  `*_JSON` line printed in-page (e.g. `__lumenCapabilities__` +
  `CAPABILITIES_JSON`, `__lumenPerf__` + `PERF_JSON`).
- Human-readable log goes to the in-page `#out` element only.
- A probe that throws must not blank the page: catch per-probe and
  record `present: false` / `error` in the result object.
- Spikes are throwaway proofs, not engine code: no imports from
  `packages/`, no bundler, no framework.

## Enforcement

- `pnpm lint` — Biome check (format + lint + import order) over
  `packages/**` TS/JS. CI `check` runs it after `pnpm install`.
- `pnpm typecheck` — `tsc --noEmit` per package.
- `python3 scripts/build-docs.py --check` — docs render check.

## Reviewer checklist

`Approved:` means the reviewer verified, not just read:

- [ ] `pnpm lint` and `pnpm typecheck` pass on the head commit (CI green)
- [ ] Naming / casing follows this file; no bare `any`; no new
      non-stdlib Python import without justification
- [ ] Spike PRs publish `window.__lumen*__` + `*_JSON` and log to `#out`
- [ ] PR body records what changed, how it was verified (real output),
      and the tier/platform proven
- [ ] No scope creep beyond the issue's acceptance criteria

Sources: Biome 2.x (https://biomejs.dev); Google TS style guide
(https://google.github.io/styleguide/tsguide.html) as the casing floor.
