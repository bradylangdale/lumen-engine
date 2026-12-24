#!/usr/bin/env python3
"""Poll GitHub for new Brady comments on open issues/PRs.

Usage (via gh, both accounts logged in):
    python3 scripts/github-watch.py           # print new comments (JSON), update state
    python3 scripts/github-watch.py --init    # seed state, print nothing
State: $HERMES_HOME/cache/scratch/github-watch-state.json (seen comment ids)
Watches: issue comments, PR review comments, PR reviews (body only).
Ignores: comments by bradylangdale-agent (my own replies loop).
"""
import argparse, json, subprocess, sys
from pathlib import Path

REPO = "bradylangdale/lumen-engine"
STATE = Path.home() / "AppData/Local/hermes/cache/scratch/github-watch-state.json"
GH = str(Path.home() / "AppData/Local/hermes/bin/gh.exe")


def api(*args):
    out = subprocess.run([GH, "api", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise SystemExit(f"gh api {' '.join(args)}: {out.stderr.strip()}")
    return json.loads(out.stdout)


def items():
    """Open issues+PRs, Brady-authored comments/reviews not yet seen."""
    found = []
    for issue in api(f"repos/{REPO}/issues?state=open", "--paginate"):
        if issue.get("pull_request"):
            num = issue["number"]
            for c in api(f"repos/{REPO}/issues/{num}/comments", "--paginate"):
                found.append(("issue-comment", num, c))
            # review comments (inline, on the diff)
            for c in api(f"repos/{REPO}/pulls/{num}/comments", "--paginate"):
                found.append(("review-comment", num, c))
            for r in api(f"repos/{REPO}/pulls/{num}/reviews", "--paginate"):
                if r.get("body"):
                    found.append(("review", num, r))
        else:
            for c in api(f"repos/{REPO}/issues/{issue['number']}/comments", "--paginate"):
                found.append(("issue-comment", issue["number"], c))
    return found


def main() -> int:
    ap = argparse.ArgumentParser(); ap.add_argument("--init", action="store_true")
    args = ap.parse_args()
    seen = set(json.loads(STATE.read_text())) if STATE.exists() else set()
    new = []
    for kind, num, obj in items():
        if obj["user"]["login"] != "bradylangdale" or obj["id"] in seen:
            continue
        seen.add(obj["id"])
        roles = [r for r in ("lumen-pm", "lumen-reviewer", "lumen-worker") if f"@{r}" in (obj.get("body") or "")]
        new.append({"kind": kind, "number": num, "id": obj["id"],
                    "user": obj["user"]["login"], "created_at": obj["created_at"],
                    "body": obj["body"], "url": obj.get("html_url", ""),
                    "mention_roles": roles})
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(sorted(seen)))
    if not args.init:
        if new:
            print(json.dumps(new, indent=2))
        # Work-state summary — always printed, so the agent sweeps even
        # when there are no new Brady comments (the old bug: empty
        # output → agent idled, never picking the next issue/PR).
        state = []
        for issue in api(f"repos/{REPO}/issues?state=open", "--paginate"):
            num = issue["number"]
            entry = {"number": num, "title": issue["title"],
                     "labels": [l["name"] for l in issue.get("labels", [])],
                     "milestone": issue.get("milestone", {}).get("title") if issue.get("milestone") else None,
                     "comments": issue.get("comments", 0)}
            if issue.get("pull_request"):
                pr = api(f"repos/{REPO}/pulls/{num}")
                entry.update({"is_pr": True, "head": pr["head"]["sha"][:7],
                              "reviewDecision": pr.get("reviewDecision")})
            else:
                entry["is_pr"] = False
            state.append(entry)
        print("WORK-STATE (sweep this regardless of new comments):")
        print(json.dumps(state, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
