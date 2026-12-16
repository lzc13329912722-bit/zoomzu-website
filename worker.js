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

  const productLabel = (inquiry.product || "").trim() || "ZOOMZU foundry equipment";
  const waDigits = String(inquiry.whatsapp || "").replace(/[^\d]/g, "");
  const actions = [];

  if (waDigits.length >= 6) {
    const waText = `Hello ${inquiry.name}, thank you for your inquiry on ZOOMZU regarding ${productLabel}. How can we assist you further?`;
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "💬 WhatsApp 联系" },
      type: "primary",
      url: `https://wa.me/${waDigits}?text=${encodeURIComponent(waText)}`
    });
  }

  const mailSubject = `Re: your inquiry about ${productLabel}`;
  actions.push({
    tag: "button",
    text: { tag: "plain_text", content: "✉️ 邮件联系" },
    type: actions.length > 0 ? "default" : "primary",
    url: `mailto:${encodeURIComponent(inquiry.email)}?subject=${encodeURIComponent(mailSubject)}`
  });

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
        },
        {
          tag: "hr"
        },
        {
          tag: "action",
          actions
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

async function computeInquiryDedupKey(email, product, message) {
  const normEmail = String(email || "").trim().toLowerCase();
  const normProd = String(product || "").trim().replace(/\s+/g, " ");
  const normMsg = String(message || "").trim().replace(/\s+/g, " ").slice(0, 300);
  const enc = new TextEncoder();
  const hashBuf = await crypto.subtle.digest("SHA-256", enc.encode(`${normEmail}|${normProd}|${normMsg}`));
  const hex = Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, "0")).join("");
  return `wi_${hex.slice(0, 24)}`;
}

function buildCrmPayload(inquiry, dedupKey) {
  return {
    id: inquiry.id,
    inquiry_id: inquiry.id,
    source: "website-inquiry",
    platform: "website-inquiry",
    dedup_key: dedupKey,
    source_id: dedupKey,
    name: inquiry.name,
    company: inquiry.company || "",
    email: String(inquiry.email || "").trim().toLowerCase(),
    country: inquiry.country,
    whatsapp: inquiry.whatsapp || "",
    product: inquiry.product || "",
    message: inquiry.message,
    source_url: inquiry.source_url || "",
    lang: inquiry.lang || "en",
    submitted_at: inquiry.submitted_at,
    submitted_at_bj: inquiry.submitted_at_bj
  };
}

async function deliverToCrmOrQueue(env, inquiry) {
  const endpoint = (env.CRM_INQUIRY_ENDPOINT || "").trim();
  const dedupKey = await computeInquiryDedupKey(inquiry.email, inquiry.product, inquiry.message);
  const crmPayload = buildCrmPayload(inquiry, dedupKey);
  let crmAttemptError = null;

  if (endpoint) {
    try {
      const headers = { "Content-Type": "application/json; charset=utf-8" };
      const token = (env.CRM_API_TOKEN || "").trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;

      const fetchOpts = {
        method: "POST",
        headers,
        body: JSON.stringify(crmPayload)
      };
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        fetchOpts.signal = AbortSignal.timeout(8000);
      }

      const res = await fetch(endpoint, fetchOpts);
      const resText = await res.text();
      let resJson = {};
      try { resJson = JSON.parse(resText); } catch (_) {}

      if (res.ok) {
        const isDup = resJson && resJson.duplicate === true;
        const mode = isDup ? "synced_duplicate" : "synced";
        // Archive audit copy in KV if bound (no retry needed for synced or duplicate:true)
        if (env.INQUIRY_KV) {
          try {
            await env.INQUIRY_KV.put(`inquiry:${inquiry.id}`, JSON.stringify({
              status: mode,
              duplicate: isDup,
              synced_at: new Date().toISOString(),
              dedup_key: dedupKey,
              crm_payload: crmPayload,
              inquiry
            }));
          } catch (_) {}
        }
        return { ok: true, mode, duplicate: isDup, status: res.status, dedup_key: dedupKey };
      }
      crmAttemptError = `CRM HTTP ${res.status}: ${resText.slice(0, 200)}`;
    } catch (err) {
      crmAttemptError = `CRM network/timeout error: ${err.message || err}`;
    }
  } else {
    crmAttemptError = "CRM_INQUIRY_ENDPOINT not configured";
  }

  // Fallback: persist to Cloudflare KV retry queue (with standardized CRM payload)
  if (env.INQUIRY_KV) {
    const queueKey = `retry:${Date.now()}:${inquiry.id}`;
    const record = {
      status: "pending_retry",
      queued_at: new Date().toISOString(),
      attempts: endpoint ? 1 : 0,
      last_error: crmAttemptError,
      dedup_key: dedupKey,
      crm_payload: crmPayload,
      inquiry
    };
    try {
      await env.INQUIRY_KV.put(queueKey, JSON.stringify(record));
      return {
        ok: true,
        mode: "queued",
        queue_key: queueKey,
        dedup_key: dedupKey,
        warning: endpoint ? `获客系统入库失败（${crmAttemptError}），已写入 KV 重试队列（${queueKey}）` : null
      };
    } catch (err) {
      return {
        ok: false,
        mode: "failed",
        dedup_key: dedupKey,
        error: `CRM failed (${crmAttemptError}) & KV queue write failed (${err.message || err})`
      };
    }
  }

  return {
    ok: false,
    mode: "failed",
    dedup_key: dedupKey,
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
      dedup_key: crmRes.dedup_key || null,
      channels: {
        feishu: "sent",
        crm: crmRes.mode
      }
    },
    200,
    corsHeaders
  );
}

