/**
 * ZOOMZU Official Website - Cloudflare Worker
 *
 * Capabilities:
 * 1. Exact production static routing (12 languages, clean URLs, 301 .html strip, per-lang 404)
 * 2. Root /favicon.ico -> serves /assets/favicon.ico (fixes root 404)
 * 3. Optional GA4 & Google Search Console meta injection via env vars (HTMLRewriter; no-op when empty)
 * 4. POST /api/inquiry -> validation, honeypot + per-IP rate limiting, dual-channel delivery:
 *    - Channel 1: Feishu Bot Interactive Card (FEISHU_WEBHOOK_URL + optional FEISHU_WEBHOOK_SECRET)
 *    - Channel 2: Zhongzhu CRM endpoint (CRM_INQUIRY_ENDPOINT + optional CRM_API_TOKEN)
 *                 with Cloudflare KV retry queue fallback (INQUIRY_KV)
 *    - Alerting on any channel failure; never returns fake success.
 */

const LANGS = new Set([
  "en", "zh", "hi", "es", "ar", "ru",
  "tr", "vi", "id", "th", "ur", "ko"
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LIMITS = {
  name: 120,
  email: 200,
  country: 100,
  company: 160,
  whatsapp: 80,
  product: 160,
  messageMin: 5,
  messageMax: 3000,
  sourceUrl: 500,
  lang: 16
};

// In-memory rate-limit fallback when INQUIRY_KV is not bound
const memoryRateMap = new Map();

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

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

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectAnalyticsIfConfigured(response, env, method) {
  if (method === "HEAD" || !response.ok) return response;
  const ct = response.headers.get("Content-Type") || "";
  if (!ct.toLowerCase().includes("text/html")) return response;

  const ga4Id = (env.GA4_MEASUREMENT_ID || "").trim();
  const gscToken = (env.GSC_VERIFICATION_TOKEN || "").trim();
  if (!ga4Id && !gscToken) return response;

  let snippet = "";
  if (gscToken) {
    snippet += `\n<meta name="google-site-verification" content="${escapeHtmlAttr(gscToken)}">`;
  }
  if (ga4Id && /^G-[A-Z0-9]+$/i.test(ga4Id)) {
    const safeId = escapeHtmlAttr(ga4Id);
    snippet += `\n<script async src="https://www.googletagmanager.com/gtag/js?id=${safeId}"></script>` +
      `<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${safeId}');</script>`;
  }
  if (!snippet) return response;

  if (typeof HTMLRewriter !== "undefined") {
    return new HTMLRewriter()
      .on("head", {
        element(el) {
          el.append(snippet, { html: true });
        }
      })
      .transform(response);
  }
  return response;
}

function formatBeijingTime(date) {
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ` +
    `${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())} (UTC+8)`;
}

function generateInquiryId(now) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `INQ-${stamp}-${rand}`;
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "127.0.0.1";
}

async function checkRateLimit(env, ip) {
  const maxReq = Math.max(1, parseInt(env.RATE_LIMIT_MAX || "5", 10) || 5);
  const windowSec = Math.max(60, parseInt(env.RATE_LIMIT_WINDOW_SEC || "600", 10) || 600);
  const nowSec = Math.floor(Date.now() / 1000);

  if (env.INQUIRY_KV) {
    const key = `ratelimit:${ip}`;
    try {
      const raw = await env.INQUIRY_KV.get(key);
      let rec = raw ? JSON.parse(raw) : { count: 0, resetAt: nowSec + windowSec };
      if (nowSec >= rec.resetAt) {
        rec = { count: 0, resetAt: nowSec + windowSec };
      }
      if (rec.count >= maxReq) {
        return { allowed: false, retryAfter: Math.max(1, rec.resetAt - nowSec) };
      }
      rec.count += 1;
      const ttl = Math.max(60, rec.resetAt - nowSec);
      await env.INQUIRY_KV.put(key, JSON.stringify(rec), { expirationTtl: ttl });
      return { allowed: true, remaining: maxReq - rec.count };
    } catch (err) {
      console.error("KV rate limit error, falling back to memory:", err);
    }
  }

  // In-memory fallback
  let rec = memoryRateMap.get(ip);
  if (!rec || nowSec >= rec.resetAt) {
    rec = { count: 0, resetAt: nowSec + windowSec };
  }
  if (rec.count >= maxReq) {
    return { allowed: false, retryAfter: Math.max(1, rec.resetAt - nowSec) };
  }
  rec.count += 1;
  memoryRateMap.set(ip, rec);
  return { allowed: true, remaining: maxReq - rec.count };
}

function cleanField(val, maxLen) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen + 1);
}

function validateInquiryPayload(body) {
  if (!body || typeof body !== "object") {
    return { error: "Invalid JSON payload", code: "INVALID_JSON" };
  }

  // Honeypot check
  const honeypot = typeof body.website === "string" ? body.website.trim() : "";
  if (honeypot.length > 0) {
    return { error: "Spam detected", code: "SPAM_DETECTED", status: 400 };
  }

  const name = cleanField(body.name, LIMITS.name);
  const email = cleanField(body.email, LIMITS.email);
  const country = cleanField(body.country, LIMITS.country);
  const message = cleanField(body.message, LIMITS.messageMax);
  const company = cleanField(body.company, LIMITS.company);
  const whatsapp = cleanField(body.whatsapp, LIMITS.whatsapp);
  const product = cleanField(body.product, LIMITS.product);
  const source_url = cleanField(body.source_url, LIMITS.sourceUrl);
  const lang = cleanField(body.lang, LIMITS.lang) || "en";

  if (!name) return { error: "Name is required", code: "VALIDATION_ERROR", field: "name" };
  if (name.length > LIMITS.name) return { error: `Name exceeds ${LIMITS.name} characters`, code: "VALIDATION_ERROR", field: "name" };

  if (!email) return { error: "Email is required", code: "VALIDATION_ERROR", field: "email" };
  if (email.length > LIMITS.email || !EMAIL_RE.test(email)) {
    return { error: "Invalid email format", code: "VALIDATION_ERROR", field: "email" };
  }

  if (!country) return { error: "Country is required", code: "VALIDATION_ERROR", field: "country" };
  if (country.length > LIMITS.country) return { error: `Country exceeds ${LIMITS.country} characters`, code: "VALIDATION_ERROR", field: "country" };

  if (!message || message.length < LIMITS.messageMin) {
    return { error: `Message must be at least ${LIMITS.messageMin} characters`, code: "VALIDATION_ERROR", field: "message" };
  }
  if (message.length > LIMITS.messageMax) {
    return { error: `Message exceeds ${LIMITS.messageMax} characters`, code: "VALIDATION_ERROR", field: "message" };
  }

  if (company.length > LIMITS.company) return { error: "Company too long", code: "VALIDATION_ERROR", field: "company" };
  if (whatsapp.length > LIMITS.whatsapp) return { error: "WhatsApp/Phone too long", code: "VALIDATION_ERROR", field: "whatsapp" };
  if (product.length > LIMITS.product) return { error: "Product too long", code: "VALIDATION_ERROR", field: "product" };

  return {
    data: {
      name,
      email,
      country,
      company,
      whatsapp,
      product,
      message,
      source_url,
      lang: LANGS.has(lang) ? lang : "en"
    }
  };
}

async function signFeishu(secret, timestamp) {
  const stringToSign = `${timestamp}\n${secret}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(stringToSign),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new Uint8Array(0));
  const bytes = new Uint8Array(sig);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function sendFeishuCard(env, inquiry, alertNote = "") {
  const webhook = (env.FEISHU_WEBHOOK_URL || "").trim();
  if (!webhook) {
    return { ok: false, error: "FEISHU_WEBHOOK_URL not configured" };
  }

  const isAlert = Boolean(alertNote);
  const fields = [
    `**线索编号**：${inquiry.id}`,
    `**姓名**：${inquiry.name}`,
    `**国家/地区**：${inquiry.country}`,
    `**邮箱**：${inquiry.email}`,
    inquiry.company ? `**公司**：${inquiry.company}` : null,
    inquiry.whatsapp ? `**WhatsApp/电话**：${inquiry.whatsapp}` : null,
    inquiry.product ? `**意向产品**：${inquiry.product}` : null,
    `**语言**：${inquiry.lang}`,
    `**来源页面**：${inquiry.source_url || "(unknown)"}`,
    `**提交时间**：${inquiry.submitted_at_bj}`,
    `**留言内容**：\n${inquiry.message}`
  ].filter(Boolean);

  if (alertNote) {
    fields.unshift(`> **⚠️ 通道告警**：${alertNote}\n`);
  }

  const payload = {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: isAlert ? "red" : "blue",
        title: {
          tag: "plain_text",
          content: isAlert
            ? `⚠️ ZOOMZU 询盘通道告警 · ${inquiry.id}`
            : `📩 ZOOMZU 官网新询盘 · ${inquiry.country} · ${inquiry.name}`
        }
      },
      elements: [
        {
          tag: "markdown",
          content: fields.join("\n")
        }
      ]
    }
  };

  const secret = (env.FEISHU_WEBHOOK_SECRET || "").trim();
  if (secret) {
    const ts = String(Math.floor(Date.now() / 1000));
    payload.timestamp = ts;
    payload.sign = await signFeishu(secret, ts);
  }

  try {
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch (_) {}
    const code = parsed.code ?? parsed.StatusCode;
    if (res.ok && (code === 0 || code === undefined)) {
      return { ok: true, status: res.status };
    }
    return { ok: false, status: res.status, error: `Feishu rejected: ${text.slice(0, 200)}` };
  } catch (err) {
    return { ok: false, error: `Feishu network error: ${err.message || err}` };
  }
}

