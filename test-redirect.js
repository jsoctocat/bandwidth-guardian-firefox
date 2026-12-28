// Tests the Firefox network-level redirect in service-worker.js using a mocked WebExtension API.
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); // JSON compare: vm objects are cross-realm

const store = {
  enabled: true, proxyBase: "https://proxy.example.app/api/index",
  quality: 20, grayscale: false, maxWidth: 1920,
  excludeDomains: "google.com gstatic.com", isWebpSupported: true,
};
const listeners = {};
const sent = [];
const ev = name => ({ addListener: (fn, ...a) => { listeners[name] = { fn, args: a }; }, hasListener: () => false });
const chromeMock = {
  storage: {
    local: {
      get: async d => ({ ...d, ...store }),
      set: async o => { Object.assign(store, o); },
    },
    onChanged: ev("storage.onChanged"),
  },
  webRequest: { onBeforeRequest: ev("beforeRequest"), onCompleted: ev("completed"), onErrorOccurred: ev("error"), onHeadersReceived: ev("headers") },
  tabs: { sendMessage: async (...a) => { sent.push(a); } },
  declarativeNetRequest: { updateDynamicRules: async () => {} },
  runtime: { onInstalled: ev("installed"), onStartup: ev("startup"), onMessage: ev("msg"), lastError: null,
             openOptionsPage() {} },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setIcon: async () => {} },
  alarms: { create() {}, onAlarm: ev("alarm") },
  contextMenus: { removeAll: async () => {}, create() {}, onClicked: ev("ctx") },
  tabsOnUpdated: null,
};
chromeMock.tabs.onRemoved = ev("tabs.onRemoved"); chromeMock.tabs.onUpdated = ev("tabs.onUpdated");
const sandbox = { chrome: chromeMock, browser: chromeMock, console, setTimeout, clearTimeout, URL, fetch: async () => ({ blob: async () => ({}) }), self: {} };
sandbox.self = sandbox; sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync("service-worker.js", "utf8") + "\n;this.__t={bypassUrls,redirectedRequests};", sandbox);

