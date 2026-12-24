# GitHub setup: two accounts, protected main

Goal: **Brady** owns the repo and reviews. **Agent** (`lumen-engine-agent`)
opens issues, branches, and PRs. Nobody pushes to `main` directly —
not even the owner. Every change is: branch → PR → 1 approval → merge.

## 1. Create the agent account (2 min, in a private/incognito window)

1. https://github.com/signup — username: **`lumen-engine-agent`**
   (checked 2026-12-23: free; `lumen-agent` is taken)
2. Email: a distinct address/alias, e.g. `bradylangdale+agent@gmail.com`
   (Gmail `+agent` is treated as a separate mailbox — GitHub allows
   one account per email).
3. Confirm the email link. No profile polish needed yet.

## 2. Tokens (classic PAT, for both accounts)

For **each** account: https://github.com/settings/tokens →
Generate new token (classic) → check:

- `repo` (full control of private repositories)
- `project` (Projects boards)
- `read:org`
- `workflow` (Actions)
- `gist`

(No expiration / 90 days is fine — rotate quarterly. Never paste a
token in chat for the main account if you can avoid it; the agent
token is the one I use day-to-day.)

## 3. `gh` sees both accounts

```bash
# Brady (owner)
echo "<BRADY_TOKEN>" | gh auth login --with-token --no-expiring
# Agent
echo "<AGENT_TOKEN>" | gh auth login --with-token --no-expiring

gh auth status   # shows both, one active
gh auth switch   # toggle active account
```

`gh auth login --with-token` accepts multiple accounts on one host;
`gh auth switch` flips between them. Day-to-day: agent active for
issues/branches/PRs, Brady active for reviews/merges.

## 4. Repo + collaborator + branch protection

Run once with Brady's token active:

```bash
cd ~/lumen-engine
gh repo create lumen-engine --public --description "WebGPU/WebGL2 3D engine with tiered GI, physics, and Python scripting" --license MIT --source . --push
gh api -X PUT repos/{owner}/lumen-engine/collaborators/lumen-engine-agent -f permission=write
```

Then protect `main` (via API — `gh` has no branch-protection verb):

```bash
gh api -X PUT repos/{owner}/lumen-engine/branches/main/protection -f enforce_admins=true \
  -f required_status_checks='{"strict":true,"contexts":["check"]}' \
  -f required_pull_request_reviews='{"required_approving_review_count":1,"dismiss_stale_reviews":true,"require_code_owner_reviews":false}' \
  -f restrictions=null
```

Effect: direct push to `main` is rejected for *both* accounts
(`enforce_admins: true`); PR needs CI green + 1 approval (Brady);
stale approvals are dismissed when new commits land.

## 5. Workflow (from now on)

1. Agent: `gh auth switch` → agent; create issue (label area/tier/priority).
2. Agent: branch `feat/<issue>-<slug>` or `spike/<slug>`, commit, push.
3. Agent: `gh pr create --base main` (body: what changed, how verified, tier proven).
4. Brady: review (`gh pr review` / web), approve.
5. Agent: merge (`Closes #N` in PR body auto-closes the issue).

Labels, milestones (M0–M6), and a Project board are created by the
same setup pass, verified with a fresh `gh issue/milestone list`
read before reporting done.

## Verified 2026-12-24

- Accounts: `bradylangdale` (owner, admin) and `bradylangdale-agent`
  (agent, `write` collaborator, non-admin). Note: the two PATs were
  pasted in opposite order to their labels — always confirm with
  `gh api user --jq .login` after `gh auth login`.
- `main` protection: `enforce_admins: true`, `check` status required
  (strict), 1 approving review, dismiss stale, no force-push/delete.
  `gh api -F` doesn't parse nested JSON objects here — use curl with
  `gh auth token` for the PUT.
- First PR flow proven: agent branch `fix/ci-pnpm-lock` → PR #1 →
  CI pass → Brady approval → squash merge (repo has
  `required_linear_history: true`, so merge commits are rejected).
- Project: https://github.com/users/bradylangdale-agent/projects/1
  (Workflow field: Backlog / Ready / In Progress / Review / Done).
  M0 issues #2–#5 added.

## Branch naming

- `feat/<issue>-<slug>` — features
- `fix/<issue>-<slug>` — bugs
- `spike/<slug>` — timeboxed proofs (M0)
- `docs/<slug>` — docs-only
