// Bandwidth Guardian — service worker
//
// ══ IMAGE REDIRECTION & CSP HANDLING ══════════════════════════════════════════
//
//  Chrome's DNR regexSubstitution inserts captured URLs raw without calling
//  encodeURIComponent, which breaks image URLs containing query parameters
//  (e.g. ?auto=webp&width=1092).
//
//  - Chrome keeps cooperative DOM rewriting in content.js.
//  - Firefox MV3 supports blocking webRequest, so image requests are redirected
//    at the network layer here with proper URL encoding before leaving the
//    browser, while content.js stands down synchronously on moz-extension:.
//
//  DNR Rule 2 (CSP header stripping) is kept and scoped strictly to active proxy
//  sessions (never stripped globally when proxy is unconfigured or domain excluded).
//
// ══════════════════════════════════════════════════════════════════════════════

// Kiwi/Cromite do not support ES module service workers ("type": "module"),
// so DEFAULTS is inlined here rather than imported from defaults.js.
const DEFAULTS = {
  enabled:         true,
  proxyBase:       "",
  quality:         40,
  grayscale:       true,
  maxWidth:        1920,
  excludeDomains:  "google.com gstatic.com",
  isWebpSupported: false,
  networkRedirect: false,
};

const RULE_ID_REDIRECT = 1;  // legacy — removed, never re-added
const RULE_ID_CSP      = 2;  // strips CSP headers so proxy images can load
const ALL_RULE_IDS     = [RULE_ID_REDIRECT, RULE_ID_CSP];

// ── In-Memory Metrics Accumulator & Debounced Storage Flushing ───────────────
// Eliminates read-modify-write race conditions across concurrent image downloads
let pendingStats = { filesProcessed: 0, bytesProcessed: 0, bytesSaved: 0 };
let flushTimeout = null;

async function flushStats() {
  if (pendingStats.filesProcessed === 0) return;
  const toFlush = { ...pendingStats };
  pendingStats = { filesProcessed: 0, bytesProcessed: 0, bytesSaved: 0 };

  try {
    const { stats = { filesProcessed: 0, bytesProcessed: 0, bytesSaved: 0 } } =
      await chrome.storage.local.get("stats");

    stats.filesProcessed += toFlush.filesProcessed;
    stats.bytesProcessed += toFlush.bytesProcessed;
    stats.bytesSaved     += toFlush.bytesSaved;

    await chrome.storage.local.set({ stats });
  } catch (err) {
    // If write fails, restore unwritten amounts
    pendingStats.filesProcessed += toFlush.filesProcessed;
    pendingStats.bytesProcessed += toFlush.bytesProcessed;
    pendingStats.bytesSaved     += toFlush.bytesSaved;
  }
}

function recordProxyMetric(bytesOriginal, bytesSaved) {
  pendingStats.filesProcessed += 1;
  pendingStats.bytesProcessed += bytesOriginal;
  pendingStats.bytesSaved     += bytesSaved;

  if (!flushTimeout) {
    flushTimeout = setTimeout(() => {
      flushTimeout = null;
      flushStats();
    }, 1200);
  }
}

// ── WebP detection ────────────────────────────────────────────────────────────
async function checkWebpSupport() {
  if (!self.createImageBitmap) return false;
  try {
    const webpData = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const r = await fetch(webpData);
    const blob = await r.blob();
    await self.createImageBitmap(blob);
    return true;
  } catch {
    return false;
  }
}

// ── Async DNR Concurrency Queue ───────────────────────────────────────────────
let refreshChain = Promise.resolve();

function refreshRules() {
  refreshChain = refreshChain
    .then(doRefreshRules)
    .catch(err => console.error("DNR rule refresh error:", err));
}

async function doRefreshRules() {
  const opts = await chrome.storage.local.get(DEFAULTS);
  const removeRuleIds = ALL_RULE_IDS;

  // Only strip CSP if extension is enabled AND proxyBase is actually configured
  if (!opts.enabled || !opts.proxyBase?.trim()) {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds });
    return;
  }

  const excluded = parseDomains(opts.excludeDomains);

  // Rule 2: Strip CSP headers so proxy-domain images aren't blocked by the page
  const addRules = [{
    id: RULE_ID_CSP,
    priority: 1,
    action: {
      type: "modifyHeaders",
      responseHeaders: [
        { header: "content-security-policy",             operation: "remove" },
        { header: "content-security-policy-report-only", operation: "remove" }
      ]
    },
    condition: {
      resourceTypes: ["main_frame", "sub_frame"],
      ...(excluded.length > 0 ? { excludedRequestDomains: excluded } : {})
    }
  }];

  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
}

