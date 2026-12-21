import type { ReactNode } from "react";
import { animate, createTimeline, stagger, svg, utils } from "animejs";
import type { SweepState } from "./live.tsx";
import { useAnimation } from "./motion.ts";

/**
 * Trip, Tripup's mascot: a small orange critter drawn in SVG whose parts carry `data-part` names,
 * animated per state with anime.js. Decorative: the text next to it says what is going on.
 */
export type MascotState =
  /** Watching for new sessions. */
  | "idle"
  /** Reading session files: flips through a book of pages. */
  | "reading"
  /** Detecting trip-ups: looks things over with a magnifying glass. */
  | "analysing"
  /** Writing a fix: scribbles on a notepad. */
  | "processing"
  /** Nothing to fix, or a fix that works: jumps with confetti. */
  | "happy"
  /** Something failed: tripped over, seeing stars. */
  | "tripped";

/** Trip during a sweep: flips through files while they are read, then analyses while detection runs. */
export function sweepMascot(sweep: SweepState): MascotState {
  if (!sweep.running) return sweep.error ? "tripped" : "idle";
  return sweep.total > 0 && sweep.done >= sweep.total ? "analysing" : "reading";
}

const BODY = "#ff8a4c";
const DARK = "#e8590c";
const BELLY = "#ffc29e";
const INK = "#2b2b30";
const BULB = "#ffd166";
const CHEEK = "#ff6b9a";
const PAPER = "#ffffff";
const LINE = "#c9c9cf";

export function Mascot({ state, size = 96, className }: { state: MascotState; size?: number; className?: string }) {
  const ref = useAnimation<SVGSVGElement>((root) => PLAY[state](root), [state]);
  return (
    <svg ref={ref} className={`mascot flex-none overflow-visible ${className ?? ""}`} viewBox="0 0 120 120" width={size} height={size} aria-hidden data-state={state}>
      <ellipse data-part="shadow" cx="60" cy="111" rx="24" ry="4" fill="#000" opacity="0.14" />
      <g data-part="char" data-origin="bottom" transform={state === "tripped" ? "rotate(-12 60 108)" : undefined}>
        <g data-part="antenna" data-origin="bottom">
          <path d="M60 38 Q56 28 62 19" stroke={DARK} strokeWidth="3" strokeLinecap="round" fill="none" />
          <circle data-part="bulb" cx="62" cy="16" r="5" fill={BULB} />
        </g>
        <ellipse data-part="foot" cx="47" cy="104" rx="9" ry="5.5" fill={DARK} />
        <ellipse data-part="foot" cx="73" cy="104" rx="9" ry="5.5" fill={DARK} />
        <Arms state={state} />
        <g data-part="body" data-origin="bottom">
          <path d="M60 36 C85 36 98 54 98 72 C98 93 82 104 60 104 C38 104 22 93 22 72 C22 54 35 36 60 36 Z" fill={BODY} />
          <ellipse cx="60" cy="86" rx="20" ry="12" fill={BELLY} />
          <ellipse cx="40" cy="48" rx="7" ry="4" fill="#fff" opacity="0.35" transform="rotate(-30 40 48)" />
        </g>
        <Face state={state} />
        <Prop state={state} />
      </g>
      <Extras state={state} />
    </svg>
  );
}

function Arms({ state }: { state: MascotState }) {
  const arm = { stroke: DARK, strokeWidth: 6, strokeLinecap: "round" as const, fill: "none" };
  if (state === "happy")
    return (
      <>
        <path data-part="arm-l" data-origin="bottom" d="M28 66 Q17 56 19 44" {...arm} />
        <path data-part="arm-r" data-origin="bottom" d="M92 66 Q103 56 101 44" {...arm} />
      </>
    );
  if (state === "tripped")
    return (
      <>
        <path data-part="arm-l" data-origin="right" d="M26 70 Q14 66 10 74" {...arm} />
        <path data-part="arm-r" data-origin="left" d="M94 70 Q106 66 110 74" {...arm} />
      </>
    );
  // Reading, analysing, and processing hold something in front; their hands are drawn with the prop.
  if (state !== "idle") return null;
  return (
    <>
      <path data-part="arm-l" data-origin="top" d="M26 76 Q17 82 20 91" {...arm} />
      <path data-part="arm-r" data-origin="top" d="M94 76 Q103 82 100 91" {...arm} />
    </>
  );
}