function generateDraftId(now) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `CMS-${stamp}-${rand}`;
}

function checkCmsAuth(request, env) {
  const configured = (env.CMS_ADMIN_TOKEN || "").trim();
  if (!configured) {
    return { ok: false, status: 503, error: "CMS_ADMIN_TOKEN not configured" };
  }
  const provided = (request.headers.get("X-CMS-Token") || "").trim();
  if (!provided || provided !== configured) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  return { ok: true };
}

function parseFeishuMessageContent(msgType, rawContent) {
  let parsed = {};
  try { parsed = JSON.parse(rawContent || "{}"); } catch (_) {}
  const attachments = [];
  let text = "";
  if (msgType === "text") {
    text = parsed.text || "";
  } else if (msgType === "image" && parsed.image_key) {
    attachments.push({ type: "image", key: parsed.image_key });
  } else if ((msgType === "media" || msgType === "file") && parsed.file_key) {
    attachments.push({ type: msgType, key: parsed.file_key, image_key: parsed.image_key || null, file_name: parsed.file_name || "" });
  } else if (msgType === "post") {
    const blocks = [];
    const postRoot = parsed.zh_cn || parsed.en_us || parsed;
    if (postRoot.title) blocks.push(postRoot.title);
    const lines = Array.isArray(postRoot.content) ? postRoot.content : [];
    for (const line of lines) {
      if (!Array.isArray(line)) continue;
      for (const node of line) {
        if (node.tag === "text" && node.text) blocks.push(node.text);
        if (node.tag === "img" && node.image_key) attachments.push({ type: "image", key: node.image_key });
        if (node.tag === "media" && node.file_key) attachments.push({ type: "media", key: node.file_key });
      }
    }
    text = blocks.join("\n").trim();
  }
  return { text: text.trim(), attachments };
}

