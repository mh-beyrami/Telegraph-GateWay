const params = new URL(self.location.href).searchParams;
const PROJECT_REF = params.get("ref") || "";
const GATE_KEY = params.get("key") || "";
const SUPABASE_BASE = PROJECT_REF
  ? `https://${PROJECT_REF}.supabase.co/functions/v1/tg-proxy`
  : "";

const CACHE_NAME = "tg-static-k-v9";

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
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/proxy-sw.js" || url.pathname.startsWith("/auth/") || url.searchParams.has("auth")) return;
  if (!GATE_KEY || !SUPABASE_BASE) return;

  if (url.pathname === "/" || url.pathname === "/k") {
    event.respondWith(Response.redirect(self.location.origin + "/k/", 302));
    return;
  }

  event.respondWith(handleProxy(req, url));
});

async function fetchFromSupabase(req, url) {
  const target = new URL(SUPABASE_BASE + url.pathname + url.search);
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
    (url.pathname.endsWith("wallpaper-snapshot.css") || url.pathname.endsWith("skeleton-snapshot.css"))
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
    (url.pathname === "/k/" || url.pathname.endsWith("/"))
  ) {
    headers.set("content-type", "text/html; charset=utf-8");
  }

  let body = (upstream.status === 204 || upstream.status === 304) ? null : upstream.body;
  const responseType = headers.get("content-type") || "";
  if (
    body &&
    responseType.includes("text/html") &&
    (url.pathname === "/k/" || url.pathname.endsWith(".html"))
  ) {
    let html = await new Response(body).text();
    const embeddedViewportFix = `<script>(function(){try{if(window.top!==window.self){var s=document.createElement('style');s.textContent='html.tg-ios-standalone #page-chats,html.tg-ios-standalone #auth-pages{top:0!important}html.tg-ios-standalone .media-viewer-topbar{top:0!important}';(document.head||document.documentElement).appendChild(s)}}catch(_){}})();</script>`;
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

async function handleProxy(req, url) {
  const canCache = req.method === "GET" && !req.headers.has("range");
  const cacheKey = url.origin + url.pathname + url.search;

  // استراتژی Cache-First برای فایل‌های ثابت و مدیاهای CDN تلگرام
  if (canCache && isImmutableAsset(url.pathname)) {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    const fresh = await fetchFromSupabase(req, url);
    if (fresh.status === 200) {
      cache.put(cacheKey, fresh.clone()).catch(() => {});
    }
    return fresh;
  }

  // استراتژی Network-First با Fallback کش برای HTML
  if (canCache && (url.pathname === "/k/" || url.pathname.endsWith(".html"))) {
    const cache = await caches.open(CACHE_NAME);
    try {
      const fresh = await fetchFromSupabase(req, url);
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

  return fetchFromSupabase(req, url);
}
