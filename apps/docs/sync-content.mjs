#!/usr/bin/env node
/**
 * Sync docs/*.md + README.md into apps/docs/src/content/docs/ for Starlight.
 *
 * - docs/<NAME>.md  -> <lowercase-stem>.md (same flat dir, relative links)
 * - README.md       -> index.md with Starlight splash hero frontmatter
 * - apps/docs/demos.md -> demos.md (hand-written, copied verbatim)
 *
 * Generated files are gitignored; `prebuild` re-runs this before every
 * `astro build`, and starlight-typedoc regenerates reference/ during build.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const outDir = path.join(here, 'src/content/docs');

function rewriteLinks(md) {
  return md.replace(/\]\(([^)]+)\)/g, (_m, target) => {
    if (/^(https?:|mailto:|#)/.test(target)) return `](${target})`;
    const [p, ...frag] = target.split('#');
    if (!p.endsWith('.md')) return `](${target})`;
    // Route URL with the fixed Pages base (Astro does not rewrite .md links here).
    const base = path.basename(p).toLowerCase();
    const dest = base === 'readme.md' ? '/lumen-engine/' : `/lumen-engine/${base.replace(/\.md$/, '')}/`;
    return `](${dest}${frag.length ? '#' + frag.join('#') : ''})`;
  });
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const docsDir = path.join(root, 'docs');
for (const name of fs.readdirSync(docsDir)) {
  if (!name.endsWith('.md')) continue;
  const raw = fs.readFileSync(path.join(docsDir, name), 'utf8');
  const h1 = raw.match(/^#\s+(.+)$/m);
  const title = h1 ? h1[1].trim() : name.replace(/\.md$/, '');
  const body = rewriteLinks(raw);
  fs.writeFileSync(path.join(outDir, name.toLowerCase()), `---\ntitle: ${JSON.stringify(title)}\n---\n${body}`);
}

// Homepage: README.md -> splash index.md (hero carries the title; drop the H1).
let readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
readme = readme.replace(/^# .*\n+/, '');
const indexFrontmatter = `---
title: Lumen Engine
template: splash
hero:
  tagline: >-
    Cross-platform 3D: WebGPU primary / WebGL2 fallback, PBR with tiered
    global illumination, rigid-body physics, and a real Python interpreter
    for runtime scripting — one codebase for web, desktop, and mobile.
  actions:
    - text: Run the demos
      link: /lumen-engine/demos/
      icon: right-arrow
    - text: API reference
      link: /lumen-engine/reference/
      icon: rocket
      variant: secondary
---

`;
fs.writeFileSync(path.join(outDir, 'index.md'), indexFrontmatter + rewriteLinks(readme));

// Hand-written pages (links are relative to the /demos/ route).
fs.copyFileSync(path.join(here, 'demos.md'), path.join(outDir, 'demos.md'));
fs.copyFileSync(path.join(here, 'reference.md'), path.join(outDir, 'reference.md'));

console.log(`synced docs -> ${outDir}`);
