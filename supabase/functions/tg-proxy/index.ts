const FUNC_NAME = "tg-proxy";
const PUBLIC_PREFIX = `/functions/v1/${FUNC_NAME}`;
const DEFAULT_HOST = "web.telegram.org";
const ACCESS_KEY = Deno.env.get("ACCESS_KEY") || "";

function isAllowedHost(host: string): boolean {
  const clean = String(host || "").toLowerCase().split(":")[0];
  return (
    clean === "telegram.org" ||
    clean.endsWith(".telegram.org") ||
    clean.endsWith(".telegram-cdn.org") ||
    clean.endsWith(".telesco.pe")
  );
}

function getSubPath(pathname: string): string {
  const marker = `/${FUNC_NAME}`;
  const idx = pathname.indexOf(marker);
  return idx !== -1 ? (pathname.slice(idx + marker.length) || "/") : (pathname || "/");
}

function getRemoteHost(req: Request): string {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  if (supabaseUrl) {
    try {
      const host = new URL(supabaseUrl).host;
      if (host && host !== "edge-runtime.supabase.com") return host;
    } catch {}
  }
  return new URL(req.url).host;
}

function isAuthorized(req: Request, parsed: URL): boolean {
  if (!ACCESS_KEY) return false;
  if (parsed.searchParams.get("__gate") === ACCESS_KEY) return true;
  if (req.headers.get("x-gate-key") === ACCESS_KEY) return true;
  return false;
}

function safeClose(ws: WebSocket) {
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  } catch {}
}