// ── Extension icon ────────────────────────────────────────────────────────────
async function updateIcon() {
  const { enabled = DEFAULTS.enabled } = await chrome.storage.local.get("enabled");
  const path = enabled
    ? { 16: "icons/icon-16.png", 32: "icons/icon-32.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" }
    : { 16: "icons/icon-16-disabled.png", 32: "icons/icon-32-disabled.png", 48: "icons/icon-48-disabled.png", 128: "icons/icon-128-disabled.png" };
  await chrome.action.setIcon({ path }).catch(() => {});
}

// ── Context Menu (Created strictly onInstalled) ───────────────────────────────
async function setupContextMenu() {
  // Not available on Firefox for Android.
  if (!chrome.contextMenus) return;
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: "toggle-domain-exclude",
      title: "Toggle proxy exclusion for this site",
      contexts: ["page", "action"]
    });
  } catch {}
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(null);
  const toInit = {};
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (!(k in existing)) toInit[k] = v;
  }
  if (!("stats" in existing)) {
    toInit.stats = { filesProcessed: 0, bytesProcessed: 0, bytesSaved: 0 };
  }
  toInit.isWebpSupported = await checkWebpSupport();
  toInit.networkRedirect = networkRedirectActive;
  if (Object.keys(toInit).length > 0) {
    await chrome.storage.local.set(toInit);
  }

  setupContextMenu();
  refreshRules();
  await updateIcon();
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.storage.local.set({ networkRedirect: networkRedirectActive }).catch(() => {});
  refreshRules();
  await updateIcon();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if ("enabled" in changes || "proxyBase" in changes || "excludeDomains" in changes) {
    refreshRules();
    updateIcon();
  }
});

// Alarm for flushing stats and keepalive hygiene
chrome.alarms?.create("flush-stats", { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener(alarm => {
  if (alarm.name === "flush-stats") flushStats();
});

// Top-level listener registrations
refreshRules();
updateIcon();

// ── Context Menu Click Handler with User Confirmation (Rule 9) ────────────────
chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "toggle-domain-exclude") return;
  const targetUrl = info.pageUrl || tab?.url;
  if (!targetUrl) return;
  let parsed;
  try { parsed = new URL(targetUrl); } catch { return; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
  const host = parsed.hostname.toLowerCase();

  const d = await chrome.storage.local.get(DEFAULTS);
  const list = new Set(parseDomains(d.excludeDomains));
  const nowExcluded = !list.has(host);

  if (nowExcluded) list.add(host);
  else list.delete(host);

  await chrome.storage.local.set({ excludeDomains: Array.from(list).join(" ") });

  // Visual Confirmation Feedback: Badge Flash
  if (tab?.id) {
    await chrome.action.setBadgeText({ tabId: tab.id, text: nowExcluded ? "OFF" : "ON" }).catch(() => {});
    await chrome.action.setBadgeBackgroundColor({
      tabId: tab.id,
      color: nowExcluded ? "#E53E3E" : "#16A34A"
    }).catch(() => {});
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId: tab.id, text: "" }).catch(() => {});
    }, 2000);
  }
});

// ── Stats via webRequest response headers ─────────────────────────────────────
function getHeaderInt(headers, ...names) {
  if (!Array.isArray(headers)) return false;
  for (const name of names) {
    const h = headers.find(h => h.name.toLowerCase() === name.toLowerCase());
    if (!h) continue;
    const n = parseInt(h.value, 10);
    if (!isNaN(n)) return n;
  }
  return false;
}

if (chrome.webRequest && !chrome.webRequest.onCompleted.hasListener(onProxyCompleted)) {
  chrome.webRequest.onCompleted.addListener(
    onProxyCompleted,
    { urls: ["<all_urls>"], types: ["image", "imageset", "other"] },
    ["responseHeaders"]
  );
}

function onProxyCompleted(details) {
  const { responseHeaders, fromCache, statusCode } = details;
  forgetRequest(details.requestId);
  // Proxy-side failures that the browser itself might not hit when loading the image
  // directly: timeouts (408), rate limits (429), hotlink-protected origins (403),
  // wrong content-type (415) and server errors (5xx). Plain 404/410 are not retried.
  if (
    networkRedirectActive &&
    (statusCode === 403 || statusCode === 408 || statusCode === 415 ||
     statusCode === 429 || statusCode >= 500)
  ) {
    handleProxyImageFailure(details);
    return;
  }
  if (fromCache) return;
  const bytesSaved    = getHeaderInt(responseHeaders, "x-bytes-saved", "x-bh-bytes-saved");
  const bytesOriginal = getHeaderInt(responseHeaders, "x-original-size", "x-bh-original-size");
  if (bytesSaved === false || bytesOriginal === false) return;

  recordProxyMetric(bytesOriginal, bytesSaved);
}

