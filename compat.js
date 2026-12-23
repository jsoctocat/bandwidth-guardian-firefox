// Bandwidth Guardian — cross-browser shim
// Firefox exposes the promise-based WebExtension API as `browser`.
// Alias `chrome` to it so the same promise-style code runs on Chrome and Firefox.
// Chrome (MV3) already returns promises from `chrome.*`, so this is a no-op there.
(() => {
  try {
    if (typeof browser !== "undefined" && browser?.runtime?.id) {
      globalThis.chrome = browser;
    }
  } catch {}
})();