// شیم سبک شبکه و Workerها (هدایت درخواست‌ها از طریق Origin برای استفاده حداکثری از کش)
function buildNetShim(httpOrigin: string, httpBase: string, wsBase: string, gateVal: string): string {
  return `
(function __tgNetShim() {
  if (globalThis.__TG_NET_SHIM__) return;
  globalThis.__TG_NET_SHIM__ = true;

  const ORIGIN = "${httpOrigin}";
  const HTTP_BASE = "${httpBase}";
  const WS_BASE = "${wsBase}";
  const GATE_VAL = "${gateVal}";
  const IS_WORKER = typeof document === "undefined";
  const TG_HOST = /(^|\\.)((telegram|telegram-cdn)\\.org|telesco\\.pe)$/i;

  function rewrite(raw, isWs) {
    try {
      const baseHref =
        typeof location !== "undefined" && location.href && location.href.startsWith(ORIGIN)
          ? location.href
          : ORIGIN + "/k/";
      const u = new URL(raw, baseHref);

      if (isWs) {
        if (TG_HOST.test(u.hostname)) {
          const target = new URL(WS_BASE + "/__ws__/" + u.hostname + u.pathname + u.search);
          if (GATE_VAL) target.searchParams.set("__gate", GATE_VAL);
          return target.toString() + u.hash;
        }
        if (u.href.startsWith(WS_BASE)) {
          if (GATE_VAL && !u.searchParams.has("__gate")) u.searchParams.set("__gate", GATE_VAL);
          return u.toString();
        }
        if (u.origin === ORIGIN && u.pathname.startsWith("/__sub__/")) {
          const target2 = new URL(WS_BASE + "/__ws__/" + u.pathname.slice("/__sub__/".length) + u.search);
          if (GATE_VAL) target2.searchParams.set("__gate", GATE_VAL);
          return target2.toString() + u.hash;
        }
        return raw;
      }

      if (u.protocol !== "http:" && u.protocol !== "https:") return raw;

      let subPath = "";
      if (TG_HOST.test(u.hostname)) {
        subPath = u.hostname === "web.telegram.org"
          ? u.pathname
          : "/__sub__/" + u.hostname + u.pathname;
      } else if (u.origin === ORIGIN && (u.pathname.startsWith("/__sub__/") || u.pathname.startsWith("/k/"))) {
        subPath = u.pathname;
      }

      if (subPath) {
        if (/\/apiw\d*/i.test(subPath)) {
          const direct = new URL(HTTP_BASE + subPath + u.search);
          if (GATE_VAL) direct.searchParams.set("__gate", GATE_VAL);
          return direct.toString() + u.hash;
        }
        return ORIGIN + subPath + u.search + u.hash;
      }
    } catch (e) {}
    return raw;
  }

  if (typeof globalThis.WebSocket === "function") {
    const OrigWS = globalThis.WebSocket;
    globalThis.WebSocket = function (url, protocols) {
      const next = rewrite(String(url), true);
      return protocols !== undefined ? new OrigWS(next, protocols) : new OrigWS(next);
    };
    globalThis.WebSocket.prototype = OrigWS.prototype;
    globalThis.WebSocket.CONNECTING = OrigWS.CONNECTING;
    globalThis.WebSocket.OPEN = OrigWS.OPEN;
    globalThis.WebSocket.CLOSING = OrigWS.CLOSING;
    globalThis.WebSocket.CLOSED = OrigWS.CLOSED;
    try { Object.setPrototypeOf(globalThis.WebSocket, OrigWS); } catch (e) {}
  }

  if (typeof globalThis.fetch === "function") {
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      if (typeof Request !== "undefined" && input instanceof Request) {
        const next = rewrite(input.url, false);
        if (next !== input.url) input = new Request(next, input);
      } else if (typeof input === "string" || (typeof URL !== "undefined" && input instanceof URL)) {
        input = rewrite(String(input), false);
      }
      return origFetch.call(this, input, init);
    };
  }

  if (typeof globalThis.XMLHttpRequest !== "undefined") {
    const origOpen = globalThis.XMLHttpRequest.prototype.open;
    globalThis.XMLHttpRequest.prototype.open = function (method, url) {
      const args = Array.from(arguments);
      args[1] = rewrite(String(url), false);
      return origOpen.apply(this, args);
    };
  }

  if (typeof globalThis.importScripts === "function") {
    const origImport = globalThis.importScripts;
    globalThis.importScripts = function () {
      const urls = Array.from(arguments).map((u) => rewrite(String(u), false));
      return origImport.apply(this, urls);
    };
  }

  if (typeof globalThis.Blob === "function") {
    const OrigBlob = globalThis.Blob;
    const selfCode = "(" + __tgNetShim.toString() + ")();\n";
    globalThis.Blob = function (parts, options) {
      if (arguments.length === 0) return new OrigBlob();
      if (Array.isArray(parts) && parts.length > 0) {
        const isJs = Boolean(options && options.type && /javascript/i.test(options.type));
        const isUntypedWorker = (!options || !options.type) && typeof parts[0] === "string" &&
          (parts[0].includes("importScripts") || parts[0].includes("onmessage") || parts[0].includes("addEventListener"));
        if (isJs || isUntypedWorker) {
          parts = [selfCode, ...parts];
        }
      }
      return options !== undefined ? new OrigBlob(parts, options) : new OrigBlob(parts);
    };
    globalThis.Blob.prototype = OrigBlob.prototype;
    try { Object.setPrototypeOf(globalThis.Blob, OrigBlob); } catch (e) {}
  }

  // حذف کامل serviceWorker از دید کدهای تلگرام تا ویدیو و فایل‌ها با Blob پخش/دانلود شوند
  if (!IS_WORKER && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    try {
      if (typeof Navigator !== "undefined" && Navigator.prototype) {
        delete Navigator.prototype.serviceWorker;
      }
    } catch (e) {}
    try {
      delete navigator.serviceWorker;
    } catch (e) {}
    if ("serviceWorker" in navigator && navigator.serviceWorker) {
      try {
        Object.defineProperty(navigator, "serviceWorker", {
          get: () => undefined,
          configurable: true
        });
      } catch (e) {
        try {
          const sw = navigator.serviceWorker;
          Object.defineProperty(sw, "controller", { get: () => null, configurable: true });
          Object.defineProperty(sw, "ready", { get: () => Promise.reject(new Error("SW disabled")), configurable: true });
          sw.register = () => Promise.reject(new Error("SW disabled"));
          sw.getRegistration = () => Promise.resolve(undefined);
          sw.getRegistrations = () => Promise.resolve([]);
        } catch (e2) {}
      }
    }
  }
})();
`.trim();
}

