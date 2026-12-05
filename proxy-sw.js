const params = new URL(self.location.href).searchParams;
const PROJECT_REF = params.get("ref") || "";
const GATE_KEY = params.get("key") || "";
const SUPABASE_BASE = PROJECT_REF
  ? `https://${PROJECT_REF}.supabase.co/functions/v1/tg-proxy`
  : "";

const STRIP_HEADERS = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "strict-transport-security",
  "x-frame-options",
  "clear-site-data",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/proxy-sw.js" || url.pathname.startsWith("/auth/") || url.searchParams.has("auth")) return;
  if (!GATE_KEY || !SUPABASE_BASE) return;

  if (url.pathname === "/" || url.pathname === "/a") {
    event.respondWith(Response.redirect(self.location.origin + "/a/", 302));
    return;
  }

  event.respondWith(handleProxy(req, url));
});

async function handleProxy(req, url) {
  const target = new URL(SUPABASE_BASE + url.pathname + url.search);
  target.searchParams.set("__gate", GATE_KEY);
  target.searchParams.set("__origin", self.location.origin);

  const init = {
    method: req.method,
    mode: "cors",
    credentials: "omit",
    redirect: "follow",
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    const contentType = req.headers.get("content-type");
    if (contentType) init.headers = { "content-type": contentType };
    init.body = await req.arrayBuffer();
  }

  const upstream = await fetch(target.toString(), init);
  const headers = new Headers();

  for (const [k, v] of upstream.headers.entries()) {
    if (!STRIP_HEADERS.has(k.toLowerCase())) {
      headers.set(k, v);
    }
  }

  // برگرداندن نوع واقعی فایل (HTML / JS / CSS / WASM / SVG)
  const realCt = upstream.headers.get("x-real-content-type");
  if (realCt) {
    headers.set("content-type", realCt);
  } else if (
    (headers.get("content-type") || "").startsWith("text/plain") &&
    (url.pathname === "/a/" || url.pathname.endsWith("/"))
  ) {
    headers.set("content-type", "text/html; charset=utf-8");
  }

  const body = (upstream.status === 204 || upstream.status === 304) ? null : upstream.body;
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}