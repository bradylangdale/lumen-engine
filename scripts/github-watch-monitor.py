#!/usr/bin/env python3
"""Deterministic signature of Brady comments for cron monitor mode.

Prints one sorted line per Brady comment (issue comments, PR review
<<<<<<< HEAD
comments, PR reviews) on open issues/PRs, plus one line per unread
notification on the bradylangdale-agent account. No timestamps,
no state — identical output on unchanged ticks means the monitor
skips the agent.
=======
comments, PR reviews) on open issues/PRs. No timestamps, no state —
identical output on unchanged ticks means the monitor skips the agent.
>>>>>>> f4db457 (feat(watch): 1-min monitor-gated poll + instant 👀 ping on comment)
"""
import json, subprocess
from pathlib import Path

REPO = "bradylangdale/lumen-engine"
GH = str(Path.home() / "AppData/Local/hermes/bin/gh.exe")


def api(*args):
    out = subprocess.run([GH, "api", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise SystemExit(f"gh api {' '.join(args)}: {out.stderr.strip()}")
    return json.loads(out.stdout)


def main() -> int:
    lines = []
    for issue in api(f"repos/{REPO}/issues?state=open", "--paginate"):
        num = issue["number"]
        for c in api(f"repos/{REPO}/issues/{num}/comments", "--paginate"):
            if c["user"]["login"] == "bradylangdale":
                lines.append(f"{num}:issue-comment:{c['id']}")
        if issue.get("pull_request"):
            for c in api(f"repos/{REPO}/pulls/{num}/comments", "--paginate"):
                if c["user"]["login"] == "bradylangdale":
                    lines.append(f"{num}:review-comment:{c['id']}")
            for r in api(f"repos/{REPO}/pulls/{num}/reviews", "--paginate"):
                if r["user"]["login"] == "bradylangdale" and r.get("body"):
                    lines.append(f"{num}:review:{r['id']}")
<<<<<<< HEAD
    # agent notifications (unread) — GitHub auto-subscribes the author,
    # so Brady comments / reviews on agent PRs show up here too.
    for n in api("notifications?unread=true", "--paginate"):
        if n.get("unread"):
            lines.append(f"notif:{n['id']}:{n['reason']}:{n['subject']['type']}")
=======
>>>>>>> f4db457 (feat(watch): 1-min monitor-gated poll + instant 👀 ping on comment)
    for line in sorted(lines):
        print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