function Face({ state }: { state: MascotState }) {
  const eye = (cx: number) =>
    state === "happy" ? (
      <path key={cx} d={`M${cx - 6} 67 Q${cx} 58 ${cx + 6} 67`} stroke={INK} strokeWidth="3" strokeLinecap="round" fill="none" />
    ) : state === "tripped" ? (
      <path
        key={cx}
        data-part="swirl"
        d={`M${cx} 64 m-7 0 a7 7 0 1 0 14 0 a5 5 0 1 0 -10 0 a3 3 0 1 0 6 0`}
        stroke={INK}
        strokeWidth="2.2"
        strokeLinecap="round"
        fill="none"
      />
    ) : (
      <g key={cx} data-part="eye">
        <ellipse cx={cx} cy="64" rx="9.5" ry="11" fill="#fff" />
        <g data-part="pupil">
          <circle cx={cx + 0.5} cy="66" r="5.5" fill={INK} />
          <circle cx={cx + 3} cy="62.5" r="2" fill="#fff" />
        </g>
      </g>
    );
  const mouth: Record<MascotState, ReactNode> = {
    idle: <path d="M54 80 Q60 86 66 80" stroke={INK} strokeWidth="2.5" strokeLinecap="round" fill="none" />,
    reading: <ellipse data-part="mouth" cx="60" cy="82" rx="2.6" ry="3" fill={INK} />,
    analysing: <path d="M55 82 L65 81" stroke={INK} strokeWidth="2.5" strokeLinecap="round" fill="none" />,
    processing: (
      <>
        <path d="M54 80 Q60 84 66 80" stroke={INK} strokeWidth="2.5" strokeLinecap="round" fill="none" />
        <ellipse data-part="tongue" data-origin="top" cx="63.5" cy="84" rx="2.6" ry="3.2" fill={CHEEK} />
      </>
    ),
    happy: (
      <>
        <path d="M51 78 Q60 93 69 78 Z" fill={INK} />
        <ellipse cx="60" cy="86" rx="4.5" ry="2.6" fill={CHEEK} />
      </>
    ),
    tripped: <path d="M51 82 q2.25 -3 4.5 0 t4.5 0 t4.5 0 t4.5 0" stroke={INK} strokeWidth="2.2" strokeLinecap="round" fill="none" />,
  };
  return (
    <g data-part="face">
      {state === "analysing" && <path d="M39 50 Q46 45 54 49" stroke={INK} strokeWidth="2.5" strokeLinecap="round" fill="none" />}
      {eye(47)}
      {eye(73)}
      <ellipse cx="35" cy="79" rx="5.5" ry="3.2" fill={CHEEK} opacity="0.5" />
      <ellipse cx="85" cy="79" rx="5.5" ry="3.2" fill={CHEEK} opacity="0.5" />
      {mouth[state]}
    </g>
  );
}

function Prop({ state }: { state: MascotState }) {
  const hand = (cx: number, cy: number) => <circle cx={cx} cy={cy} r="5.5" fill={DARK} />;
  const lines = (x: number, y: number) =>
    [0, 4, 8, 12].map((dy) => <path key={dy} d={`M${x} ${y + dy} h${dy === 12 ? 9 : 15}`} stroke={LINE} strokeWidth="1.6" strokeLinecap="round" />);
  if (state === "reading")
    return (
      <g data-part="book">
        <rect x="33" y="88" width="54" height="21" rx="3" fill="#4f6bed" />
        <rect x="36" y="87" width="24" height="19" rx="1.5" fill={PAPER} />
        <rect x="60" y="87" width="24" height="19" rx="1.5" fill={PAPER} />
        {lines(40, 91)}
        {lines(64, 91)}
        {[0, 1, 2].map((i) => (
          <g key={i} data-part="page" data-origin="left">
            <rect x="60" y="87" width="24" height="19" rx="1.5" fill={PAPER} stroke={LINE} strokeWidth="0.6" />
            {lines(64, 91)}
          </g>
        ))}
        <path d="M60 87 v19" stroke={LINE} strokeWidth="1" />
        {hand(34, 98)}
        {hand(86, 98)}
      </g>
    );
  if (state === "analysing")
    return (
      <g transform="translate(73 64)">
        <g data-part="lens">
          <path d="M8 8 L19 19" stroke="#8a5a3c" strokeWidth="5" strokeLinecap="round" />
          <circle r="13" fill="#bfe3ff" opacity="0.45" />
          <circle r="13" fill="none" stroke="#55555c" strokeWidth="3.5" />
          <path d="M-7 -5 Q-4 -9 1 -9" stroke="#fff" strokeWidth="2" strokeLinecap="round" fill="none" />
          {hand(20, 20)}
        </g>
      </g>
    );
  if (state === "processing")
    return (
      <g data-part="pad">
        <rect x="34" y="91" width="48" height="20" rx="2.5" fill={PAPER} stroke={LINE} strokeWidth="0.8" />
        <rect x="34" y="91" width="48" height="3.5" rx="1.5" fill="#4f6bed" />
        <path data-part="scribble" d="M39 100 q3 -4 6 0 t6 0 t6 0 t6 0 t6 0" stroke="#4f6bed" strokeWidth="1.8" strokeLinecap="round" fill="none" />
        <path data-part="scribble" d="M39 106 q3 -4 6 0 t6 0 t6 0 t6 0" stroke="#4f6bed" strokeWidth="1.8" strokeLinecap="round" fill="none" />
        {hand(32, 102)}
        <g data-part="pencil">
          <g transform="translate(41 100) rotate(50)">
            <rect x="-2.5" y="-17" width="5" height="13" fill={BULB} />
            <rect x="-2.5" y="-21" width="5" height="4.5" rx="1" fill={CHEEK} />
            <path d="M-2.5 -4 L0 1 L2.5 -4 Z" fill="#f3d2b3" />
            <path d="M-0.9 -0.8 L0 1 L0.9 -0.8 Z" fill={INK} />
          </g>
          {hand(50, 94)}
        </g>
      </g>
    );
  return null;
}

