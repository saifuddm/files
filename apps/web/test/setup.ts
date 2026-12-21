// Browser APIs jsdom lacks. cmdk measures its list and scrolls the selected item into view.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= function () {};
// anime.js scopes read media queries; tests run as if the system asked for reduced motion, so nothing animates.
window.matchMedia ??= (query: string) =>
  ({
    matches: query.includes("prefers-reduced-motion: reduce"),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }) as MediaQueryList;
