/**
 * Main-pass draw counting for the `__lumen` debug contract (#87).
 *
 * `drawElements` takes an index count, so triangles = count / 3.
 * Only main-pass draws count; shadow/depth-pre-pass draws are a
 * separate list and must never leak into the published numbers.
 * Mirrors the inline counter in `apps/web/demo.html` (which
 * duplicates the renderer in raw WebGL2 and cannot import this).
 */

/** A single indexed draw: `count` is the index count passed to drawElements. */
export interface IndexedDraw {
  /** Index count; must be a multiple of 3 (indices are triangles*3). */
  count: number;
}

/** Published main-pass counters. */
export interface MainPassCounts {
  /** Number of main-pass draw calls. */
  drawCalls: number;
  /** Total main-pass triangles (sum of index counts / 3). */
  triangles: number;
}

function assertTriples(draws: readonly IndexedDraw[], pass: string): void {
  for (const draw of draws) {
    if (!Number.isInteger(draw.count) || draw.count % 3 !== 0) {
      throw new Error(
        `${pass} draw has index count ${draw.count}, not a multiple of 3`,
      );
    }
  }
}

/**
 * Count main-pass draws only. Shadow-pass draws are validated for
 * the same multiple-of-3 invariant but excluded from the totals —
 * the shadow pass re-draws geometry for depth only.
 */
export function countMainPass(
  main: readonly IndexedDraw[],
  shadow: readonly IndexedDraw[] = [],
): MainPassCounts {
  assertTriples(main, "main-pass");
  assertTriples(shadow, "shadow-pass");
  return {
    drawCalls: main.length,
    triangles: main.reduce((sum, draw) => sum + draw.count / 3, 0),
  };
}
