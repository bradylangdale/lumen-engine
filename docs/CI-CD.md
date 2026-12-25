# CI/CD & GitHub Pages

Companion to [SCOPE.md](SCOPE.md) / [ROADMAP.md](ROADMAP.md).
Status: scoped 2026-12-24, implemented in `.github/workflows/`.

## Principles

1. **PRs check, `main` deploys.** Nothing reaches `main` without CI
   green + 1 approval (branch protection enforces this — see the
   merge gate in [PROJECT-MANAGEMENT.md](PROJECT-MANAGEMENT.md); it
   was absent until #18). Deploy is a separate job on `push: main`
   only — a PR never publishes.
2. **Docs are generated, not hand-built.** Source is `docs/*.md` +
   `README.md`; `scripts/build-docs.py` (stdlib Python, no npm
   dependency) renders `_site/`. No committed HTML to drift.
3. **The site proves itself current.** Every build stamps
   `site.json` + the home-page footer with the commit SHA, ref,
   timestamp, and run id — the "most recent commit" is visible on
   the page itself, not just in git.
4. **One Pages site, subpaths later.** Docs live at `/`. The M1
   web demo will be `/demo/` (separate workflow, same artifact
   flow). No second hosting service until a real reason appears.

## Current state (2026-12-24)

| Item | State |
|---|---|
| Last commit on `main` | `f93955a` — feat(ci/cd): docs build + GitHub Pages deploy (#7) |
| CI runs | All green (CI `check` + `docs` jobs, run 51510927335 on PR #7) |
| Pages | Enabled (`build_type: workflow`); live at https://bradylangdale.github.io/lumen-engine/ |
| Deploy job | Live — run 51510991942, `site.json` stamped with the full `main` SHA |

## CI — `.github/workflows/ci.yml`

| Job | Trigger | What |
|---|---|---|
| `check` | PR + push to `main` | Node 22, pnpm (version from `packageManager`), `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` |
| `docs` | PR + push to `main` | `python3 scripts/build-docs.py --check` (renders to a temp dir, fails on bad markdown) |
| `docker` | PR + push to `main` | `Dockerfile.ci` (pinned Node 22.12.0 + pnpm 10.0.0 + Python) builds, then `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, and `build-docs.py --check` run inside the image |

CI job names `check`, `docs`, and `docker` are the branch-protection
contexts — keep them stable; renames require a protection update.

## CD — `.github/workflows/deploy.yml`

| Job | Trigger | What |
|---|---|---|
| `build` | `push: main` | Python 3.12, `scripts/build-docs.py`, `actions/upload-pages-artifact` |
| `deploy` | `needs: build` | `actions/deploy-pages` (environment: `github-pages`) |

Permissions: `pages: write`, `id-token: write`. Enable once with:

```bash
gh api -X POST repos/bradylangdale/lumen-engine/pages \
  -f build_type=workflow
```

URL: https://bradylangdale.github.io/lumen-engine/

## Android nightly — `.github/workflows/android-nightly.yml` (#57)

Separate from `ci.yml`: nightly `cron: "0 3 * * *"` + manual
`workflow_dispatch`, on `ubuntu-latest`. Desktop `check`/`docs`/
`docker` are unchanged and still gate every PR.

| Setting | Value |
|---|---|
| API level | 34 (Android 14) |
| AVD | `reactivecircus/android-emulator-runner@v2`, `arch: x86_64`, `target: google_apis`, `profile: pixel`, animations disabled |
| GPU | SwiftShader (`-gpu swiftshader`, `-no-window`, `-no-boot-anim` — the long form `-no-boot-animation` is unknown to emulator 37) |
| KVM | Official reactivecircus snippet: `99-kvm4all.rules` (`KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"`) + `udevadm control --reload-rules` + `trigger --name-match='kvm'`. A 0660/group-add rule never applied (child shell pre-dates the adduser), so auto-detection disabled hw accel; `ANDROID_I_WANT_MY_TCG=yes` on the emulator step is the fallback when a standard runner exposes no `/dev/kvm` |
| Permissions | Top-level `contents: read` + `issues: write` — the default `GITHUB_TOKEN` is read-only, so the failure-issue step got HTTP 403 on `gh label create` in the first live run (51690841288) |
| Pages | `spikes/m0/index.html` (capability probe) and `apps/web/demo.html` (M1 smoke demo), served from the runner host via `python3 -m http.server` and opened in the emulator's Chrome via the host alias `10.0.2.2:8000` |
| Proof | Non-empty `screencap` PNG per page (workflow fails on empty/missing capture), plus `dumpsys gfxinfo` and `logcat` dumps, uploaded as the `android-nightly` artifact (14-day retention) |
| Assertion | `scripts/nightly-assert.py` parses both gfxinfo dumps into `nightly-fps-drawcalls.log` (frames, 90th-percentile frame time → fps, `Draw calls` when the build reports it) and fails the job unless both pages rendered frames>0 and fps>0. The demo page's `window.__lumen*__` contract (fps/drawCalls every frame, DEMO_JSON/PERF_JSON at frame 30) is verified headless in #67; in the emulator the gfxinfo counters are the adb-visible proxy for the same rAF loop. |
| Failure | `if: failure()` opens/updates one `[nightly] Android emulator failure` issue (`nightly` + `priority:p1`) linking the run and the `android-nightly` artifact, instead of only failing silently. Runs on `dev`. |

## Desktop nightly — `.github/workflows/desktop-nightly.yml` (#46)

Same schedule as Android nightly (`cron: "0 3 * * *"` + manual
`workflow_dispatch`), on `dev` (see "dev → main promotion" below).
`scripts/desktop-nightly.mjs` drives the runner's
`google-chrome-stable` via puppeteer-core (installed
`--no-save --no-package-lock`, no repo dependency), serves the repo
with `python3 -m http.server`, and waits for
`window.__lumenFrame >= 30` (the DEMO_JSON/PERF_JSON frame) before
asserting `fps > 0` and `1 <= drawCalls <= 100`. Artifacts:
`desktop-nightly.json` + screenshot (14-day retention). Failure
opens/updates one `[nightly] Desktop headless failure` issue
(`nightly` + `priority:p1`). SwiftShader-backed like Android
nightly — availability/regression only; the manual desktop Chrome
+ iPhone record still closes #46.

## Merge gate — gate order: unit → integration → visual → nightly

Gate order for every PR, in this order:

1. **Unit** — `check` job in `ci.yml`: `pnpm lint`, `pnpm typecheck`,
   `pnpm test`, `node --test scripts/harness.test.mjs`. Proves the
   plan/geometry/shader-string level only — no GL, no pixels.
2. **Integration (render job)** — `integration` job in `ci.yml`:
   `scripts/integration-check.mjs` drives `apps/web/demo.html` in
   headless Chrome (SwiftShader, `preserveDrawingBuffer`) to
   `__lumenFrame >= 30` on desktop and phone-emulated viewports,
   then asserts real `readPixels`: warm box cluster, teal quad
   cluster, lit-vs-shadowed ground contrast, `__lumen.shadow ===
   true`, > 5% non-background coverage, clear-colour corners, and
   a determinism re-run. This is the per-PR render job — a PR that
   draws one triangle fails here even if `check` is green.
3. **Visual** — `visual-gate` job in `visual.yml` (PR #99, #89):
   golden screenshot diff (desktop 960x540 + phone 390x844 DPR 2,
   pixelmatch `threshold: 0.1`, diff ratio < 0.1%) on visual-change
   PRs, posting the actual/diff images as a PR comment. Runs on
   `pull_request` only, never nightly-only.
4. **Nightly** — `desktop-nightly.yml` + `android-nightly.yml` on
   `dev`, schedule only. Regression/availability only: a green
   nightly does not merge anything; a red nightly opens/updates
   one `priority:p1` nightly issue.

Merge rule (#90): a PR merges only on reviewer `Approved:` +
PM final approval (`gh pr review --approve` as `bradylangdale`,
or Brady `APPROVED` when PM was unsure) **+ green `integration`
(+ `visual-gate` for visual changes)**. "CI green" alone is never
approval. `main` is branch-protected — no direct pushes; PRs land
on `dev` first and promote via the gated `dev -> main` PR below.

## dev → main promotion

PRs land on `dev` first (`ci.yml` gates both `main` and `dev`).
Both nightly workflows check out `dev`. On a green desktop
nightly, `desktop-nightly.yml` first runs the merge-gate step:
the latest `CI` run and the latest `Visual gate` run on `dev`
must both be `success` (a missing run blocks promotion too —
no visual run yet means the visual gate, PR #99, has not landed
on `dev`). Only then does it open/update a `dev -> main`
promotion PR (author: agent, reviewer: Brady — never self-merge),
linking both gate runs in the body; a failing gate blocks the
promotion instead of opening it. `main` only advances via that
promotion, so a red nightly holds `dev` off `main` until the
`priority:p1` failure issue is fixed.

What it proves: emulator availability, Chrome/WebGL2 (and WebGPU
where the emulator exposes it) context creation, and that both
pages execute end-to-end without a real device. What it does
**not** prove: real mid-range perf — the GPU is host-backed
SwiftShader, not a phone's integrated GPU, so fps/draw-call
numbers from the nightly are indicative only. The M1 perf gate
stays manual: desktop Chrome + iPhone smoke at end of milestone
(#46), with numbers labelled by device; no nightly real-device
gate, and no per-PR emulator run.

## Commit policy ("most recent commit" rule)

- Squash-merge only (linear history on `main`). The squash commit
  title is the PR title — so the home-page stamp and the git log
  tell the same story.
- Every docs change lands via PR, so a stale Pages build can never
  be hand-edited into existence.
- Releases are a later concern: until M6, "latest" = `main` HEAD.
  At M6, tags (`v1.0.0`) + a release-notes page join the site.

## Future (not v1 docs)

- `/demo/` app deploy at M1 (Vite build → same Pages artifact flow).
- Preview deploys per PR (artifact only, no publish) — only if
  reviewers ask for it.
- Link-check + prettier lint job, once there's something to lint.