async function handleCmsFeishuEvent(request, env) {
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  }
  let body;
  try { body = await request.json(); } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }

  const expectedToken = (env.FEISHU_VERIFICATION_TOKEN || "").trim();
  const incomingToken = body.token || (body.header && body.header.token) || "";
  if (expectedToken && incomingToken !== expectedToken) {
    return jsonResponse({ ok: false, error: "Invalid verification token" }, 403);
  }

  // Feishu URL verification handshake
  if (body.type === "url_verification" && body.challenge) {
    return jsonResponse({ challenge: body.challenge }, 200);
  }

  if (!env.CONTENT_KV) {
    return jsonResponse({ ok: false, error: "CONTENT_KV not bound" }, 503);
  }

  const eventType = (body.header && body.header.event_type) || "";
  if (eventType === "card.action.trigger" || (body.action && body.action.value)) {
    return handleCmsFeishuCardFromBody(body, env, "event_endpoint");
  }
  if (eventType !== "im.message.receive_v1") {
    return jsonResponse({ ok: true, ignored: true, event_type: eventType }, 200);
  }

  const ev = body.event || {};
  const msg = ev.message || {};
  const senderObj = ev.sender || {};
  const sender = senderObj.sender_id || {};
  const senderType = String(senderObj.sender_type || "").toLowerCase();
  const msgType = String(msg.message_type || "").toLowerCase();
  const chatId = String(msg.chat_id || "").trim();
  const messageId = String(msg.message_id || "").trim();

  // 1. Filter bot/app/system senders to prevent self-trigger loops
  if (senderType && senderType !== "user") {
    return jsonResponse({ ok: true, ignored: true, reason: "non_user_sender", sender_type: senderType }, 200);
  }

  // 2. Allow only intake content message types (block interactive cards, system notices, etc.)
  const ALLOWED_MSG_TYPES = new Set(["text", "image", "media", "file", "post"]);
  if (!ALLOWED_MSG_TYPES.has(msgType)) {
    return jsonResponse({ ok: true, ignored: true, reason: "ignored_message_type", message_type: msgType }, 200);
  }

  // 3. Enforce chat_id allowlist when CMS_ALLOWED_CHAT_IDS is configured
  const allowRaw = (env.CMS_ALLOWED_CHAT_IDS || "").trim();
  if (allowRaw) {
    const allowedChats = new Set(allowRaw.split(",").map((s) => s.trim()).filter(Boolean));
    if (!chatId || !allowedChats.has(chatId)) {
      return jsonResponse({ ok: true, ignored: true, reason: "chat_not_allowed" }, 200);
    }
  }

  // 4. Idempotency: deduplicate by message_id (7-day TTL)
  if (messageId) {
    const dedupKey = `dedup:msg:${messageId}`;
    const existingId = await env.CONTENT_KV.get(dedupKey);
    if (existingId) {
      return jsonResponse({ ok: true, duplicate: true, id: existingId }, 200);
    }
  }

  const now = new Date();
  const draftId = generateDraftId(now);
  const parsed = parseFeishuMessageContent(msgType || "text", msg.content || "{}");

  const record = {
    id: draftId,
    status: "pending_draft",
    source: {
      channel: "feishu_group",
      message_id: messageId,
      chat_id: chatId,
      sender_open_id: sender.open_id || "",
      sender_user_id: sender.user_id || "",
      received_at: now.toISOString(),
      received_at_bj: formatBeijingTime(now)
    },
    raw: {
      message_type: msgType || "text",
      text: parsed.text,
      attachments: parsed.attachments
    },
    review: null,
    published: null
  };

  await env.CONTENT_KV.put(`draft:${draftId}`, JSON.stringify(record));
  if (messageId) {
    await env.CONTENT_KV.put(`dedup:msg:${messageId}`, draftId, { expirationTtl: 604800 });
  }
  // Cloud auto-ack card via Worker FEISHU_WEBHOOK_URL secret (non-blocking if not configured)
  if ((env.FEISHU_WEBHOOK_URL || "").trim()) {
    await sendFeishuRawCard(env, {
      config: { wide_screen_mode: true },
      header: {
        template: "blue",
        title: { tag: "plain_text", content: `📥 已收到官网素材进料 · ${draftId}` }
      },
      elements: [
        {
          tag: "markdown",
          content: `**时间**：${record.source.received_at_bj}\n**消息类型**：${record.raw.message_type}\n**附件数量**：${record.raw.attachments.length}\n**状态**：已入池 \`CONTENT_KV\`，待 AI 成稿后推送确认卡片。`
        }
      ]
    });
  }
  return jsonResponse({ ok: true, id: draftId, status: record.status }, 200);
}

async function handleCmsFeishuCard(request, env) {
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  }
  let body;
  try { body = await request.json(); } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }

  const expectedToken = (env.FEISHU_VERIFICATION_TOKEN || "").trim();
  const incomingToken = body.token || (body.header && body.header.token) || "";
  if (expectedToken && incomingToken !== expectedToken) {
    if (env.CONTENT_KV) {
      try {
        await env.CONTENT_KV.put("debug:feishu_card_last", JSON.stringify({
          ts: new Date().toISOString(), stage: "token_mismatch",
          has_encrypt: Boolean(body.encrypt), has_header: Boolean(body.header), has_action: Boolean(body.action)
        }), { expirationTtl: 3600 });
      } catch (_) {}
    }
    return jsonResponse({ ok: false, error: "Invalid verification token" }, 403);
  }

  if (body.type === "url_verification" && body.challenge) {
    return jsonResponse({ challenge: body.challenge }, 200);
  }

  return handleCmsFeishuCardFromBody(body, env, "card_endpoint");
}