/** Things around Trip rather than on it: thought dots, confetti, stars. */
function Extras({ state }: { state: MascotState }) {
  if (state === "processing")
    return (
      <g>
        {[
          [90, 34, 3],
          [98, 26, 4],
          [107, 16, 5],
        ].map(([cx, cy, r]) => (
          <circle key={cx} data-part="dot" cx={cx} cy={cy} r={r} fill={LINE} />
        ))}
      </g>
    );
  if (state === "happy")
    return (
      <g>
        {CONFETTI.map(([color, shape], i) =>
          shape === "dot" ? (
            <circle key={i} data-part="confetti" cx="60" cy="40" r="2.6" fill={color} />
          ) : (
            <rect key={i} data-part="confetti" x="58" y="38" width="4" height="7" rx="1" fill={color} />
          ),
        )}
      </g>
    );
  if (state === "tripped")
    return (
      <g>
        <path data-part="orbit" d="M30 26 a30 9 0 1 0 60 0 a30 9 0 1 0 -60 0" fill="none" stroke="none" />
        {[0, 1, 2].map((i) => (
          <path key={i} data-part="star" d="M0 -6 L1.8 -1.8 L6 0 L1.8 1.8 L0 6 L-1.8 1.8 L-6 0 L-1.8 -1.8 Z" fill={BULB} stroke={DARK} strokeWidth="0.8" />
        ))}
      </g>
    );
  return null;
}

const CONFETTI: Array<[string, "dot" | "bar"]> = [
  ["#4f6bed", "bar"],
  [BULB, "dot"],
  [CHEEK, "bar"],
  ["#32d74b", "dot"],
  ["#4f6bed", "dot"],
  [BULB, "bar"],
  [CHEEK, "dot"],
  ["#32d74b", "bar"],
  ["#4f6bed", "bar"],
  [CHEEK, "dot"],
];

const parts = (root: Element, name: string) => root.querySelectorAll(`[data-part="${name}"]`);

/** Blinks every few seconds, at a slightly random pace so it feels alive. */
const blink = (root: Element) => {
  const eyes = parts(root, "eye");
  if (eyes.length > 0) animate(eyes, { scaleY: [1, 0.1, 1], duration: 200, ease: "inOutSine", loop: true, loopDelay: utils.random(2600, 3800) });
};

const breathe = (root: Element, duration = 1800) =>
  animate(parts(root, "body"), { scaleY: [1, 1.035], scaleX: [1, 0.985], duration, ease: "inOutSine", loop: true, alternate: true });

