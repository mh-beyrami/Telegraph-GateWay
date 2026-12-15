import fs from 'node:fs/promises';
import path from 'node:path';

const RAW_BASE_PATH = process.env.BASE_PATH || process.argv[2] || '/Telegraph-GateWay';

function normalizeBasePath(raw) {
  const cleaned = String(raw || '').trim().replace(/^\/+|\/+$/g, '');
  return cleaned ? `/${cleaned}` : '';
}

const BASE = normalizeBasePath(RAW_BASE_PATH);
const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');

async function resolveCredentials() {
  try {
    const rawEnv = await fs.readFile(path.join(rootDir, '.env'), 'utf8');
    for (const line of rawEnv.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const k = trimmed.slice(0, eqIdx).trim();
      let v = trimmed.slice(eqIdx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!process.env[k]) process.env[k] = v;
    }
  } catch {}

  let ref = (process.env.TG_PROJECT_REF || '').trim();
  let key = (process.env.TG_ACCESS_KEY || '').trim();

  if (!ref) {
    try {
      const idxHtml = await fs.readFile(path.join(rootDir, 'index.html'), 'utf8');
      const m = idxHtml.match(/const\s+PROJECT_REF\s*=\s*["']([^"']+)["']/);
      if (m) ref = m[1];
    } catch {}
  }

  if (!key) {
    try {
      const fnCode = await fs.readFile(path.join(rootDir, 'supabase', 'functions', 'tg-proxy', 'index.ts'), 'utf8');
      const m = fnCode.match(/TG_ACCESS_KEY["')\s,]+(?:\?\?|\|\|)\s*["']([^"']+)["']/);
      if (m) key = m[1];
    } catch {}
  }

  if (!ref) ref = 'bbaryzngwacjjsuwmtqx';
  if (!key) throw new Error('Set TG_ACCESS_KEY before building.');
  return { ref, key };
}

function replaceExact(source, search, replacement, label) {
  if (!source.includes(search)) {
    throw new Error(`Anchor not found for: ${label}`);
  }
  return source.replace(search, replacement);
}

async function build() {
  const { ref: PROJECT_REF, key: GATE_KEY } = await resolveCredentials();

  await fs.rm(distDir, { recursive: true, force: true });
  await fs.mkdir(distDir, { recursive: true });
  await fs.writeFile(path.join(distDir, '.nojekyll'), '');

  let swCode = await fs.readFile(path.join(rootDir, 'proxy-sw.js'), 'utf8');

  swCode = replaceExact(
    swCode,
    `const params = new URL(self.location.href).searchParams;
const PROJECT_REF = params.get("ref") || "";
const GATE_KEY = params.get("key") || "";
const SUPABASE_BASE = PROJECT_REF
  ? \`https://\${PROJECT_REF}.supabase.co/functions/v1/tg-proxy\`
  : "";

const CACHE_NAME = "tg-static-k-v9";`,
    `const BASE_PATH = ${JSON.stringify(BASE)};
const PROJECT_REF = ${JSON.stringify(PROJECT_REF)};
const GATE_KEY = ${JSON.stringify(GATE_KEY)};
const SUPABASE_BASE = PROJECT_REF
  ? \`https://\${PROJECT_REF}.supabase.co/functions/v1/tg-proxy\`
  : "";

const CACHE_NAME = "tg-static-k-v13";
const SHELL_CACHE_NAME = "tg-shell-v3";`,
    'sw config'
  );

  swCode = replaceExact(
    swCode,
    `function isImmutableAsset(pathname) {`,
    `function stripBase(pathname) {
  if (!BASE_PATH) return pathname;
  if (pathname === BASE_PATH || pathname === BASE_PATH + "/") return "/";
  if (pathname.startsWith(BASE_PATH + "/")) return pathname.slice(BASE_PATH.length);
  return pathname;
}

function buildSubGuard() {
  if (!BASE_PATH) return "";
  const origin = self.location.origin;
  return \`(function(){if(globalThis.__GW_SUB_GUARD__)return;globalThis.__GW_SUB_GUARD__=true;const B=\${JSON.stringify(BASE_PATH)},O=\${JSON.stringify(origin)};function fix(u){try{const s=String(u);if(s.startsWith("/k/")||s.startsWith("/__sub__/"))return B+s;if(s.startsWith(O+"/k/")||s.startsWith(O+"/__sub__/"))return O+B+s.slice(O.length);}catch(_){}return u;}if(typeof fetch==="function"){const f=fetch;globalThis.fetch=function(i,n){if(typeof Request!=="undefined"&&i instanceof Request){const x=fix(i.url);if(x!==i.url)i=new Request(x,i);}else if(typeof i==="string"||(typeof URL!=="undefined"&&i instanceof URL)){i=fix(i);}return f.call(this,i,n);};}if(typeof XMLHttpRequest!=="undefined"){const o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){const a=Array.from(arguments);a[1]=fix(u);return o.apply(this,a);};}if(typeof importScripts==="function"){const im=importScripts;globalThis.importScripts=function(){return im.apply(this,Array.from(arguments).map(fix));};}})();\`;
}

function prefixTgPaths(text) {
  if (!BASE_PATH) return text;
  const origin = self.location.origin;
  const prefixedOrigin = origin + BASE_PATH;
  return text
    .split(prefixedOrigin).join(origin)
    .split(origin).join(prefixedOrigin)
    .replace(/(["'(=\\s])\\/(k|__sub__)\\//g, \`$1\${BASE_PATH}/$2/\`);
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

function isImmutableAsset(pathname) {`,
    'sw helpers'
  );

  swCode = replaceExact(
    swCode,
    `      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))`,
    `      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== SHELL_CACHE_NAME).map((k) => caches.delete(k))))`,
    'sw activate caches'
  );

  swCode = replaceExact(
    swCode,
    `self.addEventListener("fetch", (event) => {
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
});`,
    `self.addEventListener("fetch", (event) => {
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
});`,
    'sw fetch router'
  );

  swCode = replaceExact(
    swCode,
    `async function fetchFromSupabase(req, url) {
  const target = new URL(SUPABASE_BASE + url.pathname + url.search);`,
    `async function fetchFromSupabase(req, url, subPath) {
  const target = new URL(SUPABASE_BASE + subPath + url.search);`,
    'sw fetchFromSupabase target'
  );

  swCode = replaceExact(
    swCode,
    `  if (
    upstream.status === 404 &&
    (url.pathname.endsWith("wallpaper-snapshot.css") || url.pathname.endsWith("skeleton-snapshot.css"))
  ) {`,
    `  if (
    upstream.status === 404 &&
    (subPath.endsWith("wallpaper-snapshot.css") || subPath.endsWith("skeleton-snapshot.css"))
  ) {`,
    'sw snapshot check'
  );

  swCode = replaceExact(
    swCode,
    `  } else if (
    (headers.get("content-type") || "").startsWith("text/plain") &&
    (url.pathname === "/k/" || url.pathname.endsWith("/"))
  ) {`,
    `  } else if (
    (headers.get("content-type") || "").startsWith("text/plain") &&
    (subPath === "/k/" || subPath.endsWith("/"))
  ) {`,
    'sw mime fix'
  );

  swCode = replaceExact(
    swCode,
    `  let body = (upstream.status === 204 || upstream.status === 304) ? null : upstream.body;
  const responseType = headers.get("content-type") || "";
  if (
    body &&
    responseType.includes("text/html") &&
    (url.pathname === "/k/" || url.pathname.endsWith(".html"))
  ) {
    let html = await new Response(body).text();
    const embeddedViewportFix = \`<script>(function(){try{if(window.top!==window.self){var s=document.createElement('style');s.textContent='html.tg-ios-standalone #page-chats,html.tg-ios-standalone #auth-pages{top:0!important}html.tg-ios-standalone .media-viewer-topbar{top:0!important}';(document.head||document.documentElement).appendChild(s)}}catch(_){}})();</script>\`;
    html = html.includes("</head>")
      ? html.replace("</head>", \`\${embeddedViewportFix}</head>\`)
      : embeddedViewportFix + html;
    body = html;
  }`,
    `  let body = (upstream.status === 204 || upstream.status === 304) ? null : upstream.body;
  const responseType = (headers.get("content-type") || "").toLowerCase();
  if (BASE_PATH && body && /javascript|ecmascript/.test(responseType)) {
    body = buildSubGuard() + "\\n" + await new Response(body).text();
  } else if (
    body &&
    responseType.includes("text/html") &&
    (subPath === "/k/" || subPath.endsWith(".html"))
  ) {
    let html = prefixTgPaths(await new Response(body).text());
    const guardTag = BASE_PATH ? \`<script>\${buildSubGuard()}</script>\` : "";
    const embeddedViewportFix = \`\${guardTag}<script>(function(){try{if(window.top!==window.self){var s=document.createElement('style');s.textContent='html.tg-ios-standalone #page-chats,html.tg-ios-standalone #auth-pages{top:0!important}html.tg-ios-standalone .media-viewer-topbar{top:0!important}';(document.head||document.documentElement).appendChild(s)}}catch(_){}})();</script>\`;
    html = html.includes("</head>")
      ? html.replace("</head>", \`\${embeddedViewportFix}</head>\`)
      : embeddedViewportFix + html;
    body = html;
  }`,
    'sw html & js rewrite'
  );

  swCode = replaceExact(
    swCode,
    `async function handleProxy(req, url) {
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
}`,
    `async function handleProxy(req, url, subPath) {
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
}`,
    'sw handleProxy'
  );

  await fs.writeFile(path.join(distDir, 'proxy-sw.js'), swCode, 'utf8');

  const loaderHtml = `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <meta name="apple-mobile-web-app-title" content="Telegram" />
  <meta name="theme-color" content="#212121" media="(prefers-color-scheme: dark)" />
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
  <title>Telegram</title>
  <link rel="dns-prefetch" href="https://${PROJECT_REF}.supabase.co" />
  <link rel="preconnect" href="https://${PROJECT_REF}.supabase.co" crossorigin />
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      background: #212121;
      color: #aaa;
      font-family: tahoma, sans-serif;
      display: grid;
      place-items: center;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    @media (prefers-color-scheme: light) {
      html, body { background: #ffffff; color: #555; }
    }
  </style>
</head>
<body>
  <div id="msg">در حال اتصال...</div>
  <script>
    const BASE_PATH = ${JSON.stringify(BASE)};
    const PROJECT_REF = ${JSON.stringify(PROJECT_REF)};
    const ACCESS_KEY = ${JSON.stringify(GATE_KEY)};
    const msg = document.getElementById("msg");

    fetch("https://" + PROJECT_REF + ".supabase.co/functions/v1/tg-proxy/check?__gate=" + encodeURIComponent(ACCESS_KEY), {
      mode: "no-cors",
      cache: "no-store"
    }).catch(() => {});

    (async function boot() {
      if (!("serviceWorker" in navigator)) {
        msg.textContent = "مرورگر از Service Worker پشتیبانی نمی‌کند.";
        return;
      }

      const swUrl = BASE_PATH + "/proxy-sw.js";
      const scope = BASE_PATH + "/";
      const targetUrl = BASE_PATH + "/k/";

      try {
        const reg = await navigator.serviceWorker.register(swUrl, { scope, updateViaCache: "none" });
        if (reg.waiting || reg.installing) {
          const sw = reg.installing || reg.waiting;
          await new Promise((resolve) => {
            sw.addEventListener("statechange", () => {
              if (sw.state === "activated" || sw.state === "redundant") resolve();
            });
          });
        }
        await navigator.serviceWorker.ready;
        location.replace(targetUrl);
      } catch (err) {
        msg.textContent = "خطا در اتصال: " + err.message;
      }
    })();
  </script>
</body>
</html>`;

  await fs.writeFile(path.join(distDir, 'index.html'), loaderHtml, 'utf8');

  const frameCheck = await fs.readFile(path.join(rootDir, 'frame-check.html'), 'utf8');
  await fs.writeFile(path.join(distDir, 'frame-check.html'), frameCheck, 'utf8');
  await fs.mkdir(path.join(distDir, 'auth', 'frame-check'), { recursive: true });
  await fs.writeFile(path.join(distDir, 'auth', 'frame-check', 'index.html'), frameCheck, 'utf8');

  const redirectFallback = `<!doctype html><meta charset="utf-8"><script>location.replace(${JSON.stringify(BASE + '/')});</script>`;
  await fs.mkdir(path.join(distDir, 'k'), { recursive: true });
  await fs.writeFile(path.join(distDir, 'k', 'index.html'), redirectFallback, 'utf8');
  await fs.writeFile(path.join(distDir, '404.html'), redirectFallback, 'utf8');

  console.log(`✅ Telegraph-GateWay fixed and built for "${BASE || '/'}"`);
}

build().catch((err) => {
  console.error('❌ Build failed:', err);
  process.exit(1);
});
