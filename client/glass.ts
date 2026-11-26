// Expo's GlassView, for the web: the magnet field bends the poster wall
// drifting beneath it. The fill, sheen and rim of every glass surface are
// CSS (style.css, "Liquid glass"); this adds the refraction, which only
// Chromium can run as a backdrop-filter. Elsewhere, or when transparency is
// turned down, the CSS frost stands alone.
import { buildMaps, filterMarkup, supportsRefraction } from "./LiquidGlass";

const styles = {
  regular: { bezel: 18, refraction: 16, blur: 6 },
};
// ponytail: refraction costs a frame budget per surface (about 3x the frame
// time of blur with the panels, buttons and top bar refracting too), so only
// the one glass that floats over moving content gets it. The panels sit on
// a still wash, where bending shows nothing.
const surfaces: Array<[string, keyof typeof styles]> = [
  [".app-shell .magnet-field", "regular"],
];

function start() {
  const defs = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  defs.setAttribute("width", "0");
  defs.setAttribute("height", "0");
  defs.setAttribute("aria-hidden", "true");
  defs.style.position = "absolute";
  document.body.append(defs);

  // one filter per style and size: same-sized pills share theirs
  const filters = new Map<string, Element>();
  const glassed = new Map<HTMLElement, string>();
  const sizes = new ResizeObserver(schedule);
  let timer = 0;

  function apply(element: HTMLElement, style: keyof typeof styles) {
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    if (width < 4 || height < 4) return;
    const radius = Math.min(
      parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0,
      width / 2,
      height / 2,
    );
    const key = `glass-${style}-${width}x${height}x${Math.round(radius)}`;
    if (!filters.has(key)) {
      const { bezel, refraction, blur } = styles[style];
      const maps = buildMaps(width, height, radius, bezel, refraction);
      defs.insertAdjacentHTML(
        "beforeend",
        filterMarkup(key, maps, blur, 2 * refraction, 0.05),
      );
      filters.set(key, defs.lastElementChild!);
    }
    if (glassed.get(element) === key) return;
    glassed.set(element, key);
    // important, so a surface's own backdrop-filter rule cannot undo it
    element.style.setProperty("backdrop-filter", `url(#${key})`, "important");
  }

  function sync() {
    const live = new Set<HTMLElement>();
    for (const [selector, style] of surfaces) {
      for (const element of document.querySelectorAll<HTMLElement>(selector)) {
        if (live.has(element)) continue;
        live.add(element);
        if (!glassed.has(element)) sizes.observe(element);
        apply(element, style);
      }
    }
    for (const element of glassed.keys()) {
      if (live.has(element)) continue;
      sizes.unobserve(element);
      element.style.removeProperty("backdrop-filter");
      glassed.delete(element);
    }
    const used = new Set(glassed.values());
    for (const [key, filter] of filters) {
      if (used.has(key)) continue;
      filter.remove();
      filters.delete(key);
    }
  }

  // ponytail: rescans the page after each burst of DOM changes; fine at this
  // app's size, scope the observer to .app-shell if it ever shows in a profile
  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(sync, 120);
  }
  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    subtree: true,
  });
  schedule();
}

if (
  supportsRefraction() &&
  !matchMedia("(prefers-reduced-transparency: reduce)").matches
) {
  start();
}