const PLAY: Record<MascotState, (root: Element) => void> = {
  idle(root) {
    breathe(root);
    blink(root);
    animate(parts(root, "antenna"), { rotate: [-6, 6], duration: 1600, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "arm-l"), { rotate: [0, -8], duration: 1800, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "arm-r"), { rotate: [0, 8], duration: 1800, ease: "inOutSine", loop: true, alternate: true });
    // Now and then, a look around.
    createTimeline({ loop: true, loopDelay: 2400 })
      .add(parts(root, "pupil"), { x: 2.5, duration: 350, ease: "outQuad" })
      .add(parts(root, "pupil"), { x: -2.5, duration: 500, ease: "inOutQuad" }, "+=700")
      .add(parts(root, "pupil"), { x: 0, duration: 350, ease: "inQuad" }, "+=700");
  },

  reading(root) {
    breathe(root, 1400);
    blink(root);
    // Each page flips over the spine in turn, like thumbing through a stack of files.
    createTimeline({ loop: true, loopDelay: 300 })
      .add(parts(root, "page"), { scaleX: [1, -1], skewY: [0, -8, 0], duration: 520, ease: "inOutQuad", delay: stagger(260) })
      .add(parts(root, "page"), { opacity: [1, 0], duration: 160 }, "+=120")
      .set(parts(root, "page"), { scaleX: 1, opacity: 1 });
    // Eyes skim each line left to right.
    animate(parts(root, "pupil"), { x: [-2.5, 2.5], y: 2, duration: 700, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "antenna"), { rotate: [-10, 10], duration: 520, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "mouth"), { scaleY: [1, 0.5], duration: 260, ease: "inOutSine", loop: true, alternate: true });
  },

  analysing(root) {
    breathe(root, 2200);
    // The lens sweeps over things in a slow loop, and the eyes follow it.
    const sweep = { duration: 2600, ease: "inOutSine", loop: true } as const;
    animate(parts(root, "lens"), { x: [0, -24, -24, 0, 0], y: [0, -6, 10, 6, 0], rotate: [0, -10, 6, 0, 0], ...sweep });
    animate(parts(root, "pupil"), { x: [1, -2.5, -2.5, 1, 1], y: [0, -1.5, 2.5, 1.5, 0], ...sweep });
    animate(parts(root, "bulb"), { scale: [1, 1.35], opacity: [1, 0.55], duration: 520, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "char"), { rotate: [-2, 2], duration: 1300, ease: "inOutSine", loop: true, alternate: true });
  },

  processing(root) {
    breathe(root, 900);
    // Each line of the fix is written out, then the page clears and it starts again.
    const lines = svg.createDrawable(parts(root, "scribble"));
    createTimeline({ loop: true, loopDelay: 250 })
      .add(lines, { draw: ["0 0", "0 1"], duration: 900, ease: "inOutQuad", delay: stagger(950) })
      .add(lines, { opacity: [1, 0], duration: 200 }, "+=300")
      .set(lines, { opacity: 1, draw: "0 0" });
    animate(parts(root, "pencil"), { x: [0, 28, 0, 22, 0], y: [0, 0, 6, 6, 0], rotate: [0, 4, -4, 4, 0], duration: 2350, ease: "inOutSine", loop: true });
    animate(parts(root, "tongue"), { scaleY: [1, 1.3], x: [0, 1], duration: 300, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "dot"), { y: [0, -4], opacity: [0.35, 1], duration: 420, delay: stagger(140), ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "antenna"), { rotate: [-14, 14], duration: 300, ease: "inOutSine", loop: true, alternate: true });
  },

  happy(root) {
    // Squash, jump with a stretch, land, repeat.
    createTimeline({ loop: true, loopDelay: 500 })
      .add(parts(root, "char"), { scaleY: [1, 0.88], scaleX: [1, 1.08], duration: 160, ease: "outQuad" })
      .add(parts(root, "char"), { y: -18, scaleY: 1.08, scaleX: 0.95, duration: 300, ease: "outQuad" })
      .add(parts(root, "char"), { y: 0, scaleY: 1, scaleX: 1, duration: 300, ease: "inQuad" })
      .add(parts(root, "char"), { scaleY: [0.92, 1], scaleX: [1.05, 1], duration: 220, ease: "outBack(3)" });
    createTimeline({ loop: true, loopDelay: 500 })
      .add(parts(root, "shadow"), { scaleX: 0.6, opacity: 0.08, duration: 460, ease: "outQuad" }, 160)
      .add(parts(root, "shadow"), { scaleX: 1, opacity: 0.14, duration: 300, ease: "inQuad" });
    animate(parts(root, "arm-l"), { rotate: [-12, 12], duration: 240, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "arm-r"), { rotate: [12, -12], duration: 240, ease: "inOutSine", loop: true, alternate: true });
    // Confetti bursts out from above the head and drifts down.
    animate(parts(root, "confetti"), {
      x: () => utils.random(-28, 28),
      y: [{ to: () => utils.random(-26, -10), duration: 500, ease: "outCubic" }, { to: () => utils.random(24, 44), duration: 900, ease: "inQuad" }],
      rotate: () => utils.random(-360, 360),
      opacity: [{ to: 1, duration: 100 }, { to: 1, duration: 1000 }, { to: 0, duration: 300 }],
      duration: 1400,
      delay: stagger(30),
      loop: true,
      loopDelay: 380,
    });
  },

  tripped(root) {
    // Wobbles where it fell, eyes spinning, stars circling its head.
    animate(parts(root, "char"), { rotate: [-16, -8], duration: 900, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "swirl"), { rotate: 360, duration: 1400, ease: "linear", loop: true });
    animate(parts(root, "arm-l"), { rotate: [-10, 10], duration: 450, ease: "inOutSine", loop: true, alternate: true });
    animate(parts(root, "arm-r"), { rotate: [10, -10], duration: 450, ease: "inOutSine", loop: true, alternate: true });
    const orbit = parts(root, "orbit")[0];
    if (!orbit) return;
    parts(root, "star").forEach((star, i) => {
      const { translateX, translateY } = svg.createMotionPath(orbit);
      animate(star, { translateX, translateY, rotate: 360, duration: 1800, ease: "linear", loop: true }).seek(i * 600);
    });
  },
};
