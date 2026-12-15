/**
 * ZOOMZU Official Website - Cloudflare Worker Router (Recovered Baseline)
 *
 * Reconstructs live production routing behavior observed on https://zoomzumachinery.com:
 * 1. `/`                          -> 301 -> `/en/`
 * 2. `/index.html`                -> 200 (serves root /index.html)
 * 3. `/<lang>/index.html`         -> 301 -> `/<lang>/`
 * 4. `/<lang>/<slug>.html`        -> if /<lang>/<slug>.html exists (and not 404.html): 301 -> `/<lang>/<slug>`
 *                                    else: 404 (serves /<lang>/404.html)
 * 5. `/<lang>/`                   -> 200 (serves /<lang>/index.html)
 * 6. `/<lang>/<slug>`             -> 200 (serves /<lang>/<slug>.html)
 * 7. `/assets/*`, `/sitemap.xml`, `/robots.txt`, `/404.html`, `/<lang>/404.html` -> 200 static asset
 * 8. Unmatched paths under `/<lang>/...` -> 404 (serves /<lang>/404.html)
 *    All other unmatched paths           -> 404 (serves /404.html)
 */

const LANGS = new Set([
  "en", "zh", "hi", "es", "ar", "ru",
  "tr", "vi", "id", "th", "ur", "ko"
]);

function redirect301(url, pathname) {
  const target = new URL(url.toString());
  target.pathname = pathname;
  return Response.redirect(target.toString(), 301);
}

async function fetchAsset(env, request, pathname) {
  const assetUrl = new URL(request.url);
  assetUrl.pathname = pathname;
  const assetReq = new Request(assetUrl.toString(), {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: request.headers
  });
  return env.ASSETS.fetch(assetReq);
}

async function serve404(env, request, lang) {
  const candidates = lang ? [`/${lang}/404.html`, "/404.html"] : ["/404.html"];
  for (const path of candidates) {
    const res = await fetchAsset(env, request, path);
    if (res.ok) {
      const headers = new Headers(res.headers);
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "text/html; charset=utf-8");
      }
      return new Response(request.method === "HEAD" ? null : res.body, {
        status: 404,
        statusText: "Not Found",
        headers
      });
    }
  }
  return new Response("404 Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Root redirect: / -> /en/
    if (pathname === "/") {
      return redirect301(url, "/en/");
    }

    // Parse language prefix only when followed by "/" (live /<lang> without slash returns root 404)
    const langMatch = pathname.match(/^\/([a-z]{2})\/(.*)$/);
    const lang = langMatch && LANGS.has(langMatch[1]) ? langMatch[1] : null;
    const rest = lang ? langMatch[2] : null;

    if (lang !== null) {
      // 2. Language home: /<lang>/ -> /<lang>/index.html
      if (rest === "") {
        const res = await fetchAsset(env, request, `/${lang}/index.html`);
        return res.ok ? res : serve404(env, request, lang);
      }

      // 3. /<lang>/index.html -> 301 /<lang>/
      if (rest === "index.html") {
        return redirect301(url, `/${lang}/`);
      }

      // 4. /<lang>/404.html -> 200 direct
      if (rest === "404.html") {
        const res = await fetchAsset(env, request, `/${lang}/404.html`);
        return res.ok ? res : serve404(env, request, lang);
      }

      // 5. /<lang>/<slug>.html -> 301 /<lang>/<slug> if page exists, else 404
      if (rest.endsWith(".html") && !rest.includes("/")) {
        const check = await fetchAsset(env, request, `/${lang}/${rest}`);
        if (check.ok) {
          const cleanSlug = rest.slice(0, -5);
          return redirect301(url, `/${lang}/${cleanSlug}`);
        }
        return serve404(env, request, lang);
      }

      // 6. Clean URL /<lang>/<slug> (no trailing slash, no extension) -> /<lang>/<slug>.html
      if (!rest.endsWith("/") && !rest.includes("/") && !rest.includes(".")) {
        const res = await fetchAsset(env, request, `/${lang}/${rest}.html`);
        return res.ok ? res : serve404(env, request, lang);
      }

      // 7. Any other file under /<lang>/... (or trailing slash like /en/cases/) -> try exact asset else lang 404
      if (!rest.endsWith("/")) {
        const direct = await fetchAsset(env, request, pathname);
        if (direct.ok) return direct;
      }
      return serve404(env, request, lang);
    }

    // 8. Static assets & root files (/assets/*, /sitemap.xml, /robots.txt, /index.html, /404.html)
    const direct = await fetchAsset(env, request, pathname);
    if (direct.ok) {
      return direct;
    }

    // 9. Root 404 fallback
    return serve404(env, request, null);
  }
};