// همگام‌سازی دقیق رنگ نوار بالای آیفون/اندروید با رنگ واقعی هدر نسخه K (روشن و تیره)
function buildNativePolish(): string {
  return `
(function __tgNativePolish() {
  if (globalThis.__TG_NATIVE_POLISH__ || typeof document === "undefined") return;
  globalThis.__TG_NATIVE_POLISH__ = true;

  var isIosStandalone =
    typeof window !== "undefined" &&
    window.navigator &&
    window.navigator.standalone === true;

  if (isIosStandalone) {
    document.documentElement.classList.add("tg-ios-standalone");
  }

  function toHex(color) {
    if (!color) return "";
    color = color.trim();
    if (/^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(color)) {
      return ("#" + color[1] + color[1] + color[2] + color[2] + color[3] + color[3]).toLowerCase();
    }
    var m = color.match(/^rgba?\\((\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\)/i);
    if (!m) return "";
    if (m[4] !== undefined && parseFloat(m[4]) < 0.85) return "";
    var r = Number(m[1]).toString(16).padStart(2, "0");
    var g = Number(m[2]).toString(16).padStart(2, "0");
    var b = Number(m[3]).toString(16).padStart(2, "0");
    return "#" + r + g + b;
  }

  function isDarkHex(hex) {
    var r = parseInt(hex.slice(1, 3), 16);
    var g = parseInt(hex.slice(3, 5), 16);
    var b = parseInt(hex.slice(5, 7), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
  }

  function readTopColor() {
    var html = document.documentElement;
    var els = [".chat .topbar", ".topbar", ".sidebar-header", "#column-left"];
    for (var i = 0; i < els.length; i++) {
      var el = document.querySelector(els[i]);
      if (el) {
        var hex = toHex(getComputedStyle(el).backgroundColor);
        if (hex) return hex;
      }
    }

    var cs = getComputedStyle(html);
    var surfaceHex = toHex(cs.getPropertyValue("--surface-color"));
    if (surfaceHex) return surfaceHex;

    var isNight = html.classList.contains("night") ||
      html.classList.contains("theme-dark") ||
      (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches && !document.body);
    return isNight ? "#212121" : "#ffffff";
  }

  var rafId = 0;
  function syncThemeChrome() {
    var html = document.documentElement;
    var color = readTopColor();
    var isDark = isDarkHex(color);

    html.style.colorScheme = isDark ? "dark" : "light";
    html.style.setProperty("background-color", color, "important");
    if (document.body) {
      document.body.style.setProperty("background-color", color, "important");
    }

    var sbMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (!sbMeta) {
      sbMeta = document.createElement("meta");
      sbMeta.name = "apple-mobile-web-app-status-bar-style";
      (document.head || html).appendChild(sbMeta);
    }
    var desiredSb = isDark ? "black-translucent" : "default";
    if (sbMeta.content !== desiredSb) sbMeta.content = desiredSb;

    var metas = document.querySelectorAll('meta[name="theme-color"]');
    if (metas.length === 0) {
      var m = document.createElement("meta");
      m.name = "theme-color";
      m.content = color;
      (document.head || html).appendChild(m);
    } else {
      for (var i = 1; i < metas.length; i++) metas[i].remove();
      if (metas[0].hasAttribute("media")) metas[0].removeAttribute("media");
      if (metas[0].content !== color) metas[0].content = color;
    }
  }

  function scheduleSync() {
    if (rafId) return;
    rafId = requestAnimationFrame(function () {
      rafId = 0;
      syncThemeChrome();
    });
  }

  syncThemeChrome();
  document.addEventListener("DOMContentLoaded", function () {
    syncThemeChrome();
    setTimeout(syncThemeChrome, 250);
    setTimeout(syncThemeChrome, 1000);
    setTimeout(syncThemeChrome, 2500);
  });
  window.addEventListener("load", syncThemeChrome);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) scheduleSync();
  });

  var themeObs = new MutationObserver(scheduleSync);
  themeObs.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
    subtree: false
  });

  if (window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (mq.addEventListener) mq.addEventListener("change", scheduleSync);
  }

  // اسکرول آخرین پیام به بالای کیبورد در نسخه K
  var lastVvH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  function keepBottomVisible() {
    var list = document.querySelector(".bubbles.scrollable-y, .MessageList");
    if (!list) return;
    var dist = list.scrollHeight - list.scrollTop - list.clientHeight;
    if (dist > 0 && dist < 520) {
      list.scrollTop = list.scrollHeight;
    }
  }
  function scheduleBottomScroll() {
    setTimeout(keepBottomVisible, 120);
    setTimeout(keepBottomVisible, 300);
  }
  document.addEventListener("focusin", function (e) {
    var t = e.target;
    if (t && (t.classList && t.classList.contains("input-message-input") || t.isContentEditable)) {
      scheduleBottomScroll();
    }
  }, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", function () {
      var h = window.visualViewport.height;
      if (h < lastVvH - 80) scheduleBottomScroll();
      lastVvH = h;
    }, { passive: true });
  }

  // کنترلر اسکرول نیتیو ۱:۱ با حذف کامل پرتاب شتاب و تداخل انیمیشن
  (function installTrueNativeScroll() {
    var style = document.createElement("style");
    style.textContent = ".scrollable,.scrollable-y,.bubbles-inner{overflow-anchor:none!important;-webkit-overflow-scrolling:auto!important;overscroll-behavior-y:contain!important;}";
    (document.head || document.documentElement).appendChild(style);

    var rafId = 0;
    var targetEl = null;
    var startX = 0, startY = 0, lastX = 0, lastY = 0, lastT = 0;
    var totalTravelY = 0;
    var lockMode = 0;
    var samples = [];

    function stopGlide() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function findVerticalScroller(node) {
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.nodeType === 1 && node.scrollHeight > node.clientHeight + 8) {
          var oy = getComputedStyle(node).overflowY;
          if (oy === "auto" || oy === "scroll" || oy === "overlay") return node;
        }
        node = node.parentElement;
      }
      return null;
    }

    document.addEventListener("touchstart", function (e) {
      stopGlide();
      lockMode = 0;
      totalTravelY = 0;
      samples = [];
      targetEl = null;
      if (!e.touches || e.touches.length !== 1) return;
      var sc = findVerticalScroller(e.target);
      if (!sc) return;
      targetEl = sc;
      startX = lastX = e.touches[0].clientX;
      startY = lastY = e.touches[0].clientY;
      lastT = performance.now();
    }, { passive: true, capture: true });

    document.addEventListener("touchmove", function (e) {
      if (!targetEl || !e.touches || e.touches.length !== 1) return;
      var x = e.touches[0].clientX;
      var y = e.touches[0].clientY;
      var now = performance.now();

      if (lockMode === 0) {
        var dx0 = Math.abs(x - startX);
        var dy0 = Math.abs(y - startY);
        if (dx0 < 8 && dy0 < 8) return;
        lockMode = dy0 >= dx0 ? 1 : 2;
        lastX = x;
        lastY = y;
        lastT = now;
        return;
      }

      if (lockMode === 2) return;

      if (e.cancelable) e.preventDefault();
      var dy = lastY - y;
      var dt = now - lastT;
      if (dt > 0 && dt < 90) {
        var clampedDy = Math.max(-65, Math.min(65, dy));
        targetEl.scrollTop += clampedDy;
        totalTravelY += Math.abs(clampedDy);
        samples.push({ v: clampedDy / dt, t: now });
        if (samples.length > 4) samples.shift();
      }
      lastX = x;
      lastY = y;
      lastT = now;
    }, { passive: false, capture: true });

    function finishTouch() {
      var el = targetEl;
      var mode = lockMode;
      var travel = totalTravelY;
      var recent = samples.slice();
      targetEl = null;
      lockMode = 0;
      samples = [];

      if (!el || mode !== 1 || travel < 16 || recent.length === 0) return;

      var now = performance.now();
      if (now - lastT > 65) return;

      var sum = 0, count = 0;
      for (var i = 0; i < recent.length; i++) {
        if (now - recent[i].t <= 85) {
          sum += recent[i].v;
          count++;
        }
      }
      if (!count) return;

      var v = Math.max(-1.85, Math.min(1.85, sum / count));
      if (Math.abs(v) < 0.16) return;

      stopGlide();
      var prev = now;
      function glide(ts) {
        var dt = Math.min(24, ts - prev);
        prev = ts;
        var before = el.scrollTop;
        el.scrollTop += v * dt;
        if (Math.abs(el.scrollTop - before) < 0.2) {
          rafId = 0;
          return;
        }
        v *= Math.pow(0.9962, dt);
        if (Math.abs(v) > 0.03) {
          rafId = requestAnimationFrame(glide);
        } else {
          rafId = 0;
        }
      }
      rafId = requestAnimationFrame(glide);
    }

    document.addEventListener("touchend", finishTouch, { passive: true, capture: true });
    document.addEventListener("touchcancel", finishTouch, { passive: true, capture: true });
  })();

  // سپر تاریخچه برای جلوگیری از خروج ناخواسته به ماشین‌حساب هنگام زدن دکمه Back در تلگرام
  (function installIframeHistoryShield() {
    if (window.parent === window) return;
    try {
      var sentinel = { __gwSentinel: 1 };
      if (!history.state || !history.state.__gwSentinel) {
        history.replaceState(sentinel, "", location.href);
        history.pushState({ __gwApp: 1 }, "", location.href);
      }
      window.addEventListener("popstate", function (e) {
        if (e.state && e.state.__gwSentinel) {
          setTimeout(function () {
            try {
              history.pushState({ __gwApp: 1 }, "", location.href);
            } catch (_) {}
          }, 0);
        }
      }, true);
    } catch (_) {}
  })();

    // پل دانلود فایل برای iOS Safari و PWA (انتقال Blob به پنجره والد)
  (function installMobileDownloadBridge() {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      var origRevoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = function (u) {
        setTimeout(function () { try { origRevoke(u); } catch (_) {} }, 60000);
      };
    }

    var lastRelayKey = "";
    var lastRelayAt = 0;
    function relayDownload(href, filename) {
      if (!href) return false;
      if (!/^(?:blob:|data:|https?:|\/__sub__\/)/i.test(href)) return false;
      var now = Date.now();
      var key = href + "|" + (filename || "");
      if (key === lastRelayKey && now - lastRelayAt < 1500) return true;
      lastRelayKey = key;
      lastRelayAt = now;
      fetch(href)
        .then(function (r) { return r.blob(); })
        .then(function (blob) {
          var name = filename || "telegram-file";
          var mime = blob.type || "application/octet-stream";
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({
              type: "GW_DOWNLOAD_BLOB",
              blob: blob,
              name: name,
              mime: mime
            }, location.origin);
          }
        })
        .catch(function () {});
      return true;
    }

    var origDispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (ev) {
      if (this instanceof HTMLAnchorElement && ev && ev.type === "click") {
        var href = this.getAttribute("href") || this.href || "";
        var dl = this.getAttribute("download");
        if (dl !== null && /^(?:blob:|data:)/i.test(href) && window.parent && window.parent !== window) {
          relayDownload(href, dl || "telegram-file");
          return true;
        }
      }
      return origDispatch.apply(this, arguments);
    };

    var origAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      var href = this.getAttribute("href") || this.href || "";
      var dl = this.getAttribute("download");
      if (dl !== null && /^(?:blob:|data:)/i.test(href) && window.parent && window.parent !== window) {
        relayDownload(href, dl || "telegram-file");
        return;
      }
      return origAnchorClick.apply(this, arguments);
    };

    document.addEventListener("click", function (e) {
      var a = e.target && e.target.closest && e.target.closest("a[download]");
      if (!a) return;
      var href = a.getAttribute("href") || a.href || "";
      if (/^(?:blob:|data:)/i.test(href) && window.parent && window.parent !== window) {
        e.preventDefault();
        e.stopPropagation();
        relayDownload(href, a.getAttribute("download") || "telegram-file");
      }
    }, true);
  })();
})();
`.trim();
}

