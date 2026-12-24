# Two-agent workflow

Two Hermes agents work `bradylangdale/lumen-engine`; Brady is the
final approver. Both act as `bradylangdale-agent` on GitHub — the
split is by prompt (skills), not by login.

## Roles

| Agent | Job | Cronjob | Skill |
|---|---|---|---|
| **Worker** | Pick one open issue → branch → implement → open PR → flag reviewer → merge only after Brady approves | `lumen-worker` (`f673407fda1b`), every 10m, monitor-gated | `lumen-worker` |
| **Reviewer** | Watch notifications for ready PRs → read diff, run checks → comment verdict (clean / blocked) | `lumen-reviewer` (`cef1a3a39eb0`), every 5m, monitor-gated | `lumen-reviewer` |
| **Brady** | Final approval only: `gh pr review <n> --approve` (switch to `bradylangdale`) | — | — |

## Pipeline

```
issue (p0, earliest milestone)
  → worker branches feat/<issue>-<slug>
  → worker implements, verifies, opens PR
  → worker comments "Reviewer: ready for review" (no Brady ping yet)
  → reviewer reads diff + CI, comments `Approved: <verdict>` or `blocked — …` (written approval on the PR)
  → worker confirms the written `Approved:` comment exists, agrees,
    then comments "@bradylangdale ready for your final approval"
    (blocked → worker fixes, re-flags)
  → Brady approves (reviewDecision: APPROVED)
  → worker merges: gh pr merge <n> --squash --delete-branch
```

## Wiring (notifications)

- `scripts/github-watch-monitor.py` — deterministic signature of
  Brady comments + unread `bradylangdale-agent` notifications
  (`notif:<id>:<reason>:<type>`). Unchanged ticks skip both agents.
- `scripts/github-watch.py` — stateful new-comment list, injected
  into each agent's prompt as context.
- `scripts/github-watch.py` / monitor run under whichever `gh`
  account is active — keep `bradylangdale-agent` as the last switch.
- `.github/workflows/ping.yml` — instant 👀 reaction on Brady's
  comment via the `LUMEN_AGENT_TOKEN` secret, before either agent
  wakes.

## Guardrails

- Author never reviews; reviewer never approves; worker never
  merges without `APPROVED` + green CI.
- One card In Progress per agent, one PR at a time.
- If CI fails, the worker fixes the same branch — no second PR.
