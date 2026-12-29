/**
 * Warm Steel motion helpers — dependency-free ESM.
 *
 * Extracted from the Fleet redesign E5 engine:
 *   projects/home-monitoring/fleet-redesign/scripts/e5-engine.mjs (ease, settle, theme, reveal)
 *   projects/home-monitoring/fleet-redesign/e5-motion-spec.md (§1 tokens/rules, §7 chrome, §10 reduced motion)
 *
 * One easing curve everywhere: cubic-bezier(.22,.61,.36,1). The CSS twin is
 * `var(--e)` in tokens.css. JS solves it by bisection on x(s), exactly as
 * e5-engine.mjs does, so CSS and SVG motion feel identical.
 *
 * No layout animation, no spring/overshoot, no dependencies.
 */

/** Cubic-bezier control points used by CSS `--e`. */
export const EASE = Object.freeze([0.22, 0.61, 0.36, 1]);

/** Durations in ms (seconds * 1000 for e5.mjs MOTION; orbit/flow are in spec units). */
export const MOTION = Object.freeze({
  ui: 160,
  panel: 240,
  tIn: 420,
  tOut: 220,
  tRoute: 460,
  annOut: 120,
  reveal: 1200,
  flow: 2.6, // px/s dash travel
  orbit: 240000, // ms per rigid revolution
});

/**
 * Evaluate cubic-bezier(.22,.61,.36,1) at time t (0..1).
 * Bisection on x(s) (10 iterations), matching e5-engine.mjs `ease`.
 */
export function ease(t) {
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  let lo = 0;
  let hi = 1;
  let s = t;
  for (let i = 0; i < 10; i++) {
    s = (lo + hi) / 2;
    const x =
      3 * (1 - s) * (1 - s) * s * 0.22 +
      3 * (1 - s) * s * s * 0.36 +
      s * s * s;
    if (x < t) lo = s;
    else hi = s;
  }
  return (
    3 * (1 - s) * (1 - s) * s * 0.61 +
    3 * (1 - s) * s * s +
    s * s * s
  );
}

/** True when the OS asks for reduced motion (or matchMedia is unavailable). */
export function prefersReducedMotion() {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Watch `prefers-reduced-motion` changes. Returns an unsubscribe function.
 * Calls `cb(matches)` when the preference flips.
 */
export function watchReducedMotion(cb) {
  if (typeof matchMedia !== "function") return () => {};
  const mq = matchMedia("(prefers-reduced-motion: reduce)");
  const handler = () => cb(mq.matches);
  if (mq.addEventListener) mq.addEventListener("change", handler);
  else if (mq.addListener) mq.addListener(handler);
  return () => {
    if (mq.removeEventListener) mq.removeEventListener("change", handler);
    else if (mq.removeListener) mq.removeListener(handler);
  };
}

/**
 * Replay the class-based first-load reveal (`.intro` on `root`, ~1.2 s).
 * No-op under reduced motion. Returns true if the reveal ran.
 */
export function playReveal(
  root = document.documentElement,
  { duration = MOTION.reveal, onDone } = {},
) {
  if (prefersReducedMotion()) {
    onDone?.();
    return false;
  }
  root.classList.remove("intro");
  // Force a reflow so the animation restarts even on back-to-back calls.
  void root.offsetWidth;
  root.classList.add("intro");
  setTimeout(() => {
    root.classList.remove("intro");
    onDone?.();
  }, duration);
  return true;
}

/**
 * Settle a pending request row: fade/slide it out (`.go`, 200 ms CSS) then
 * remove it and optionally hand off to the caller to insert a history row.
 *
 *   await settleRow(row, "approved", {
 *     onSettled: (state) => insertHistoryRow(state),
 *   });
 *
 * Reduced motion: removes and calls `onSettled` in the same frame.
 */
export function settleRow(
  row,
  state,
  { delay = 230, onSettled, remove = true } = {},
) {
  if (!row) {
    onSettled?.(state);
    return Promise.resolve();
  }
  row.dataset.state = state;
  if (prefersReducedMotion()) {
    if (remove) row.remove();
    onSettled?.(state);
    return Promise.resolve();
  }
  row.classList.add("go");
  return new Promise((resolve) => {
    setTimeout(() => {
      if (remove) row.remove();
      onSettled?.(state);
      resolve();
    }, delay);
  });
}

/**
 * Crossfade theme-dependent colors: add `.theming` on `root`, apply the theme
 * change, then remove the class after `duration` (240 ms).
 * Reduced motion: applies immediately with no crossfade.
 */
export function crossfadeTheme(
  apply,
  { root = document.documentElement, duration = MOTION.panel } = {},
) {
  if (prefersReducedMotion()) {
    apply?.();
    return;
  }
  root.classList.add("theming");
  apply?.();
  setTimeout(() => root.classList.remove("theming"), duration);
}

/**
 * Draw a `pathLength="1"` SVG path on by animating `stroke-dashoffset`
 * 1 -> 0 over `ms` with the shared curve. Resolves when complete.
 * Reduced motion: sets the final state immediately.
 */
export function drawOn(path, ms = MOTION.tIn, { easing = ease } = {}) {
  if (!path) return Promise.resolve();
  if (!path.getAttribute("pathLength")) path.setAttribute("pathLength", "1");
  path.setAttribute("stroke-dasharray", "1");
  if (prefersReducedMotion() || ms <= 0) {
    path.setAttribute("stroke-dashoffset", "0");
    return Promise.resolve();
  }
  const start = performance.now();
  path.setAttribute("stroke-dashoffset", "1");
  return new Promise((resolve) => {
    const tick = (now) => {
      const t = Math.min(1, (now - start) / ms);
      path.setAttribute("stroke-dashoffset", (1 - easing(t)).toFixed(3));
      if (t < 1) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
}
