// Bandwidth Guardian — host-permission prompt (popup + options pages)
// Firefox treats MV3 host_permissions as user-revocable, so the extension can be
// installed yet have no access to any site. If that is the case, show a banner with
// a button that requests access. On Chrome the permission is always granted, so
// this does nothing.
(() => {
  const api = globalThis.chrome;
  if (!api?.permissions?.contains) return;
  const ORIGINS = { origins: ["<all_urls>"] };
  let banner = null;

  function build() {
    const el = document.createElement("div");
    el.setAttribute("role", "alert");
    el.style.cssText =
      "margin:8px;padding:10px 12px;border-radius:10px;font:13px/1.4 system-ui,sans-serif;" +
      "background:#fef3c7;color:#78350f;border:1px solid #f59e0b;";
    const p = document.createElement("div");
    p.textContent = "Bandwidth Guardian needs permission to access all sites to compress images.";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Allow access to all sites";
    btn.style.cssText =
      "margin-top:8px;padding:8px 12px;min-height:40px;border-radius:8px;border:0;" +
      "background:#b45309;color:#fff;font:inherit;font-weight:600;cursor:pointer;";
    // permissions.request must run directly inside the click handler (user gesture).
    btn.addEventListener("click", () => {
      api.permissions.request(ORIGINS).then(granted => {
        if (granted) {
          el.textContent = "Access granted. Reload open tabs to start compressing.";
          setTimeout(() => el.remove(), 4000);
        }
      }).catch(() => {});
    });
    el.append(p, btn);
    return el;
  }

  async function refresh() {
    let ok = true;
    try { ok = await api.permissions.contains(ORIGINS); } catch {}
    if (ok && banner) { banner.remove(); banner = null; }
    if (!ok && !banner) { banner = build(); document.body.prepend(banner); }
  }

  refresh();
  api.permissions.onAdded?.addListener(refresh);
  api.permissions.onRemoved?.addListener(refresh);
})();