async function deliverToCrmOrQueue(env, inquiry) {
  const endpoint = (env.CRM_INQUIRY_ENDPOINT || "").trim();
  let crmAttemptError = null;

  if (endpoint) {
    try {
      const headers = { "Content-Type": "application/json; charset=utf-8" };
      const token = (env.CRM_API_TOKEN || "").trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;

      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(inquiry)
      });
      if (res.ok) {
        // Also archive audit copy in KV if bound
        if (env.INQUIRY_KV) {
          try {
            await env.INQUIRY_KV.put(`inquiry:${inquiry.id}`, JSON.stringify({
              status: "synced",
              synced_at: new Date().toISOString(),
              inquiry
            }));
          } catch (_) {}
        }
        return { ok: true, mode: "synced", status: res.status };
      }
      const errText = (await res.text()).slice(0, 200);
      crmAttemptError = `CRM HTTP ${res.status}: ${errText}`;
    } catch (err) {
      crmAttemptError = `CRM network error: ${err.message || err}`;
    }
  } else {
    crmAttemptError = "CRM_INQUIRY_ENDPOINT not configured";
  }

  // Fallback: persist to Cloudflare KV retry queue
  if (env.INQUIRY_KV) {
    const queueKey = `retry:${Date.now()}:${inquiry.id}`;
    const record = {
      status: "pending_retry",
      queued_at: new Date().toISOString(),
      attempts: endpoint ? 1 : 0,
      last_error: crmAttemptError,
      inquiry
    };
    try {
      await env.INQUIRY_KV.put(queueKey, JSON.stringify(record));
      return {
        ok: true,
        mode: "queued",
        queue_key: queueKey,
        warning: endpoint ? `获客系统入库失败（${crmAttemptError}），已写入 KV 重试队列（${queueKey}）` : null
      };
    } catch (err) {
      return {
        ok: false,
        mode: "failed",
        error: `CRM failed (${crmAttemptError}) & KV queue write failed (${err.message || err})`
      };
    }
  }

  return {
    ok: false,
    mode: "failed",
    error: `${crmAttemptError}; INQUIRY_KV retry queue not bound`
  };
}

