#!/usr/bin/env python3
"""Render docs/*.md + README.md to a static _site/ for GitHub Pages.

Stdlib only. Usage:
    python3 scripts/build-docs.py [--out _site] [--check]
--check renders to a temp dir and only validates; used by CI.
"""
import argparse, html, json, os, re, subprocess, sys, tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

NAV = [
    ("README.md", "Home"), ("docs/SCOPE.md", "Scope"),
    ("docs/ARCHITECTURE.md", "Architecture"), ("docs/DECISIONS.md", "Decisions"),
    ("docs/ROADMAP.md", "Roadmap"), ("docs/PROJECT-MANAGEMENT.md", "Project management"),
    ("docs/GITHUB-SETUP.md", "GitHub setup"), ("docs/CI-CD.md", "CI/CD & Pages"),
    ("docs/AGENTS.md", "Two-agent workflow"),
    ("docs/M0-PRIOR-ART.md", "M0 prior art"),
    ("docs/M1-CORE-SCOPE.md", "M1 core scope"),
    ("docs/PLANNING.md", "Planning"),
]


def slug(rel: str) -> str:
    return "index" if rel == "README.md" else Path(rel).stem.lower()


def rewrite_link(url: str) -> str:
    """docs/X.md -> x.html; README.md -> index.html; keep external as-is."""
    if url.startswith(("http://", "https://", "#", "mailto:")):
        return url
    path, _, frag = url.partition("#")
    if path.endswith(".md"):
        target = "index.html" if Path(path).name == "README.md" else Path(path).stem.lower() + ".html"
        return target + (f"#{frag}" if frag else "")
    return url


def inline(text: str) -> str:
    text = html.escape(text)
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<em>\1</em>", text)
    text = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", lambda m: f'<a href="{rewrite_link(html.unescape(m.group(2)))}">{m.group(1)}</a>', text)
    return text


def render_table(lines):
    header = [c.strip() for c in lines[0].strip("|").split("|")]
    body = []
    for row in lines[2:]:
        cells = [c.strip() for c in row.strip("|").split("|")]
        body.append(f"<tr>{''.join(f'<td>{inline(c)}</td>' for c in cells)}</tr>")
    head = "".join(f"<th>{inline(c)}</th>" for c in header)
    return f"<table><thead><tr>{head}</tr></thead><tbody>{''.join(body)}</tbody></table>"


def render(md: str) -> str:
    out, para, lst, in_code = [], [], None, False
    code = []
    lines = md.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("```"):
            if not in_code:
                in_code, code = True, []
            else:
                out.append(f"<pre><code>{html.escape(chr(10).join(code))}</code></pre>")
                in_code = False
            i += 1; continue
        if in_code:
            code.append(line); i += 1; continue
        if line.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:|-]+\|$", lines[i + 1].strip()):
            tbl = []
            while i < len(lines) and lines[i].startswith("|"):
                tbl.append(lines[i]); i += 1
            out.append(render_table(tbl)); continue
        m = re.match(r"^(#{1,6})\s+(.*)$", line)
        if m:
            level, title = len(m.group(1)), m.group(2).strip()
            out.append(f"<h{level}>{inline(title)}</h{level}>"); i += 1; continue
        if line.startswith("> "):
            out.append(f"<blockquote>{inline(line[2:].strip())}</blockquote>"); i += 1; continue
        if re.match(r"^(\s*)([-*+]|\d+\.)\s+", line):
            if lst is None:
                lst = "ul" if line.lstrip()[0] in "-*+" else "ol"
                out.append(f"<{lst}>")
            item = re.sub(r"^\s*([-*+]|\d+\.)\s+", "", line).strip()
            item = re.sub(r"^\[[ xX]\]\s*", lambda m: "☑ " if m.group(0).strip() in ("[x]", "[X]") else "☐ ", item)
            out.append(f"<li>{inline(item)}</li>"); i += 1; continue
        if lst:
            out.append(f"</{lst}>"); lst = None
        if line.strip() == "":
            i += 1; continue
        para.append(line); i += 1
        if i == len(lines) or lines[i].strip() == "":
            out.append(f"<p>{inline(' '.join(para))}</p>"); para = []
    if in_code:
        raise ValueError("unclosed code fence")
    if lst:
        out.append(f"</{lst}>")
    return "\n".join(out)


TEMPLATE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} — Lumen Engine</title>
<style>
body{{font:16px/1.6 system-ui,sans-serif;max-width:880px;margin:0 auto;padding:1rem 1.5rem;background:#0d1117;color:#e6edf3}}
nav{{display:flex;flex-wrap:wrap;gap:.5rem 1rem;border-bottom:1px solid #444;padding-bottom:.6rem}}
nav a{{color:inherit}}pre{{background:#161b22;color:#e6edf3;padding:1rem;overflow:auto;border-radius:6px}}
code{{background:#222;padding:.1em .3em;border-radius:3px}}pre code{{background:none;padding:0}}
table{{border-collapse:collapse}}th,td{{border:1px solid #666;padding:.4rem .7rem;text-align:left}}
footer{{margin-top:2rem;border-top:1px solid #444;padding-top:.8rem;color:#888;font-size:.9rem}}
blockquote{{border-left:3px solid #888;margin-left:0;padding-left:1rem;color:#aaa}}
@media(prefers-color-scheme:light){{body{{background:#fff;color:#111}}nav{{border-bottom-color:#ccc}}pre{{background:#f4f4f4;color:#111}}code{{background:#eee}}th,td{{border-color:#ccc}}footer{{border-top-color:#ccc;color:#666}}blockquote{{border-left-color:#999;color:#555}}}}
</style></head><body>
<nav>{nav}</nav><main>{body}</main>
<footer>{stamp}</footer></body></html>"""


def stamp() -> str:
    sha = os.environ.get("GITHUB_SHA", "")
    if not sha:
        try:
            sha = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT,
                                 capture_output=True, text=True).stdout.strip()
        except Exception:
            sha = "unknown"
    return (f"Lumen Engine docs · commit <code>{html.escape(sha)}</code> · "
            f"built {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')} · "
            f"run {html.escape(os.environ.get('GITHUB_RUN_ID', 'local'))}")


def main() -> int:
    ap = argparse.ArgumentParser(); ap.add_argument("--out", default=str(ROOT / "_site"))
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    out = Path(tempfile.mkdtemp()) if args.check else Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    nav = "".join(f'<a href="{slug(r)}.html">{label}</a>' for r, label in NAV)
    for rel, _ in NAV:
        src = ROOT / rel
        if not src.exists():
            print(f"missing: {rel}", file=sys.stderr); return 1
        body = render(src.read_text())
        page = TEMPLATE.format(title=Path(rel).stem, nav=nav, body=body, stamp=stamp())
        (out / f"{slug(rel)}.html").write_text(page)
    (out / "site.json").write_text(json.dumps({
        "commit": os.environ.get("GITHUB_SHA", "local"),
        "ref": os.environ.get("GITHUB_REF", "local"),
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "runId": os.environ.get("GITHUB_RUN_ID", "local"),
    }, indent=2))
    print(f"built {len(NAV)} pages -> {out}" + (" (check)" if args.check else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
