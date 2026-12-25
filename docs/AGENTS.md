# Three-agent workflow

Three Hermes agents work `bradylangdale/lumen-engine`; PM gives
final approval after the reviewer thumbs up, in Brady's place
unless unsure. All act as `bradylangdale-agent` on GitHub — the
split is by prompt (skills), not by login.

## Roles

| Agent | Job | Cronjob | Skill |
|---|---|---|---|
| **Worker** | Pick one open issue → branch → implement → open PR → flag reviewer → merge only after PM final approval (Brady only when PM is unsure) | `lumen-worker` (`f673407fda1b`), every 10m, monitor-gated | `lumen-worker` |
| **Reviewer** | Watch notifications for ready PRs → read diff, run checks → comment verdict (`Approved:` / blocked); creates issues for missing work | `lumen-reviewer` (`cef1a3a39eb0`), every 5m, monitor-gated | `lumen-reviewer` |
| **PM** | Review board + issues against SCOPE/ARCHITECTURE/DECISIONS → triage, label, milestone, move Workflow cards; comment on issues after reviewer creates them; triage Brady's own issues; create issues from Brady's review comments; answer any `@lumen-pm` mention; opine on PRs (`PM opinion:`); final approver after reviewer `Approved:` — `gh pr review --approve` as `bradylangdale` (`PM approved:` body; PM only) unless unsure, then ask Brady | `lumen-pm` (`e4d03fb15f06`), every 15m, monitor-gated, attached to this session | `lumen-pm` |
| **Brady** | Final approval only when PM is unsure: `gh pr review <n> --approve` (switch to `bradylangdale`) | — | — |

## Mention convention

Brady addresses work with a dual mention: `@bradylangdale-agent @<lumen-role>`, e.g. `@bradylangdale-agent @lumen-pm`.

- `@bradylangdale-agent` — GitHub user; creates the notification that wakes the monitor.
- `@lumen-pm` / `@lumen-reviewer` / `@lumen-worker` — role token, not a GitHub user. On ingestion (github-watch.py / monitor), the role token routes the comment to the right agent; comments routed only to another role are ignored by that agent.
- `@bradylangdale` alone is Brady's own handle — used by PM only when unsure, to ask for final approval.

## Pipeline

```
issue (p0, earliest milestone)
  → PM triages: labels, milestone, Workflow → Ready (workers only take Ready)
  → worker branches feat/<issue>-<slug>
  → worker implements, verifies, opens PR
  → worker comments "Reviewer: ready for review" (no PM/Brady ping yet)
  → reviewer reads diff + CI, comments `Approved: <verdict>` or `blocked — …` (written approval on the PR); reviewer creates issues for missing work; on approval routes `@bradylangdale-agent @lumen-pm`
  → PM comments `PM triage:` on reviewer-created issues, triages
    Brady-authored issues, creates issues from Brady's review
    comments, answers `@lumen-pm` mentions, posts `PM opinion:`
    on open PRs, then — after reviewer `Approved:` — gives final
    approval with `gh pr review --approve` as `bradylangdale`
    (`PM approved:` body; PM only — worker/reviewer never approve
    with that login, and PM switches back to `bradylangdale-agent`
    after) unless unsure, in which case
    PM asks `@bradylangdale` in chat and waits for Brady APPROVED
    (binary: PM either actually approves the PR with `bradylangdale`
    or requests Brady — no third state)
  → worker confirms the written `Approved:` and a `PM approved:`
    review by `bradylangdale` exist (blocked → worker fixes, re-flags, reviewer
    nudges if no update; no PM/Brady ping until approval)
  → worker merges on `PM approved:` review by `bradylangdale` + green CI + green render job (or Brady APPROVED + green CI + green render job when PM was unsure): gh pr merge <n> --squash --delete-branch. "CI green" alone is never approval — the render job is the `integration` job in `ci.yml` (readPixels box+quad+ground+shadow, desktop + phone-emulated) and, for visual changes, the `visual-gate` job in `visual.yml` (golden diff); a failing render job blocks the reviewer `Approved:` as well as the PM final approval
  → PM moves card → Done
```

PM escalates big decisions / clarifications to Brady in this chat
instead of guessing.

## Wiring (notifications)

- `scripts/github-watch-monitor.py` — deterministic signature of
  Brady comments + unread `bradylangdale-agent` notifications
  (`notif:<id>:<reason>:<type>`). Unchanged ticks skip all three agents.
- `scripts/github-watch.py` — stateful new-comment list, injected
  into each agent's prompt as context.
- PM is `attach_to_session` — its questions land in this chat.
- `scripts/github-watch.py` / monitor run under whichever `gh`
  account is active — keep `bradylangdale-agent` as the last switch.
- `.github/workflows/ping.yml` — instant 👀 reaction on Brady's
  comment via the `LUMEN_AGENT_TOKEN` secret, before any agent
  wakes.

## Guardrails

- Author never reviews; reviewer never approves; worker never
  merges without `PM approved:` review by `bradylangdale` (PM only)
  or Brady `APPROVED` when PM was unsure, + green CI + green render
  job (`integration` in `ci.yml`, plus `visual-gate` for visual
  changes); PM never edits
  code or merges, and approves only after a reviewer `Approved:`.
- One card In Progress per agent, one PR at a time.
- If CI fails, the worker fixes the same branch — no second PR.
- Coding standards: [`docs/CODING-STANDARDS.md`](docs/CODING-STANDARDS.md).
