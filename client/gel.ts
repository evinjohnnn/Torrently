// The phone dock's Home button handles like a drop of gel: a press swells
// it, a held pull drags it a little way (stretching along the pull and
// thinning across it), and letting go swings it back past rest and settles.
// Styles are written straight to the element, so a press never re-renders.
import type { PointerEvent as ReactPointerEvent } from "react";

const REACH = 10; // px the button follows a pull, at most
const SWELL = 1.06;
const SETTLE = "transform 460ms cubic-bezier(0.34, 1.56, 0.64, 1)";
let held: { id: number; x: number; y: number } | null = null;

const active = () =>
  matchMedia("(max-width: 760px)").matches &&
  !matchMedia("(prefers-reduced-motion: reduce)").matches;

function down(event: ReactPointerEvent<HTMLElement>) {
  if (!active() || held) return;
  const el = event.currentTarget;
  el.setPointerCapture(event.pointerId);
  held = { id: event.pointerId, x: event.clientX, y: event.clientY };
  el.style.transition = "transform 160ms cubic-bezier(0.23, 1, 0.32, 1)";
  el.style.transform = `scale(${SWELL})`;
}

function move(event: ReactPointerEvent<HTMLElement>) {
  if (!held || event.pointerId !== held.id) return;
  const el = event.currentTarget;
  // a soft rubber band: it follows freely at first, then less and less
  const dx = REACH * Math.tanh((event.clientX - held.x) / (REACH * 2));
  const dy = REACH * Math.tanh((event.clientY - held.y) / (REACH * 2));
  const pull = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);
  el.style.transition = "none";
  el.style.transform =
    `translate(${dx}px, ${dy}px) rotate(${angle}rad) ` +
    `scale(${SWELL + pull * 0.012}, ${SWELL - pull * 0.008}) rotate(${-angle}rad)`;
}

function up(event: ReactPointerEvent<HTMLElement>) {
  if (!held || event.pointerId !== held.id) return;
  held = null;
  const el = event.currentTarget;
  el.style.transition = SETTLE;
  el.style.transform = "";
  el.addEventListener(
    "transitionend",
    () => {
      if (!held) el.style.transition = "";
    },
    { once: true },
  );
}

export const gel = {
  onPointerDown: down,
  onPointerMove: move,
  onPointerUp: up,
  onPointerCancel: up,
};