// ══ Firefox: network-level image redirect ════════════════════════════════════
//  Content scripts can only swap an <img> src AFTER the browser has already
//  started downloading the original, so every parser-inserted image loaded
//  twice (original + proxy). Firefox MV3 still allows blocking webRequest, and
//  JavaScript can encodeURIComponent the original URL (the thing DNR cannot do),
//  so on Firefox we redirect image requests to the proxy before they leave the
//  browser. Chrome keeps the cooperative content-script approach above.
//  The flag `networkRedirect` in storage tells content.js to stand down.

const TRACKING_PATTERNS = [
  /pagead/i,
  /(pixel|cleardot)\.*\.(gif|jpg|jpeg)/i,
  /google\.([a-z.]+)\/(ads|generate_204|.*\/log204)+/i,
  /google-analytics\.([a-z.]+)\/(r|collect)+/i,
  /youtube\.([a-z.]+)\/(api|ptracking|player_204|live_204)+/i,
  /doubleclick\.([a-z.]+)\/(pcs|pixel|r)+/i,
  /googlesyndication\.([a-z.]+)\/ddm/i,
  /pixel\.facebook\.([a-z.]+)/i,
  /facebook\.([a-z.]+)\/(impression\.php|tr)+/i,
  /ad\.bitmedia\.io/i,
  /yahoo\.([a-z.]+)\/pixel/i,
  /criteo\.net\/img/i,
  /ad\.doubleclick\.net/i
];

// Images a page reads as WebGL textures with CORS. A redirect turns their Origin
// into "null" and the viewer rejects them (Google Street View: "not available").
const CORS_TILE_PATTERNS = [
  /^https:\/\/streetviewpixels-pa\.(clients\d\.)?googleapis\.com\//i,
  /^https:\/\/streetviewpixels-pa\.clients\d\.google\.com\//i
];

let networkRedirectActive = false;
let cachedOpts = null;
const optsReady = chrome.storage.local.get(DEFAULTS)
  .then(o => (cachedOpts = o))
  .catch(() => (cachedOpts = { ...DEFAULTS }));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !cachedOpts) return;
  for (const [k, c] of Object.entries(changes)) {
    cachedOpts[k] = c.newValue === undefined ? DEFAULTS[k] : c.newValue;
  }
});

// requestId -> timestamp. Firefox keeps the same requestId across redirect hops,
// so this stops a proxy that 302s back to the original from looping forever.
const redirectedRequests = new Map();
function rememberRequest(id) {
  redirectedRequests.set(id, Date.now());
  if (redirectedRequests.size > 2000) {
    redirectedRequests.delete(redirectedRequests.keys().next().value);
  }
}
function forgetRequest(id) { redirectedRequests.delete(id); }

// Original URLs whose proxy request failed: load them directly from now on.
const bypassUrls = new Set();
function addBypass(url) {
  bypassUrls.add(url);
  if (bypassUrls.size > 1000) bypassUrls.delete(bypassUrls.values().next().value);
}

function safeUrl(u) { try { return new URL(u); } catch { return null; } }

function hostExcluded(host, excluded) {
  const h = String(host || "").toLowerCase();
  return !!h && excluded.some(d => h === d || h.endsWith("." + d));
}

function buildProxyUrl(opts, orig) {
  const base = String(opts.proxyBase || "").trim();
  const sep  = base.includes("?") ? "&" : "?";
  const parts = [
    "url="     + encodeURIComponent(orig),
    "jpeg="    + (opts.isWebpSupported ? "0" : "1"),
    "bw="      + (opts.grayscale ? "1" : "0"),
    "quality=" + (opts.quality ?? 40),
  ];
  if (opts.maxWidth) parts.push("max_width=" + opts.maxWidth);
  return base + sep + parts.join("&");
}