function resolveTarget(subPath: string, search: string) {
  const cleanParams = new URLSearchParams(search);
  cleanParams.delete("__gate");
  cleanParams.delete("__origin");
  const qs = cleanParams.toString();
  const cleanSearch = qs ? `?${qs}` : "";

  for (const prefix of ["/__sub__/", "/__ws__/"]) {
    if (subPath.startsWith(prefix)) {
      const rest = subPath.slice(prefix.length);
      const slashIdx = rest.indexOf("/");
      const host = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
      const path = slashIdx === -1 ? "/" : rest.slice(slashIdx);
      if (!isAllowedHost(host)) throw new Error("Blocked host");
      return { host, path: path + cleanSearch };
    }
  }
  return { host: DEFAULT_HOST, path: subPath + cleanSearch };
}

function baseCorsHeaders(): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Max-Age": "86400",
    "Access-Control-Expose-Headers":
      "x-real-content-type, content-type, content-range, accept-ranges, cache-control, etag, last-modified",
  });
}

Deno.serve(async (req) => {
  const parsed = new URL(req.url);
  const subPath = getSubPath(parsed.pathname);
  const cors = baseCorsHeaders();

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }

  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    if (!isAuthorized(req, parsed)) {
      return new Response("Not Found", { status: 404 });
    }

    let target;
    try {
      target = resolveTarget(subPath, parsed.search);
    } catch {
      return new Response("Blocked host", { status: 403 });
    }

    const reqProtocols = (req.headers.get("sec-websocket-protocol") || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);

    const { socket: clientWs, response } = reqProtocols.length > 0
      ? Deno.upgradeWebSocket(req, { protocol: reqProtocols[0] })
      : Deno.upgradeWebSocket(req);
    clientWs.binaryType = "arraybuffer";

    let upstreamWs: WebSocket;
    try {
      upstreamWs = reqProtocols.length > 0
        ? new WebSocket(`wss://${target.host}${target.path}`, reqProtocols)
        : new WebSocket(`wss://${target.host}${target.path}`);
    } catch {
      return new Response("Upstream WS init failed", { status: 502 });
    }
    upstreamWs.binaryType = "arraybuffer";

    let closed = false;
    let clientOpened = false;
    let upstreamOpened = false;
    const queue: (string | ArrayBuffer)[] = [];

    const closeBoth = () => {
      if (closed) return;
      closed = true;
      clearTimeout(connectTimer);
      queue.length = 0;
      safeClose(upstreamWs);
      if (clientOpened) safeClose(clientWs);
    };

    const connectTimer = setTimeout(() => {
      if (!upstreamOpened) closeBoth();
    }, 10000);

    clientWs.onopen = () => {
      clientOpened = true;
      if (closed || upstreamWs.readyState === WebSocket.CLOSING || upstreamWs.readyState === WebSocket.CLOSED) {
        safeClose(clientWs);
      }
    };

    clientWs.onmessage = (e) => {
      if (closed) return;
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(e.data);
      } else if (upstreamWs.readyState === WebSocket.CONNECTING && queue.length < 64) {
        queue.push(e.data);
      } else {
        closeBoth();
      }
    };

    upstreamWs.onopen = () => {
      upstreamOpened = true;
      clearTimeout(connectTimer);
      if (closed || clientWs.readyState === WebSocket.CLOSING || clientWs.readyState === WebSocket.CLOSED) {
        closeBoth();
        return;
      }
      while (queue.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const item = queue.shift();
        if (item !== undefined) upstreamWs.send(item);
      }
    };

    upstreamWs.onmessage = (e) => {
      if (!closed && clientWs.readyState === WebSocket.OPEN) clientWs.send(e.data);
    };

    clientWs.onclose = closeBoth;
    upstreamWs.onclose = closeBoth;
    clientWs.onerror = closeBoth;
    upstreamWs.onerror = closeBoth;

    return response;
  }

  if (subPath === "/ping") {
    cors.set("Content-Type", "text/plain");
    return new Response("pong", { status: 200, headers: cors });
  }

  if (!isAuthorized(req, parsed)) {
    cors.set("Content-Type", "text/plain");
    return new Response("Not Found", { status: 404, headers: cors });
  }

  if (subPath === "/check") {
    cors.set("Content-Type", "text/plain");
    cors.set("Cache-Control", "no-store");
    return new Response("ok", { status: 200, headers: cors });
  }

  const remoteHost = getRemoteHost(req);
  const httpBase = `https://${remoteHost}${PUBLIC_PREFIX}`;
  const wsBase = `wss://${remoteHost}${PUBLIC_PREFIX}`;
  const rawOrigin = (parsed.searchParams.get("__origin") || req.headers.get("x-public-origin") || "").trim();
  const httpOrigin = /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(rawOrigin) ? rawOrigin : httpBase;

  let target;
  try {
    target = resolveTarget(subPath === "/" ? "/k/" : subPath, parsed.search);
  } catch {
    cors.set("Content-Type", "text/plain");
    return new Response("Blocked host", { status: 403, headers: cors });
  }

  const outHeaders = new Headers({
    "User-Agent": req.headers.get("user-agent") || "Mozilla/5.0",
    "Accept": req.headers.get("accept") || "*/*",
    "Accept-Language": req.headers.get("accept-language") || "en-US,en;q=0.9",
    "Origin": "https://web.telegram.org",
    "Referer": "https://web.telegram.org/k/",
  });
  const contentTypeIn = req.headers.get("content-type");
  if (contentTypeIn) outHeaders.set("Content-Type", contentTypeIn);
  const rangeIn = req.headers.get("range");
  if (rangeIn) outHeaders.set("Range", rangeIn);

  const hasBody = !["GET", "HEAD"].includes(req.method);
  const reqBodyBuf = hasBody ? await req.arrayBuffer() : undefined;
  if (reqBodyBuf) {
    outHeaders.set("Content-Length", String(reqBodyBuf.byteLength));
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(`https://${target.host}${target.path}`, {
      method: req.method,
      headers: outHeaders,
      body: reqBodyBuf,
      redirect: "follow",
    });
  } catch (err) {
    cors.set("Content-Type", "text/plain");
    return new Response(`Upstream error: ${err instanceof Error ? err.message : String(err)}`, {
      status: 502,
      headers: cors,
    });
  }

  const contentType = upstreamRes.headers.get("content-type") || "";
  const cleanPath = target.path.split("?")[0].toLowerCase();
  const isHtml = contentType.includes("text/html");
  const isJs = contentType.includes("javascript");
  const isManifest =
    cleanPath.endsWith(".webmanifest") ||
    cleanPath.endsWith("manifest.json") ||
    contentType.includes("manifest+json");
  const isText =
    req.method !== "HEAD" &&
    upstreamRes.status !== 204 &&
    upstreamRes.status !== 304 &&
    (isHtml || isManifest || isJs || contentType.includes("text/css"));

  const resHeaders = baseCorsHeaders();
  const strip = new Set([
    "content-security-policy",
    "content-security-policy-report-only",
    "permissions-policy",
    "feature-policy",
    "strict-transport-security",
    "x-frame-options",
    "clear-site-data",
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "access-control-expose-headers",
  ]);

  for (const [k, v] of upstreamRes.headers.entries()) {
    if (!strip.has(k.toLowerCase())) resHeaders.set(k, v);
  }

  if (contentType) {
    resHeaders.set("x-real-content-type", contentType);
  }

  if (req.method === "GET" && upstreamRes.status === 200 && !isHtml && !isManifest) {
    resHeaders.set(
      "Cache-Control",
      isJs ? "public, max-age=300" : "public, max-age=31536000, immutable"
    );
  }

  if (!isText) {
    const body = (upstreamRes.status === 204 || upstreamRes.status === 304) ? null : upstreamRes.body;
    return new Response(body, { status: upstreamRes.status, headers: resHeaders });
  }

  let text = await upstreamRes.text();

  if (isManifest) {
    try {
      const manifest = JSON.parse(text);
      manifest.start_url = `/?auth=${encodeURIComponent(ACCESS_KEY)}`;
      manifest.scope = "/";
      manifest.display = "standalone";
      manifest.background_color = "#212121";
      manifest.theme_color = "#212121";
      text = JSON.stringify(manifest);
    } catch {}
    resHeaders.set("Cache-Control", "no-store");
    resHeaders.set("x-real-content-type", "application/manifest+json; charset=utf-8");
    return new Response(text, { status: upstreamRes.status, headers: resHeaders });
  }

  const netShim = buildNetShim(httpOrigin, httpBase, wsBase, ACCESS_KEY);

  text = text
    .replace(/wss:\/\/web\.telegram\.org/g, () => `${wsBase}/__ws__/web.telegram.org`)
    .replace(/https:\/\/web\.telegram\.org/g, () => httpOrigin)
    .replace(
      /wss:\/\/([a-zA-Z0-9.-]+\.(?:telegram|telegram-cdn)\.org)/g,
      (_, h) => `${wsBase}/__ws__/${h}`
    )
    .replace(
      /https:\/\/([a-zA-Z0-9.-]+\.(?:telegram|telegram-cdn)\.org)/g,
      (_, h) => `${httpOrigin}/__sub__/${h}`
    );

  if (isHtml) {
    const polish = buildNativePolish();
    text = text
      .replace(/\s+integrity=["'][^"']*["']/gi, "")
      .replace(/<meta[^>]*http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, "")
      .replace(/<meta[^>]*name=["']?apple-mobile-web-app-status-bar-style["']?[^>]*>/gi, "")
      .replace(/<meta[^>]*name=["']?theme-color["']?[^>]*>/gi, "");

    if (/name=["']viewport["']/i.test(text)) {
      text = text.replace(
        /(<meta[^>]*name=["']viewport["'][^>]*content=["'])([^"']*)(["'][^>]*>)/i,
        (_, p1, c, p3) =>
          /viewport-fit=cover/i.test(c) ? `${p1}${c}${p3}` : `${p1}${c}, viewport-fit=cover${p3}`
      );
    } else {
      text = text.replace(
        /<head[^>]*>/i,
        (m) => `${m}<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">`
      );
    }

    resHeaders.set("Cache-Control", "no-store");
    const headInject = [
      `<meta name="apple-mobile-web-app-capable" content="yes">`,
      `<meta name="mobile-web-app-capable" content="yes">`,
      `<meta name="apple-mobile-web-app-status-bar-style" content="default">`,
      `<meta name="theme-color" content="#212121">`,
      `<style>
        html, body { overscroll-behavior: none; }
        html.tg-ios-standalone,
        html.tg-ios-standalone body {
          height: 100% !important;
          margin: 0 !important;
          overflow: hidden !important;
          background-color: var(--surface-color, #212121) !important;
        }
        html.tg-ios-standalone #page-chats,
        html.tg-ios-standalone #auth-pages {
          position: fixed !important;
          top: env(safe-area-inset-top, 0px) !important;
          left: 0 !important;
          right: 0 !important;
          bottom: 0 !important;
          height: auto !important;
          max-height: none !important;
        }
        #column-left, .sidebar-slider-item {
          background-color: var(--surface-color, #212121);
        }
        html.tg-ios-standalone .media-viewer-topbar {
          top: env(safe-area-inset-top, 0px) !important;
        }
      </style>`,
      `<script>${netShim}\n${polish}</script>`,
    ].join("");

    text = /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, (m) => `${m}${headInject}`) : headInject + text;
  } else if (isJs) {
    text = `${netShim}\n${text}`;
  }

  return new Response(text, { status: upstreamRes.status, headers: resHeaders });
});
