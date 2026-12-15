const BASE_PATH = "/Telegraph-GateWay";
const PROJECT_REF = "bbaryzngwacjjsuwmtqx";
const GATE_KEY = "Mohammad_1389";
const SUPABASE_BASE = PROJECT_REF
  ? `https://${PROJECT_REF}.supabase.co/functions/v1/tg-proxy`
  : "";

const CACHE_NAME = "tg-static-k-v12";
const SHELL_CACHE_NAME = "tg-shell-v3";

const STRIP_HEADERS = new Set([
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
]);

function stripBase(pathname) {
  if (!BASE_PATH) return pathname;
  if (pathname === BASE_PATH || pathname === BASE_PATH + "/") return "/";
  if (pathname.startsWith(BASE_PATH + "/")) return pathname.slice(BASE_PATH.length);
  return pathname;
}

function buildSubGuard() {
  if (!BASE_PATH) return "";
  const origin = self.location.origin;
  return `(function(){if(globalThis.__GW_SUB_GUARD__)return;globalThis.__GW_SUB_GUARD__=true;const B=${JSON.stringify(BASE_PATH)},O=${JSON.stringify(origin)};function fix(u){try{const s=String(u);if(s.startsWith("/k/")||s.startsWith("/__sub__/"))return B+s;if(s.startsWith(O+"/k/")||s.startsWith(O+"/__sub__/"))return O+B+s.slice(O.length);}catch(_){}return u;}if(typeof fetch==="function"){const f=fetch;globalThis.fetch=function(i,n){if(typeof Request!=="undefined"&&i instanceof Request){const x=fix(i.url);if(x!==i.url)i=new Request(x,i);}else if(typeof i==="string"||(typeof URL!=="undefined"&&i instanceof URL)){i=fix(i);}return f.call(this,i,n);};}if(typeof XMLHttpRequest!=="undefined"){const o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){const a=Array.from(arguments);a[1]=fix(u);return o.apply(this,a);};}if(typeof importScripts==="function"){const im=importScripts;globalThis.importScripts=function(){return im.apply(this,Array.from(arguments).map(fix));};}})();`;
}