function shouldRedirectImage(details, opts) {
  if (!opts?.enabled || !String(opts.proxyBase || "").trim()) return false;
  if (details.tabId < 0) return false;                      // extension / background requests

  const u = safeUrl(details.url);
  if (!u || !/^https?:$/.test(u.protocol)) return false;

  const path = u.pathname.toLowerCase();
  if (details.type === "other" && !/\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(path)) {
    return false;
  }

  // Only images used by web pages: http(s) documents plus their about:blank / srcdoc
  // frames (floating banners and widgets are often built that way). Never extension
  // pages or browser UI.
  const docRaw = details.documentUrl || details.originUrl || "";
  const doc = safeUrl(docRaw);
  if (doc && !/^(https?:|about:(blank|srcdoc))$/.test(doc.protocol === "about:" ? docRaw : doc.protocol)) return false;
  const docHost = doc && /^https?:$/.test(doc.protocol) ? doc.hostname : "";

  const proxyHost = safeUrl(opts.proxyBase)?.hostname?.toLowerCase();
  if (proxyHost && u.hostname.toLowerCase() === proxyHost) return false;

  const excluded = parseDomains(opts.excludeDomains);
  if (hostExcluded(u.hostname, excluded) || hostExcluded(docHost, excluded)) return false;

  if (path.endsWith(".ico") || path.endsWith(".svg")) return false;
  if (details.url.toLowerCase().includes("favicon")) return false;
  if (TRACKING_PATTERNS.some(p => p.test(details.url))) return false;
  if (CORS_TILE_PATTERNS.some(p => p.test(details.url))) return false;
  return true;
}

async function onBeforeImageRequest(details) {
  try {
    if (redirectedRequests.has(details.requestId)) return {};
    const opts = cachedOpts || await optsReady;
    if (!shouldRedirectImage(details, opts)) return {};
    if (bypassUrls.has(details.url)) return {};
    rememberRequest(details.requestId);
    return { redirectUrl: buildProxyUrl(opts, details.url) };
  } catch {
    return {};
  }
}

// Proxy answered with an error or the connection failed: remember the original and
// ask the page's content script to reload that <img> directly.
async function handleProxyImageFailure(details) {
  try {
    const opts = cachedOpts || await optsReady;
    const base = safeUrl(opts?.proxyBase);
    const failed = safeUrl(details.url);
    if (!base || !failed || failed.hostname.toLowerCase() !== base.hostname.toLowerCase()) return;
    const orig = failed.searchParams.get("url");
    if (!orig) return;
    addBypass(orig);
    if (details.tabId >= 0) {
      chrome.tabs.sendMessage(details.tabId, { type: "bwg-fallback", url: orig },
        { frameId: details.frameId }).catch(() => {});
    }
  } catch {}
}

// Proxy answered with an error status: send this same request on to the original,
// before Firefox can block the text/plain error body. Works for <img>, srcset and
// CSS backgrounds alike, with no content-script reload.
function onProxyHeaders(details) {
  const code = details.statusCode;
  if (!(code === 403 || code === 408 || code === 415 || code === 429 || code >= 500)) return {};
  const base = safeUrl(cachedOpts?.proxyBase);
  const failed = safeUrl(details.url);
  if (!base || !failed || failed.hostname.toLowerCase() !== base.hostname.toLowerCase()) return {};
  const orig = failed.searchParams.get("url");
  if (!orig || !/^https?:$/.test(safeUrl(orig)?.protocol)) return {};
  addBypass(orig);
  rememberRequest(details.requestId);
  return { redirectUrl: orig };
}

function onImageRequestError(details) {
  forgetRequest(details.requestId);
  if (details.error === "NS_BINDING_ABORTED") return;  // navigation / element removed, not a proxy fault
  handleProxyImageFailure(details);
}

try {
  if (typeof browser !== "undefined" && chrome.webRequest?.onBeforeRequest) {
    chrome.webRequest.onBeforeRequest.addListener(
      onBeforeImageRequest,
      { urls: ["http://*/*", "https://*/*"], types: ["image", "imageset", "other"] },
      ["blocking"]
    );
    chrome.webRequest.onHeadersReceived.addListener(
      onProxyHeaders,
      { urls: ["http://*/*", "https://*/*"], types: ["image", "imageset", "other"] },
      ["blocking"]
    );
    chrome.webRequest.onErrorOccurred.addListener(
      onImageRequestError,
      { urls: ["http://*/*", "https://*/*"], types: ["image", "imageset", "other"] }
    );
    networkRedirectActive = true;
  }
} catch (err) {
  console.warn("Bandwidth Guardian: network redirect unavailable, using content scripts only.", err);
}
chrome.storage.local.set({ networkRedirect: networkRedirectActive }).catch(() => {});

// ── Helpers ───────────────────────────────────────────────────────────────────
function parseDomains(text) {
  return String(text || "")
    .split(/[,\s]+/)
    .map(s => s.trim().toLowerCase()).filter(Boolean)
    .map(s => s.replace(/^https?:\/\//, "").split("/")[0]);
}
