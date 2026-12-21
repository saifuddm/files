import { useEffect, useRef, type DependencyList } from "react";
import { animate, createScope, stagger, type FunctionValue } from "animejs";

/**
 * Runs `play(root)` in an anime.js scope on the element the returned ref is attached to, when it
 * mounts and whenever `deps` change. The scope reverts every animation it created on the next run
 * and on unmount, and `play` is skipped when the system asks for reduced motion.
 */
export function useAnimation<T extends Element>(play: (root: T) => void, deps: DependencyList) {
  const root = useRef<T>(null);
  const playRef = useRef(play);
  playRef.current = play;
  useEffect(() => {
    const scope = createScope({ root: root as { current: HTMLElement | SVGElement | null }, mediaQueries: { reduce: "(prefers-reduced-motion: reduce)" } }).add((self) => {
      if (root.current && !self?.matches.reduce) playRef.current(root.current);
    });
    return () => scope.revert();
  }, deps); // The caller names what replays the animation.
  return root;
}

/** Stagger that stops growing after `cap` items, so a long list doesn't keep its tail waiting. */
const cappedStagger =
  (step: number, cap = 12): FunctionValue<number> =>
  (_, index = 0) =>
    Math.min(index, cap) * step;

/** Rows a list pane can show at once: rows below them are not seen arriving, so they don't animate. */
const ROWS_ON_SCREEN = 40;

/** Rows of a list slide in one after another. */
export const enterRows = (root: Element) =>
  animate([...root.children].slice(0, ROWS_ON_SCREEN), { opacity: { from: 0 }, x: { from: -8 }, duration: 320, delay: cappedStagger(22), ease: "outCubic" });

/**
 * A detail pane rises in by section; bars marked `data-grow` grow from their start and marks
 * marked `data-pop` pop in, so the numbers read as they arrive.
 */
export function enterDetail(root: Element) {
  animate(root.children, { opacity: { from: 0 }, y: { from: 8 }, duration: 360, delay: cappedStagger(40, 8), ease: "outCubic" });
  const bars = root.querySelectorAll("[data-grow]");
  if (bars.length > 0) animate(bars, { scaleX: { from: 0 }, duration: 700, delay: stagger(35, { start: 150 }), ease: "outExpo" });
  const marks = root.querySelectorAll("[data-pop]");
  if (marks.length > 0) animate(marks, { scale: { from: 0 }, duration: 420, delay: stagger(18, { start: 200 }), ease: "outBack(2)" });
}

/** A number that changed gives a small hop. */
export const bump = (root: Element) => animate(root, { scale: [1, 1.35, 1], duration: 380, ease: "outQuad" });