async function handleCmsFeishuCardFromBody(body, env, sourceTag) {
  const actionVal = (body.action && body.action.value) || (body.event && body.event.action && body.event.action.value) || {};
  const draftId = String(actionVal.draft_id || "").trim();
  const decision = String(actionVal.decision || "").trim();

  // Route Zoomzu acquisition card callbacks (value.a present, no draft_id) to Zoomzu feishu-bot bridge
  if (!draftId && actionVal && typeof actionVal.a === "string" && actionVal.a.trim()) {
    const bridgeUrl = (env.ZOOMZU_CARD_CALLBACK_URL || "").trim();
    if (!bridgeUrl) {
      return jsonResponse({ toast: { type: "warning", content: "获客回调桥未配置，请联系管理员" } }, 200);
    }
    try {
      const fwdHeaders = { "Content-Type": "application/json" };
      const bridgeSecret = (env.ZOOMZU_CARD_CALLBACK_SECRET || "").trim();
      if (bridgeSecret) fwdHeaders["X-Zoomzu-Card-Secret"] = bridgeSecret;
      const fwdRes = await fetch(bridgeUrl, {
        method: "POST",
        headers: fwdHeaders,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2500)
      });
      const fwdText = await fwdRes.text();
      if (env.CONTENT_KV) {
        try {
          await env.CONTENT_KV.put("debug:feishu_card_last", JSON.stringify({
            ts: new Date().toISOString(), source: sourceTag, stage: "forwarded",
            act: actionVal.a, status: fwdRes.status, resp_preview: fwdText.slice(0, 120)
          }), { expirationTtl: 3600 });
        } catch (_) {}
      }
      return new Response(fwdText, {
        status: fwdRes.ok ? 200 : fwdRes.status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    } catch (err) {
      if (env.CONTENT_KV) {
        try {
          await env.CONTENT_KV.put("debug:feishu_card_last", JSON.stringify({
            ts: new Date().toISOString(), source: sourceTag, stage: "forward_error",
            act: actionVal.a, err: String(err && err.message || err).slice(0, 160)
          }), { expirationTtl: 3600 });
        } catch (_) {}
      }
      return jsonResponse({ toast: { type: "error", content: "获客系统回调超时，请稍后重试" } }, 200);
    }
  }

  if (env.CONTENT_KV) {
    try {
      await env.CONTENT_KV.put("debug:feishu_card_last", JSON.stringify({
        ts: new Date().toISOString(), source: sourceTag, stage: "non_zoomzu",
        has_draft_id: Boolean(draftId), keys: Object.keys(actionVal || {})
      }), { expirationTtl: 3600 });
    } catch (_) {}
  }

  if (!env.CONTENT_KV) {
    return jsonResponse({ ok: false, error: "CONTENT_KV not bound" }, 503);
  }

  if (!draftId || !["approve", "reject"].includes(decision)) {
    return jsonResponse({ ok: false, error: "Missing draft_id or invalid decision" }, 400);
  }

  const key = `draft:${draftId}`;
  const raw = await env.CONTENT_KV.get(key);
  if (!raw) {
    return jsonResponse({ ok: false, error: "Draft not found" }, 404);
  }

  const record = JSON.parse(raw);
  const now = new Date();
  const operator = body.open_id || (body.event && body.event.operator && body.event.operator.open_id) || "owner";
  record.status = decision === "approve" ? "approved" : "rejected";
  record.review = {
    decision,
    operator,
    decided_at: now.toISOString(),
    decided_at_bj: formatBeijingTime(now)
  };
  await env.CONTENT_KV.put(key, JSON.stringify(record));

  const approved = decision === "approve";
  return jsonResponse({
    toast: {
      type: approved ? "success" : "info",
      content: approved ? `已确认发布：${draftId}` : `已驳回（不会发布）：${draftId}`
    },
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: approved ? "green" : "grey",
        title: {
          tag: "plain_text",
          content: approved ? `✅ 已确认发布 · ${draftId}` : `❌ 已驳回（不发布）· ${draftId}`
        }
      },
      elements: [
        {
          tag: "markdown",
          content: approved
            ? `**状态**：已由泽昌确认发布（${record.review.decided_at_bj}）\n**下一步**：发布管线将按模板生成 12 语言页面与 sitemap 并上传预览版。`
            : `**状态**：已驳回（${record.review.decided_at_bj}）\n**结果**：该草稿已归档拦截，绝不生成页面、不入列表、不进 sitemap。`
        }
      ]
    }
  }, 200);
}