async function handleInquiryPost(request, env) {
  const origin = request.headers.get("Origin") || "";
  const corsHeaders = origin ? {
    "Access-Control-Allow-Origin": origin,
    "Vary": "Origin"
  } : {};

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400"
      }
    });
  }

  if (request.method !== "POST") {
    return jsonResponse({ ok: false, code: "METHOD_NOT_ALLOWED", message: "Only POST is allowed" }, 405, corsHeaders);
  }

  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!ct.includes("application/json")) {
    return jsonResponse({ ok: false, code: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be application/json" }, 415, corsHeaders);
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return jsonResponse({ ok: false, code: "INVALID_JSON", message: "Malformed JSON body" }, 400, corsHeaders);
  }

  const validated = validateInquiryPayload(body);
  if (validated.error) {
    return jsonResponse(
      { ok: false, code: validated.code, field: validated.field || null, message: validated.error },
      validated.status || 400,
      corsHeaders
    );
  }

  const clientIp = getClientIp(request);
  const rl = await checkRateLimit(env, clientIp);
  if (!rl.allowed) {
    return jsonResponse(
      { ok: false, code: "RATE_LIMITED", message: "Too many requests. Please try again later.", retry_after: rl.retryAfter },
      429,
      { ...corsHeaders, "Retry-After": String(rl.retryAfter) }
    );
  }

  const now = new Date();
  const inquiry = {
    id: generateInquiryId(now),
    ...validated.data,
    source_url: validated.data.source_url || request.headers.get("Referer") || "",
    client_ip: clientIp,
    submitted_at: now.toISOString(),
    submitted_at_bj: formatBeijingTime(now)
  };

  // Channel 2 first so Feishu card can include CRM/queue status or alert immediately
  const crmRes = await deliverToCrmOrQueue(env, inquiry);

  // Build alert note if Channel 2 degraded or failed
  let alertNote = "";
  if (!crmRes.ok) {
    alertNote = `获客系统入库与 KV 队列均失败：${crmRes.error}`;
  } else if (crmRes.warning) {
    alertNote = crmRes.warning;
  }

  // Channel 1: Feishu Bot Interactive Card
  const feishuRes = await sendFeishuCard(env, inquiry, alertNote);

  // Strict no-fake-success policy:
  // Both channels must succeed (Channel 1 sent AND Channel 2 synced or safely queued in KV).
  // If Feishu fails OR Channel 2 fails completely, return 502 so user gets a retryable error.
  if (!feishuRes.ok || !crmRes.ok) {
    console.error("Inquiry delivery partial/total failure", {
      id: inquiry.id,
      feishu: feishuRes,
      crm: crmRes
    });
    // Record alert flag in KV if Feishu failed while KV is available
    if (!feishuRes.ok && env.INQUIRY_KV) {
      try {
        await env.INQUIRY_KV.put(`alert:feishu:${inquiry.id}`, JSON.stringify({
          id: inquiry.id,
          feishu_error: feishuRes.error,
          crm_result: crmRes,
          at: now.toISOString()
        }));
      } catch (_) {}
    }
    return jsonResponse(
      {
        ok: false,
        id: inquiry.id,
        code: "DELIVERY_FAILED",
        message: "Failed to deliver inquiry completely. Please retry or contact us via email/WhatsApp.",
        channels: {
          feishu: feishuRes.ok ? "sent" : "failed",
          crm: crmRes.ok ? crmRes.mode : "failed"
        }
      },
      502,
      corsHeaders
    );
  }

  return jsonResponse(
    {
      ok: true,
      id: inquiry.id,
      channels: {
        feishu: "sent",
        crm: crmRes.mode
      }
    },
    200,
    corsHeaders
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 0. Inquiry backend API
    if (pathname === "/api/inquiry") {
      return handleInquiryPost(request, env);
    }

    // 0.5 Root /favicon.ico -> proxy /assets/favicon.ico to fix 404
    if (pathname === "/favicon.ico") {
      const ico = await fetchAsset(env, request, "/assets/favicon.ico");
      if (ico.ok) return ico;
      const png = await fetchAsset(env, request, "/assets/favicon.png");
      if (png.ok) return png;
    }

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
        return res.ok ? injectAnalyticsIfConfigured(res, env, request.method) : serve404(env, request, lang);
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
        return res.ok ? injectAnalyticsIfConfigured(res, env, request.method) : serve404(env, request, lang);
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
