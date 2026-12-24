# Three-agent workflow

Three Hermes agents work `bradylangdale/lumen-engine`; Brady is the
final approver. All act as `bradylangdale-agent` on GitHub — the
split is by prompt (skills), not by login.

## Roles

| Agent | Job | Cronjob | Skill |
|---|---|---|---|
| **Worker** | Pick one open issue → branch → implement → open PR → flag reviewer → merge only after Brady approves | `lumen-worker` (`f673407fda1b`), every 10m, monitor-gated | `lumen-worker` |
| **Reviewer** | Watch notifications for ready PRs → read diff, run checks → comment verdict (`Approved:` / blocked); creates issues for missing work | `lumen-reviewer` (`cef1a3a39eb0`), every 5m, monitor-gated | `lumen-reviewer` |
| **PM** | Review board + issues against SCOPE/ARCHITECTURE/DECISIONS → triage, label, milestone, move Workflow cards; comment on issues after reviewer creates them; triage Brady's own issues; create issues from Brady's review comments; answer any `@lumen-pm` mention; opine on PRs (`PM opinion:`); big decisions → ask Brady in this chat | `lumen-pm` (`e4d03fb15f06`), every 15m, monitor-gated, attached to this session | `lumen-pm` |
| **Brady** | Final approval only: `gh pr review <n> --approve` (switch to `bradylangdale`) | — | — |

## Pipeline

```
issue (p0, earliest milestone)
  → PM triages: labels, milestone, Workflow → Ready (workers only take Ready)
  → worker branches feat/<issue>-<slug>
  → worker implements, verifies, opens PR
  → worker comments "Reviewer: ready for review" (no Brady ping yet)
  → reviewer reads diff + CI, comments `Approved: <verdict>` or `blocked — …` (written approval on the PR); reviewer creates issues for missing work
  → PM comments `PM triage:` on reviewer-created issues, triages
    Brady-authored issues, creates issues from Brady's review
    comments, answers `@lumen-pm` mentions, and posts `PM opinion:`
    on open PRs
  → worker confirms the written `Approved:` comment exists, agrees,
    then comments "@bradylangdale ready for your final approval"
    (blocked → worker fixes, re-flags)
  → Brady approves (reviewDecision: APPROVED)
  → worker merges: gh pr merge <n> --squash --delete-branch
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
  merges without `APPROVED` + green CI; PM never edits code,
  approves, or merges.
- One card In Progress per agent, one PR at a time.
- If CI fails, the worker fixes the same branch — no second PR.