function prefixTgPaths(text) {
  if (!BASE_PATH) return text;
  const origin = self.location.origin;
  const prefixedOrigin = origin + BASE_PATH;
  return text
    .split(prefixedOrigin).join(origin)
    .split(origin).join(prefixedOrigin)
    .replace(/(["'(=\s])\/(k|__sub__)\//g, `$1${BASE_PATH}/$2/`);
}

function isShellRoute(subPath) {
  return (
    subPath === "/" ||
    subPath === "/index.html" ||
    subPath === "/proxy-sw.js" ||
    subPath === "/auth/frame-check" ||
    subPath === "/frame-check.html"
  );
}

async function handleShellAsset(req) {
  const cache = await caches.open(SHELL_CACHE_NAME);
  const cached = await cache.match(req);
  const networkPromise = fetch(req).then((res) => {
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  }).catch(() => cached);
  return cached || networkPromise;
}

function isImmutableAsset(pathname) {
  if (
    pathname.startsWith("/k/assets/") ||
    /\.(wasm|woff2?|ttf|eot|svg|png|jpe?g|webp|ico|tgs|mp3|ogg)$/i.test(pathname)
  ) {
    return true;
  }

  // کش کردن آواتارها، استیکرها و فایل‌های ثابت CDN تلگرام
  if (
    pathname.startsWith("/__sub__/") &&
    (pathname.includes(".telegram-cdn.org/") ||
      pathname.includes(".telesco.pe/") ||
      /\/file\//i.test(pathname))
  ) {
    return true;
  }

  return false;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== SHELL_CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) return;
  if (BASE_PATH && url.pathname !== BASE_PATH && !url.pathname.startsWith(BASE_PATH + "/")) return;

  const subPath = stripBase(url.pathname);

  if (isShellRoute(subPath)) {
    if (req.method === "GET" && subPath !== "/proxy-sw.js") {
      event.respondWith(handleShellAsset(req));
    }
    return;
  }

  if (!GATE_KEY || !SUPABASE_BASE) return;

  if (subPath === "/k") {
    event.respondWith(Response.redirect(self.location.origin + BASE_PATH + "/k/", 302));
    return;
  }

  event.respondWith(handleProxy(req, url, subPath));
});

async function fetchFromSupabase(req, url, subPath) {
  const target = new URL(SUPABASE_BASE + subPath + url.search);
  target.searchParams.set("__gate", GATE_KEY);
  target.searchParams.set("__origin", self.location.origin);

  const reqHeaders = new Headers();
  const contentType = req.headers.get("content-type");
  if (contentType) reqHeaders.set("content-type", contentType);
  const range = req.headers.get("range");
  if (range) reqHeaders.set("range", range);

  const init = {
    method: req.method,
    headers: reqHeaders,
    mode: "cors",
    credentials: "omit",
    cache: "no-cache",
    redirect: "follow",
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = await req.arrayBuffer();
  }

  const upstream = await fetch(target.toString(), init);

  if (
    upstream.status === 404 &&
    (subPath.endsWith("wallpaper-snapshot.css") || subPath.endsWith("skeleton-snapshot.css"))
  ) {
    return new Response("", {
      status: 200,
      headers: { "content-type": "text/css; charset=utf-8" },
    });
  }

  const headers = new Headers();
  for (const [k, v] of upstream.headers.entries()) {
    if (!STRIP_HEADERS.has(k.toLowerCase())) {
      headers.set(k, v);
    }
  }

  const realCt = upstream.headers.get("x-real-content-type");
  if (realCt) {
    headers.set("content-type", realCt);
  } else if (
    (headers.get("content-type") || "").startsWith("text/plain") &&
    (subPath === "/k/" || subPath.endsWith("/"))
  ) {
    headers.set("content-type", "text/html; charset=utf-8");
  }

  let body = (upstream.status === 204 || upstream.status === 304) ? null : upstream.body;
  const responseType = (headers.get("content-type") || "").toLowerCase();
  if (BASE_PATH && body && /javascript|ecmascript/.test(responseType)) {
    body = buildSubGuard() + "\n" + prefixTgPaths(await new Response(body).text());
  } else if (
    body &&
    responseType.includes("text/html") &&
    (subPath === "/k/" || subPath.endsWith(".html"))
  ) {
    let html = prefixTgPaths(await new Response(body).text());
    const guardTag = BASE_PATH ? `<script>${buildSubGuard()}</script>` : "";
    const embeddedViewportFix = `${guardTag}<script>(function(){try{if(window.top!==window.self){var s=document.createElement('style');s.textContent='html.tg-ios-standalone #page-chats,html.tg-ios-standalone #auth-pages{top:0!important}html.tg-ios-standalone .media-viewer-topbar{top:0!important}';(document.head||document.documentElement).appendChild(s)}}catch(_){}})();</script>`;
    html = html.includes("</head>")
      ? html.replace("</head>", `${embeddedViewportFix}</head>`)
      : embeddedViewportFix + html;
    body = html;
  }
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

async function handleProxy(req, url, subPath) {
  const canCache = req.method === "GET" && !req.headers.has("range");
  const cacheKey = url.origin + url.pathname + url.search;

  if (canCache && isImmutableAsset(subPath)) {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    const fresh = await fetchFromSupabase(req, url, subPath);
    if (fresh.status === 200) {
      cache.put(cacheKey, fresh.clone()).catch(() => {});
    }
    return fresh;
  }

  if (canCache && (subPath === "/k/" || subPath.endsWith(".html"))) {
    const cache = await caches.open(CACHE_NAME);
    try {
      const fresh = await fetchFromSupabase(req, url, subPath);
      if (fresh.status === 200) {
        cache.put(cacheKey, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch (err) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
      throw err;
    }
  }

  return fetchFromSupabase(req, url, subPath);
}
