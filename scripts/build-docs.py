#!/usr/bin/env python3
"""Render docs/*.md + README.md to a static _site/ for GitHub Pages.

Stdlib only. Usage:
    python3 scripts/build-docs.py [--out _site] [--check]
--check renders to a temp dir and only validates; used by CI.
"""
import argparse, html, json, os, re, shutil, subprocess, sys, tempfile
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

# Nav-only pages generated from source (no hand-edited .md to drift): the
# demo index and the API reference, both built by main() below.
EXTRA_NAV = [("demos.html", "Demos"), ("api.html", "API reference")]

# (source file, destination under _site/demos/, title, description, issue)
# Demos are self-contained pages (only pyodide.html fetches its runtime from
# CDN), so they can be copied verbatim and run straight from the site.
DEMOS = [
    ("apps/web/demo.html", "demos/smoke/index.html",
     "M1 smoke demo", "PBR box + glTF quad, orbit camera, forward+, HDR env — the #46 product-verification page.", "#46"),
    ("spikes/m0/index.html", "demos/m0/capabilities.html",
     "M0 capabilities", "WebGPU/WebGL2, compute, HDR and MSAA detection.", "#2"),
    ("spikes/m0/triangle.html", "demos/m0/triangle.html",
     "M0 triangle", "Same triangle via raw WebGPU and raw WebGL2.", "#3"),
    ("spikes/m0/pyodide.html", "demos/m0/pyodide.html",
     "M0 Pyodide", "Real CPython in a Web Worker — the Python scripting proof.", "#4"),
    ("spikes/m0/perf.html", "demos/m0/perf.html",
     "M0 frame-time harness", "fps, p50/p95/max frame time and JS heap.", "#5"),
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


EXPORT_RE = re.compile(
    r"^export\s+(?:declare\s+)?(?:abstract\s+)?(interface|type|class|function|const|let|var|enum|namespace)\s+([A-Za-z_$][\w$]*)"
)


def parse_api(root: Path = ROOT):
    """Scan packages/*/src/*.ts (non-test) for top-level exports.

    Returns [(package, rel_path, [(kind, name, first_line, jsdoc_summary)])].
    Stdlib-only and deliberately shallow: it lists the public surface and
    keeps the first JSDoc line as a summary; signatures stay in the source.
    """
    out = []
    for pkg_dir in sorted((root / "packages").glob("*")):
        src = pkg_dir / "src"
        if not src.is_dir():
            continue
        for f in sorted(src.glob("*.ts")):
            if f.name.endswith(".test.ts") or f.name == "raw.d.ts":
                continue
            lines = f.read_text().splitlines()
            entries = []
            for i, line in enumerate(lines):
                m = EXPORT_RE.match(line)
                if m:
                    summary = ""
                    j = i - 1
                    if j >= 0 and lines[j].strip().startswith("/**"):
                        # single-line JSDoc summary directly above the export
                        txt = re.sub(r"^/\*\*\s*|\s*\*/$", "", lines[j].strip())
                        summary = txt.strip()
                    entries.append((m.group(1), m.group(2),
                                    line.strip(), summary))
                elif line.strip().startswith("export * from"):
                    entries.append(("re-export", line.strip(),
                                    line.strip(), ""))
            if entries:
                out.append((pkg_dir.name, str(f.relative_to(root)), entries))
    return out


def render_api(packages) -> str:
    total = sum(len(e) for _, _, e in packages)
    parts = [f"<h1>API reference</h1>",
             f"<p>Generated from <code>packages/*/src/*.ts</code> by "
             f"<code>scripts/build-docs.py</code> in CI — {total} exports "
             f"across {len(packages)} files. The list is the public surface "
             f"only; full signatures and types live in the linked source.</p>"]
    for pkg, rel, entries in packages:
        anchor = rel.replace("/", "-").replace(".", "-")
        parts.append(f'<h2 id="{anchor}">{html.escape(pkg)} — '
                     f'<code>{html.escape(rel)}</code></h2>')
        rows = []
        for kind, name, first, summary in entries:
            rows.append(
                f"<tr><td><code>{html.escape(name)}</code></td>"
                f"<td>{html.escape(kind)}</td>"
                f"<td>{html.escape(summary)}</td></tr>")
        parts.append("<table><thead><tr><th>Name</th><th>Kind</th>"
                     "<th>Summary</th></tr></thead><tbody>"
                     + "".join(rows) + "</tbody></table>")
    return "\n".join(parts)


def demo_card(dest: str, title: str, desc: str, issue: str) -> str:
    return (f'<article class="card"><h3>{html.escape(title)} '
            f'<span class="issue">{html.escape(issue)}</span></h3>'
            f"<p>{html.escape(desc)}</p>"
            f'<p><a href="{dest}">Open demo →</a></p></article>')


def render_demos() -> str:
    cards = "\n".join(demo_card(d, t, desc, iss)
                      for _, d, t, desc, iss in DEMOS)
    return (f"<h1>Demos</h1><p>Every demo below runs from this site — the "
            f"same pages used for product verification. The M1 smoke demo "
            f"publishes <code>window.__lumen*</code> counters and a final "
            f"<code>DEMO_JSON</code>/<code>PERF_JSON</code> line; the M0 "
            f"spikes publish their <code>*_JSON</code> contract the same way.</p>"
            f'<div class="cards">{cards}</div>')


def homepage_hero() -> str:
    cards = "\n".join(demo_card(d, t, desc, iss)
                      for _, d, t, desc, iss in DEMOS)
    return ('<section class="hero"><h1>Lumen Engine</h1>'
            "<p>Cross-platform 3D: WebGPU primary / WebGL2 fallback, PBR "
            "with tiered global illumination, rigid-body physics, and a "
            "real Python interpreter for runtime scripting — one codebase "
            "for web, desktop, and mobile.</p>"
            '<p><a class="btn" href="demos.html">Run the demos</a> '
            '<a class="btn" href="api.html">API reference</a> '
            '<a class="btn" href="roadmap.html">Roadmap</a></p></section>'
            f'<section class="cards-wrap"><h2>Live demos</h2>'
            f'<div class="cards">{cards}</div></section><hr>')


def validate_site(out: Path) -> list[str]:
    errors = []
    for rel, _ in NAV:
        if not (out / f"{slug(rel)}.html").is_file():
            errors.append(f"missing page: {slug(rel)}.html")
    for name, _ in EXTRA_NAV:
        if not (out / name).is_file():
            errors.append(f"missing generated page: {name}")
    for _, dest, *_ in DEMOS:
        if not (out / dest).is_file():
            errors.append(f"missing demo: {dest}")
    index = (out / "index.html").read_text() if (out / "index.html").is_file() else ""
    if 'href="demos/smoke/index.html"' not in index:
        errors.append("homepage does not link the smoke demo")
    api = (out / "api.html").read_text() if (out / "api.html").is_file() else ""
    if "ENGINE_VERSION" not in api:
        errors.append("api.html does not contain ENGINE_VERSION")
    return errors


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
.hero{{padding:2.5rem 1.5rem 2rem;background:linear-gradient(135deg,#0d1117,#1c3a5c);border-radius:12px;margin-bottom:1.5rem}}
.hero h1{{font-size:2.6rem;margin:0 0 .5rem}}.hero p{{max-width:60ch}}
.btn{{display:inline-block;padding:.5rem 1rem;border:1px solid #58a6ff;border-radius:8px;color:inherit;text-decoration:none;margin-right:.5rem}}
.btn:hover{{background:#58a6ff;color:#0d1117}}
.cards{{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:1rem;margin:1rem 0}}
.card{{border:1px solid #444;border-radius:10px;padding:1rem;background:#161b22}}
.card h3{{margin-top:0}}.card .issue{{color:#58a6ff;font-size:.85em}}
.card a{{color:#58a6ff}}
@media(prefers-color-scheme:light){{body{{background:#fff;color:#111}}nav{{border-bottom-color:#ccc}}pre{{background:#f4f4f4;color:#111}}code{{background:#eee}}th,td{{border-color:#ccc}}footer{{border-top-color:#ccc;color:#666}}blockquote{{border-left-color:#999;color:#555}}.hero{{background:linear-gradient(135deg,#f0f4f8,#cfe3f5)}}.card{{background:#f6f8fa;border-color:#ccc}}.btn{{border-color:#0969da}}.card .issue,.card a{{color:#0969da}}}}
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
    nav_items = NAV[:1] + EXTRA_NAV + NAV[1:]
    nav = "".join(f'<a href="{slug(r) if r.endswith(".md") else r}">{label}</a>'
                  for r, label in nav_items)
    for rel, _ in NAV:
        src = ROOT / rel
        if not src.exists():
            print(f"missing: {rel}", file=sys.stderr); return 1
        body = render(src.read_text())
        if rel == "README.md":
            body = homepage_hero() + body
        page = TEMPLATE.format(title=Path(rel).stem, nav=nav, body=body, stamp=stamp())
        (out / f"{slug(rel)}.html").write_text(page)
    # Generated pages: demo index + API reference scanned from source.
    for name, body in (("demos.html", render_demos()),
                       ("api.html", render_api(parse_api()))):
        page = TEMPLATE.format(title=name[:-5].title(), nav=nav, body=body,
                               stamp=stamp())
        (out / name).write_text(page)
    # Copy the demo pages verbatim into _site/demos/ so they run from the site.
    for src_rel, dest, *_ in DEMOS:
        src = ROOT / src_rel
        if not src.is_file():
            print(f"missing demo: {src_rel}", file=sys.stderr); return 1
        target = out / dest
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)
    errors = validate_site(out)
    if errors:
        for e in errors:
            print(f"validate: {e}", file=sys.stderr)
        return 1
    (out / "site.json").write_text(json.dumps({
        "commit": os.environ.get("GITHUB_SHA", "local"),
        "ref": os.environ.get("GITHUB_REF", "local"),
        "builtAt": datetime.now(timezone.utc).isoformat(),
        "runId": os.environ.get("GITHUB_RUN_ID", "local"),
    }, indent=2))
    print(f"built {len(NAV)} pages + {len(EXTRA_NAV)} generated + "
          f"{len(DEMOS)} demos -> {out}" + (" (check)" if args.check else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
