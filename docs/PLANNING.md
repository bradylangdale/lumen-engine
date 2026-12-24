# Planning — PM living plan

> PM's working plan, updated on every sweep, every merge, and every
> close — not a snapshot. GitHub Issues/Milestones are the live task
> tracker; this doc is the narrative PM maintains so Brady can read
> what is done, what is next, and what is missing without opening
> GitHub. Companion to [ROADMAP.md](ROADMAP.md) (milestone narrative)
> and [SCOPE.md](SCOPE.md) (exit criteria). Last updated:
> 2026-12-24 by lumen-pm.

## How PM keeps this alive (the rule Brady enforced)

- **A dead board is a PM failure, not "nothing to do."** When the
  board clears, PM re-evaluates the current milestone against its
  SCOPE exit criterion, states what is missing, and files the next
  milestone's work — research first, then issues with acceptance,
  milestone, priority, and dependency order. Never report "board
  clean" without first checking the next milestone.
- **Every merged PR and every closed issue is a wake signal.**
  Each one prompts: does this change the plan? A new acceptance
  gap, a follow-up nobody filed, a decision nobody asked — PM
  turns it into an issue, a board move, or a note here.
- **Every PR/issue that lands updates this page** (or the relevant
  scope note, e.g. docs/M1-CORE-SCOPE.md) in the same sweep.
  Decisions go in [DECISIONS.md](DECISIONS.md) as ADRs, not chat.
- **Open questions are filed, not guessed.** If research flags a
  choice that changes acceptance (HDRI source, reference device,
  demo asset), PM files a decision issue and carries an explicit
  default in the build issues until Brady answers.

## Status by milestone

| Milestone | Exit criterion (SCOPE) | State | Evidence / what's missing |
|---|---|---|---|
| M0 Spike | Page reports WebGPU/WebGL2 + Pyodide load, draws a triangle, runs `print` from Python | **Met (per-spike), closed 2026-12-24** | Probe #26, triangle #28, Pyodide #29, perf harness #31, Android check #27 — all merged, reviewer `Approved:`, PM opinion. Caveat: proof is four separate pages in `spikes/m0/`, not one unified demo page; no recorded phone+desktop run in the repo. Unified-page debt folds into the M1-8 smoke demo (#46) instead of blocking M1. |
| M1 Core | PBR box scene, orbit camera, forward+ renderer, HDR/tonemap | **Build not started — scoped only** | Scope note #25 → docs/M1-CORE-SCOPE.md (8-item checklist, borrow-vs-build, tier-0 fallback). Infra landed (#18 Docker CI/merge gate, #30 coding standards, #20/#21 docs). `packages/engine` is still a stub. Build issues #39–#47 filed 2026-12-24 (below). |
| M2 Lighting | Tier 0/1 GI: IBL, probes, SSAO, CSM shadows; light-bake tool | Not started — do not pull forward from M1 | Shadows/probes/SSAO/bake are explicitly M2 in the M1 scope note. Plan after M1-8 demo exists. |
| M3 Physics | Rapier world, rigid bodies, joints, collision events, debug draw | Not started | ADR-005 (Rapier). Plan after M1. |
| M4 Python | Pyodide bridge: spawn/move/rotate/animate, hot reload, typed API | Not started | ADR-004 (Pyodide worker). M0 #4 proved `print` + load time only. |
| M5 Platforms | Tauri desktop + Capacitor Android run M1–M4 demo; PWA installable | Not started | ADR-006. |
| M6 v1.0 | Published demo scene, docs, perf budget met on test devices | Not started | Perf budget (SCOPE): desktop ≥60 fps @1080p, mobile ≥30 fps @720p, <100 draw calls, Python load <2 s warm. Test devices still TBD — see #47. |

## M1 build plan (filed 2026-12-24)

Research: docs/M1-CORE-SCOPE.md (iwantcoding environment/PBR,
three.js PMREMGenerator, Taos/Babylon/Forge forward+, colour
management). Constraints: ADR-001 (WebGPU primary, WebGL2
fallback, WGSL/GLSL ES 3.0 twin), ADR-002 (TS core, no three.js
runtime dependency), SCOPE perf budget above.

| Issue | What | Priority | Depends on | Board |
|---|---|---|---|---|
| #47 M1-0 open questions | HDRI source, reference Android, demo asset | p1 | — (Brady) | Backlog |
| #39 M1-1 scene graph + transforms + RenderDevice + box/plane primitives | Foundation for everything | p0 | — | **Ready** |
| #40 M1-2 minimal glTF import | One mesh, one PBR material | p1 | #39 | Backlog |
| #41 M1-3 PBR shader pair + colour management | GGX, sRGB→linear→ACES→sRGB | p0 | #39 | Backlog |
| #42 M1-4 HDR env precompute | PMREM-style mip chain, cached | p1 | #41 | Backlog |
| #43 M1-5 forward+ skeleton | Single pass + mobile depth pre-pass | p0 | #39, #41 | Backlog |
| #44 M1-6 clustered light culling | Compute (WebGPU) + CPU texture (WebGL2, ≤23/batch) | p1 | #43 | Backlog |
| #45 M1-7 orbit camera + unified input | Pointer Events, damping, touch pinch | p1 | #39 only | Backlog |
| #46 M1-8 smoke demo + CI | The M1 gate: one page proving the exit criterion | p0 | #39–#45 | Backlog |

Sequence: #39 first (one Ready card). After #39 lands, #41 and
#45 can run in parallel; #40 follows #39; #42 follows #41;
#43 follows #39+#41; #44 follows #43; #46 last. PM promotes
Backlog → Ready as dependencies close. M1 closes only when
#46 runs on desktop Chrome and one Android device — merged PRs
alone do not close the milestone (docs/PROJECT-MANAGEMENT.md:
docs-only milestones don't exist).

## Open questions for Brady

1. **HDRI source** (#47) — **decided: A (2026-12-24)**. Free 1k–2k
   set (polyhaven / hdri-skies), first-load precompute.
2. **Demo asset** (#47) — **decided: A (2026-12-24)**. Primitive
   box scene only for M1.
3. **B option, backlogged** (#47): procedural studio env +
   second textured glTF model — revisit after M1-8, folded into
   the nice-to-haves below.
4. **Reference perf device** (#51, split out from #47): iPhone
   smoke vs Android VM vs real mid-range Android. Goal: prove the
   weakest target (mid-range Android, WebGL2-only, integrated
   GPU, older WebViews) for the ≥30 fps @720p gate — an iPhone
   alone proves Safari/WebGL2 + touch, not the tier-0 Android
   case. Plan (no device farm): iPhone in hand as primary smoke
   target; emulator for availability only (host/SwiftShader fps
   is not a perf gate); one real mid-range Android before M1-8
   sign-off — borrow in Houston first, used Pixel 6a / Galaxy
   A-series (~$120–200) if no borrow by M1-8 minus 2 weeks.
   Runs are manual: Pages demo + `window.__lumen*__` counters,
   60 s orbit, screenshot + thermal note, PM records numbers in
   the issue + here. CI stays headless desktop. #47 stays open
   until #51 is answered.

## Nice-to-haves (separate, not folded into M1)

KTX2/BasisU texture compression; `RoomEnvironment`-style
procedural env for a second demo scene; AgX/Neutral tonemapping
behind a debug flag; clearcoat/transmission materials
(M1-CORE-SCOPE.md). Revisit after M1-8, not before.
