# Project management

Setup: GitHub only — repo `lumen-engine`, Issues, Projects board,
Milestones (M0–M6), labels, and Actions CI. `docs/` is the narrative
source of truth; GitHub is the task source of truth. No external
PM tool until team > 1.

## Labels

| Label | Meaning |
|---|---|
| `area:render` / `area:lighting` / `area:physics` / `area:python` / `area:platform` / `area:tools` | Subsystem |
| `tier:0` / `tier:1` / `tier:2` | Quality tier it belongs to |
| `platform:web` / `platform:desktop` / `platform:mobile` | Where it must be proven |
| `priority:p0` / `p1` / `p2` | Blocks milestone / next / someday |
| `good-first-issue`, `spike`, `docs`, `perf` | Kind |

## Workflow

1. **Spike first.** Uncertain tech (WebGPU on device X, Pyodide
   load time) gets a `spike` issue with a timebox, not a feature.
2. **Author = agent, reviewer = Brady, never the same.** Switch
   to `bradylangdale-agent` before *pushing* a branch (that's what
   makes the PR author the agent). Brady approves via
   `gh pr review --approve`; the author never reviews their own PR —
   GitHub also rejects it ("Review Can not approve your own pull request").
3. **Issue → branch → PR.** Branch `feat/<issue>-<slug>` or
   `spike/<slug>`. PR body: what changed, how verified, tier proven.
   CI must pass; milestone auto-closes on merge (`Closes #N`).
4. **Board:** Backlog → Ready → In Progress → Review → Done.
   One card In Progress per person (solo now: one at a time).
5. **Review:** every PR gets a self-review against the milestone's
   exit criterion before it counts as done. M0 exit = the spike
   page, demonstrable — not a code dump.
6. **Weekly:** Monday, check open `priority:p0`, re-scope if needed.
   Update SCOPE/ROADMAP in the same commit as the re-scope.

## Issue template (GitHub)

Title: `[area] short imperative`. Body:

```
## Problem / motivation
## Acceptance
- [ ] ...
## Tier / platform proof
## Notes
```

## Merge gate (#18)

`main` branch protection (GitHub-native, ADR-007): required status
checks `check`, `docs`, and `docker` (Dockerized CI in `Dockerfile.ci`,
same typecheck/test/docs-check inside a pinned Node 22 + pnpm 10.0.0
image) plus 1 approving review, author != reviewer (GitHub enforces
this: a PR author cannot approve their own PR). `enforce_admins`
is off so `bradylangdale` can break glass; no merge lands until all
three contexts are green and the approval is present. `ping` is
deliberately not a required context — it reacts to Brady comments
and reviews, it is not a gate.

Apply / re-apply (as `bradylangdale`; JSON payload, not `-f` — gh
double-encodes `-f` values and the API wants `restrictions: null`):

```bash
# protection.json: {"required_status_checks":{"strict":true,
#   "contexts":["check","docs","docker"]},
#   "required_pull_request_reviews":{"required_approving_review_count":1},
#   "enforce_admins":false,"restrictions":null}
gh api -X PUT repos/bradylangdale/lumen-engine/branches/main/protection \
  --input protection.json
```

## Milestone gates

A milestone closes only when its SCOPE exit criterion is shown
working — ideally on a phone *and* desktop, ideally recorded.
Docs-only milestones don't exist; if it can't be demoed, it's
still in progress.