(async () => {
  const bq = listeners.beforeRequest;
  assert(bq, "blocking listener registered");
  eq(bq.args[1], ["blocking"]);
  assert(bq.args[0].types.includes("image") && bq.args[0].types.includes("imageset"));
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(store.networkRedirect, true, "flag set for content.js");

  const mk = (o = {}) => ({ requestId: "1", tabId: 5, frameId: 0, type: "image",
    url: "https://static.example.com/a/b.jpg?x=1&y=2", documentUrl: "https://news.example.org/story", ...o });

  // 1. redirect with fully encoded original (query string preserved inside url=)
  let r = await bq.fn(mk());
  assert.strictEqual(r.redirectUrl,
    "https://proxy.example.app/api/index?url=" + encodeURIComponent("https://static.example.com/a/b.jpg?x=1&y=2") +
    "&jpeg=0&bw=0&quality=20&max_width=1920");

  // 2. loop guard: same requestId coming back (proxy 302 -> original) is not redirected again
  r = await bq.fn(mk());
  eq(r, {}, "no second redirect for the same request");

  // 3. skips
  for (const [name, o] of Object.entries({
    proxyHost:   { requestId: "2", url: "https://proxy.example.app/api/index?url=x" },
    excludedImg: { requestId: "3", url: "https://www.gstatic.com/x.png" },
    excludedDoc: { requestId: "4", documentUrl: "https://mail.google.com/" },
    ico:         { requestId: "5", url: "https://a.com/x.ico" },
    svg:         { requestId: "6", url: "https://a.com/x.svg" },
    favicon:     { requestId: "7", url: "https://a.com/favicon.png" },
    tracking:    { requestId: "8", url: "https://a.com/pagead/x.gif" },
    dataUrl:     { requestId: "9", url: "data:image/png;base64,AAAA" },
    background:  { requestId: "10", tabId: -1 },
    extPage:     { requestId: "11", documentUrl: "moz-extension://abc/popup.html" },
    browserUI:   { requestId: "12", documentUrl: "about:addons" },
  })) eq(await bq.fn(mk(o)), {}, "skip " + name);

  // 3b. frames without an http document URL still get proxied
  for (const [i, d] of [["13", "about:blank"], ["14", "about:srcdoc"], ["15", undefined]]) {
    assert((await bq.fn(mk({ requestId: i, documentUrl: d }))).redirectUrl, "redirect for doc " + d);
  }

  // 4. disabled / no proxy
  store.enabled = false; listeners["storage.onChanged"].fn({ enabled: { newValue: false } }, "local");
  eq(await bq.fn(mk({ requestId: "20" })), {}, "disabled");
  store.enabled = true;  listeners["storage.onChanged"].fn({ enabled: { newValue: true } }, "local");
  assert((await bq.fn(mk({ requestId: "21" }))).redirectUrl, "re-enabled");

  // 5. proxy failure -> bypass + message to the frame; next request for same original is NOT redirected
  const orig = "https://static.example.com/fail.jpg";
  const proxied = (await bq.fn(mk({ requestId: "30", url: orig }))).redirectUrl;
  listeners.completed.fn({ requestId: "30", url: proxied, statusCode: 502, tabId: 5, frameId: 2, fromCache: false, responseHeaders: [] });
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(sent.length, 1);
  eq(sent[0][1], { type: "bwg-fallback", url: orig });
  eq(sent[0][2], { frameId: 2 });
  eq(await bq.fn(mk({ requestId: "31", url: orig })), {}, "bypassed after failure");

  // 5b. which statuses trigger the fallback
  const statusCases = { 403: true, 408: true, 415: true, 429: true, 500: true, 404: false, 410: false, 200: false };
  let n = 100;
  for (const [status, expectFallback] of Object.entries(statusCases)) {
    const before = sent.length;
    const o = `https://static.example.com/status-${status}.jpg`;
    const p = (await bq.fn(mk({ requestId: String(n++), url: o }))).redirectUrl;
    listeners.completed.fn({ requestId: String(n - 1), url: p, statusCode: Number(status), tabId: 5, frameId: 0, fromCache: false, responseHeaders: [] });
    await new Promise(r => setTimeout(r, 10));
    assert.strictEqual(sent.length - before, expectFallback ? 1 : 0, `status ${status} fallback=${expectFallback}`);
  }
  const base = sent.length;

  // 6. network error handled the same, aborted requests are ignored
  const o2 = "https://static.example.com/err.jpg";
  const p2 = (await bq.fn(mk({ requestId: "40", url: o2 }))).redirectUrl;
  listeners.error.fn({ requestId: "40", url: p2, error: "NS_BINDING_ABORTED", tabId: 5, frameId: 0 });
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(sent.length, base, "aborted request ignored");
  listeners.error.fn({ requestId: "40", url: p2, error: "NS_ERROR_NET_TIMEOUT", tabId: 5, frameId: 0 });
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(sent.length, base + 1, "real error triggers fallback");

  // 7. successful proxy response with stats headers still records stats, forgets request id
  listeners.completed.fn({ requestId: "21", url: "https://proxy.example.app/x", statusCode: 200, fromCache: false,
    responseHeaders: [{ name: "x-bytes-saved", value: "100" }, { name: "x-original-size", value: "400" }], tabId: 5, frameId: 0 });
  assert(!sandbox.__t.redirectedRequests.has("21"));

  // 8. error status on a proxy response -> same request is redirected to the original
  const hr = listeners.headers;
  eq(hr.args[1], ["blocking"]);
  for (const [i, code] of [403, 408, 415, 429, 500, 504].entries()) {
    const id = "h" + i, o = `https://static.example.com/h${code}.jpg?a=1&b=2`;
    const p = (await bq.fn(mk({ requestId: id, url: o }))).redirectUrl;
    eq(hr.fn(mk({ requestId: id, url: p, statusCode: code })), { redirectUrl: o }, "header fallback " + code);
    eq(await bq.fn(mk({ requestId: id, url: o })), {}, "original not re-redirected " + code);
  }
  for (const code of [200, 302, 404, 410]) {
    eq(hr.fn(mk({ url: "https://proxy.example.app/api/index?url=https%3A%2F%2Fa.com%2Fx.jpg", statusCode: code })), {});
  }
  eq(hr.fn(mk({ url: "https://a.com/x.jpg?url=https%3A%2F%2Fb.com", statusCode: 500 })), {}, "non-proxy 500 left alone");

  // 9. Street View tiles are never redirected
  store.excludeDomains = "";
  listeners["storage.onChanged"].fn({ excludeDomains: { newValue: "" } }, "local");
  await new Promise(r => setTimeout(r, 10));
  assert((await bq.fn(mk({ requestId: "sv-control", url: "https://www.google.com/a.jpg" }))).redirectUrl, "google.com no longer excluded");
  for (const u of [
    "https://streetviewpixels-pa.clients6.google.com/v1/tile?panoid=a&x=0&y=0",
    "https://streetviewpixels-pa.googleapis.com/v1/tile?panoid=a&x=0&y=0",
  ]) {
    eq(await bq.fn(mk({ requestId: "sv" + u, url: u })), {}, "street view tile " + u);
  }

  console.log("test-redirect: all assertions passed");
})().catch(e => { console.error(e); process.exit(1); });
