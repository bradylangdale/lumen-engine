# Planning — PM living plan

> PM's working plan, updated on every sweep, every merge, and every
> close — not a snapshot. GitHub Issues/Milestones are the live task
> tracker; this doc is the narrative PM maintains so Brady can read
> what is done, what is next, and what is missing without opening
GitHub. Companion to [ROADMAP.md](ROADMAP.md) (milestone narrative)
and [SCOPE.md](SCOPE.md) (exit criteria). Last updated:
2026-12-24 17:57 CST by lumen-pm (sweep: PR #66/#67 merged — #57 nightly workflow and #46 browser demo page; both issues stay open pending a live nightly run and manual desktop Chrome + iPhone verification respectively).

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
| M1 Core | PBR box scene, orbit camera, forward+ renderer, HDR/tonemap | **Build in progress — 7 of 8 build issues closed** | Scope note #25 → docs/M1-CORE-SCOPE.md. Merged/closed 2026-12-24: #39 scene graph (#49), #40 glTF (#54), #41 PBR (#50), #42 HDR env (#63), #43 forward+ (#53), #44 clustered lights (#60), #45 orbit/input (#58), #61 cluster fill pass (closed on #60/#64). Open: #46 M1 gate — PR #67 browser demo page merged 23:42Z (8 clustered lights + HDR env + __lumen*__ contract, headless fps 60/drawCalls 2 indicative only); still needs manual desktop Chrome + iPhone verification + perf note recorded. #57 nightly Android emulator closed 2026-12-25: PR #66 merged 23:43Z, first live run green via PR #69 (merged 01:18:50Z, ba83d7a, head c13f9ff) — branch run 51698264128 (probe frames=32, demo frames=55), main confirmation 51700704055 (probe frames=23). #70 superseded/closed on the same fixes. #51 real devices backlogged (decision recorded). Infra: #18 Docker CI/merge gate, #30 coding standards. |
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
| #47 M1-0 open questions | HDRI source, reference Android, demo asset | p1 | — (Brady) | Done (decided 2026-12-24) |
| #39 M1-1 scene graph + transforms + RenderDevice + box/plane primitives | Foundation for everything | p0 | — | Done (#49) |
| #40 M1-2 minimal glTF import | One mesh, one PBR material | p1 | #39 | Done (#54) |
| #41 M1-3 PBR shader pair + colour management | GGX, sRGB→linear→ACES→sRGB | p0 | #39 | Done (#50) |
| #42 M1-4 HDR env precompute | PMREM-style mip chain, cached | p1 | #41 | Done (#63) |
| #43 M1-5 forward+ skeleton | Single pass + mobile depth pre-pass | p0 | #39, #41 | Done (#53) |
| #44 M1-6 clustered light culling | Compute (WebGPU) + CPU texture (WebGL2, ≤23/batch) | p1 | #43 | Done (#60 merged, #44 closed) |
| #45 M1-7 orbit camera + unified input | Pointer Events, damping, touch pinch | p1 | #39 only | Done (#58) |
| #46 M1-8 smoke demo + CI | The M1 gate: one page proving the exit criterion | p0 | #39–#45 | **In Progress** (browser demo page merged #67; desktop nightly on `dev` merged #73 02:06Z — failures → priority:p1 issues, green → dev→main promotion; homepage/demos/API docs merged #74 02:10Z; #51 decision docs merged #75 02:06Z; manual desktop Chrome + iPhone verification + perf note remain) |
| #61 WebGPU cluster fill pass + >1-cluster demo scene | Follow-up from reviewer verdict on PR #60 (count-only WebGPU path) | p1 | PR #60 | Done (closed on #60/#64 merge) |
| #51 / #57 device / emulator testing | Real devices backlogged; nightly Android emulator availability | p2 | #46 sign-off | #51 Done (decision recorded 2026-12-24; #46 acceptance updated to iPhone smoke + emulator availability); #57 Done (PR #69 merged, live runs green 51698264128 / 51700704055) |

Sequence (executed): #39 → #41/#45 in parallel, #40 after #39,
#43 after #39+#41, #44 after #43, #42 after #41, #46 last.
PM promotes Backlog → Ready as dependencies close (#42 is the
next Ready card). M1 closes only when #46 runs on desktop Chrome
and iPhone smoke with a perf note recorded — merged PRs alone
do not close the milestone (docs/PROJECT-MANAGEMENT.md:
docs-only milestones don't exist).

## Open questions for Brady

1. **HDRI source** (#47) — **decided: A (2026-12-24)**. Free 1k–2k
   set (polyhaven / hdri-skies), first-load precompute.
2. **Demo asset** (#47) — **decided: A (2026-12-24)**. Primitive
   box scene only for M1.
3. **B option, backlogged** (#47): procedural studio env +
   second textured glTF model — revisit after M1-8, folded into
   the nice-to-haves below.
4. **Reference perf device** (#51, split out from #47) —
   **decided 2026-12-24: real devices BACKLOG.** iPhone is the
   M1 smoke target + feedback at end of milestone; Android
   skipped for M1 (no real Android required for M1-8 sign-off,
   numbers labelled iPhone, not a mid-range Android proof).
   Later: device VMs on the desktop (Android emulator + manual
   iPhone) for M2. GitHub Actions: no native iPhone runner;
   Android emulator on ubuntu (google/android-sdk /
   reactivecircus/android-emulator-runner) is availability-only;
   real-device cloud (BrowserStack / Sauce Labs / Firebase Test
   Lab) exists but is pay/credentials — revisit only if a gate
   needs automating. #47 closed on this decision; #51 Done on the
   same decision, and #46 acceptance now reads iPhone smoke +
   Android emulator availability (no real Android for M1-8 sign-off).

## Nice-to-haves (separate, not folded into M1)

KTX2/BasisU texture compression; `RoomEnvironment`-style
procedural env for a second demo scene; AgX/Neutral tonemapping
behind a debug flag; clearcoat/transmission materials
(M1-CORE-SCOPE.md). Revisit after M1-8, not before.