async function sendFeishuRawCard(env, card) {
  const webhook = (env.FEISHU_WEBHOOK_URL || "").trim();
  if (!webhook) {
    return { ok: false, error: "FEISHU_WEBHOOK_URL not configured" };
  }
  const payload = { msg_type: "interactive", card };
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

function buildCmsReviewCard(draft) {
  const en = (draft.content && draft.content.en) || {};
  const zh = (draft.content && draft.content.zh) || {};
  const kindLabel = draft.kind === "case" ? "案例 (Case)" : "新闻 (News)";
  const attCount = (draft.media && draft.media.length) || (draft.raw && draft.raw.attachments && draft.raw.attachments.length) || 0;
  const checks = draft.compliance || {};
  const checkStr = checks.passed
    ? "✅ 全部通过（隐客户名/无价格/不编数字/British moulding）"
    : `⚠️ 状态：${JSON.stringify(checks.errors || [])}`;

  const md = [
    `**草稿 ID**：\`${draft.id}\``,
    `**判定栏目**：${kindLabel}`,
    `**接收时间**：${(draft.source && draft.source.received_at_bj) || ""}`,
    `**合规硬校验**：${checkStr}`,
    `**附件图片数**：${attCount}`,
    "---",
    `**中文标题**：${zh.title || "(待成稿)"}`,
    `**中文正文**：${zh.body || ""}`,
    "---",
    `**EN Title**：${en.title || "(pending)"}`,
    `**EN Body**：${en.body || ""}`
  ].join("\n");

  return {
    config: { wide_screen_mode: true },
    header: {
      template: "orange",
      title: { tag: "plain_text", content: `📝 官网发布确认 · ${kindLabel} · ${draft.id}` }
    },
    elements: [
      { tag: "markdown", content: md },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "✅ 确认发布" },
            type: "primary",
            value: { draft_id: draft.id, decision: "approve" }
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "❌ 驳回（不发布）" },
            type: "danger",
            value: { draft_id: draft.id, decision: "reject" }
          }
        ]
      }
    ]
  };
}

async function getFeishuTenantToken(env) {
  const appId = (env.FEISHU_APP_ID || "").trim();
  const appSecret = (env.FEISHU_APP_SECRET || "").trim();
  if (!appId || !appSecret) {
    return { ok: false, error: "FEISHU_APP_ID / FEISHU_APP_SECRET not configured" };
  }
  const cacheKey = "sys:feishu_tenant_token";
  if (env.CONTENT_KV) {
    try {
      const cached = await env.CONTENT_KV.get(cacheKey);
      if (cached) return { ok: true, token: cached };
    } catch (_) {}
  }
  try {
    const res = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret })
    });
    const data = await res.json();
    if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
      return { ok: false, error: `Feishu auth failed: ${JSON.stringify(data).slice(0, 200)}` };
    }
    const ttl = Math.max(300, Math.min(5400, (data.expire || 7200) - 600));
    if (env.CONTENT_KV) {
      try { await env.CONTENT_KV.put(cacheKey, data.tenant_access_token, { expirationTtl: ttl }); } catch (_) {}
    }
    return { ok: true, token: data.tenant_access_token };
  } catch (err) {
    return { ok: false, error: `Feishu auth network error: ${err.message || err}` };
  }
}

async function handleCmsFeishuMedia(request, env) {
  if (request.method !== "GET") {
    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  }
  const url = new URL(request.url);
  const messageId = (url.searchParams.get("message_id") || "").trim();
  const fileKey = (url.searchParams.get("file_key") || "").trim();
  const mediaType = (url.searchParams.get("type") || "image").trim();
  if (!messageId || !fileKey) {
    return jsonResponse({ ok: false, error: "Missing message_id or file_key" }, 400);
  }
  const authRes = await getFeishuTenantToken(env);
  if (!authRes.ok) {
    return jsonResponse({ ok: false, error: authRes.error }, 503);
  }
  const feishuUrl = `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${encodeURIComponent(mediaType)}`;
  const res = await fetch(feishuUrl, {
    headers: { "Authorization": `Bearer ${authRes.token}` }
  });
  if (!res.ok) {
    const errTxt = (await res.text()).slice(0, 300);
    return jsonResponse({ ok: false, status: res.status, error: `Feishu media fetch failed: ${errTxt}` }, 502);
  }
  const headers = new Headers();
  headers.set("Content-Type", res.headers.get("Content-Type") || "application/octet-stream");
  headers.set("Cache-Control", "no-store");
  return new Response(res.body, { status: 200, headers });
}

async function handleCmsApi(request, env, pathname) {
  if (pathname === "/api/cms/feishu/event") {
    return handleCmsFeishuEvent(request, env);
  }
  if (pathname === "/api/cms/feishu/card") {
    return handleCmsFeishuCard(request, env);
  }
  if (pathname === "/api/cms/feishu/card/ping") {
    const bridgeUrl = (env.ZOOMZU_CARD_CALLBACK_URL || "").trim();
    const lastDbg = env.CONTENT_KV ? await env.CONTENT_KV.get("debug:feishu_card_last") : null;
    if (!bridgeUrl) return jsonResponse({ ok: false, error: "no_bridge_url", last_debug: lastDbg ? JSON.parse(lastDbg) : null }, 200);
    try {
      const r = await fetch(bridgeUrl + "/health", { signal: AbortSignal.timeout(2500) });
      const txt = await r.text();
      return jsonResponse({ ok: r.ok, status: r.status, body: txt.slice(0, 120), last_debug: lastDbg ? JSON.parse(lastDbg) : null }, 200);
    } catch (e) {
      return jsonResponse({ ok: false, err: String(e && e.message || e).slice(0, 160), last_debug: lastDbg ? JSON.parse(lastDbg) : null }, 200);
    }
  }

  const auth = checkCmsAuth(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }
  if (!env.CONTENT_KV) {
    return jsonResponse({ ok: false, error: "CONTENT_KV not bound" }, 503);
  }

  // GET /api/cms/feishu/media?message_id=...&file_key=...&type=image
  if (pathname === "/api/cms/feishu/media") {
    return handleCmsFeishuMedia(request, env);
  }

  // POST /api/cms/drafts/<id>/send-card (cloud push via Worker FEISHU_WEBHOOK_URL secret)
  const sendCardMatch = pathname.match(/^\/api\/cms\/drafts\/([^/]+)\/send-card$/);
  if (sendCardMatch && request.method === "POST") {
    const draftId = decodeURIComponent(sendCardMatch[1]);
    const raw = await env.CONTENT_KV.get(`draft:${draftId}`);
    if (!raw) {
      return jsonResponse({ ok: false, error: "Draft not found" }, 404);
    }
    const draft = JSON.parse(raw);
    let customCard = null;
    try {
      const body = await request.json();
      if (body && body.card) customCard = body.card;
    } catch (_) {}
    const card = customCard || buildCmsReviewCard(draft);
    const pushRes = await sendFeishuRawCard(env, card);
    if (!pushRes.ok) {
      return jsonResponse({ ok: false, id: draftId, error: pushRes.error }, 502);
    }
    return jsonResponse({ ok: true, id: draftId, pushed: true }, 200);
  }

  // GET /api/cms/drafts
  if (pathname === "/api/cms/drafts" && request.method === "GET") {
    const listed = await env.CONTENT_KV.list({ prefix: "draft:" });
    const items = [];
    for (const k of listed.keys) {
      const val = await env.CONTENT_KV.get(k.name);
      if (val) {
        try { items.push(JSON.parse(val)); } catch (_) {}
      }
    }
    return jsonResponse({ ok: true, count: items.length, drafts: items }, 200);
  }

  // POST /api/cms/intake (create/upsert draft into CONTENT_KV)
  if (pathname === "/api/cms/intake" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch (_) {
      return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
    }
    const now = new Date();
    const id = (body.id && String(body.id).trim()) || generateDraftId(now);
    const record = {
      ...body,
      id,
      status: body.status || "pending_draft",
      updated_at: now.toISOString(),
      updated_at_bj: formatBeijingTime(now)
    };
    await env.CONTENT_KV.put(`draft:${id}`, JSON.stringify(record));
    return jsonResponse({ ok: true, id, status: record.status }, 200);
  }

  return jsonResponse({ ok: false, error: "Unknown CMS endpoint" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 0. Inquiry backend API
    if (pathname === "/api/inquiry") {
      return handleInquiryPost(request, env);
    }

    // 0.2 CMS Feishu Intake & Card Confirmation API
    if (pathname.startsWith("/api/cms/")) {
      return handleCmsApi(request, env, pathname);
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
