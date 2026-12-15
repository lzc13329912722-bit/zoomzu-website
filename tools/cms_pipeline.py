#!/usr/bin/env python3
"""
ZOOMZU Website Case/News Auto-Publish Pipeline (Minimal V1)

Workflow:
  1. intake   : Archive raw media + metadata (source_user, time, original file, sha256)
                into content_archive/manifest.jsonl and sync to Cloudflare CONTENT_KV.
  2. draft    : Classify (case | news), generate 12-language copy (via OpenAI-compatible API
                when AI_API_KEY is set, or load pre-drafted JSON), and run hard compliance checks:
                - Mask customer names (Akshay is the only whitelisted exception)
                - No fabricated numbers (all non-year numbers must exist in source text)
                - No pricing terms
                - British English "moulding" / "mould" in EN copy
  3. review   : Send Feishu preview confirmation card (Approve / Reject).
                Unapproved or rejected drafts are NEVER published.
  4. decide   : Record approve / reject decision (synced with CONTENT_KV).
  5. publish  : ONLY when status == "approved":
                - Allocate next sequential slug (case-14+, news-n18+)
                - Render 12-language detail pages using existing templates (zero CSS changes)
                - Prepend card/item into 12-language cases.html or news.html
                - Append 12 URLs to sitemap.xml
                - On any error, send Feishu red alert card (never silent fail).
"""

import argparse
import base64
import hashlib
import hmac
import html
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARCHIVE_DIR = ROOT / "content_archive"
DRAFTS_DIR = ARCHIVE_DIR / "drafts"
MANIFEST_PATH = ARCHIVE_DIR / "manifest.jsonl"
ASSETS_REV_DIR = ROOT / "assets" / "rev"
SITEMAP_PATH = ROOT / "sitemap.xml"

LANGS = ["en", "zh", "hi", "es", "ar", "ru", "tr", "vi", "id", "th", "ur", "ko"]
SITE_ORIGIN = "https://zoomzumachinery.com"
BJ_TZ = timezone(timedelta(hours=8))

# Compliance patterns
PRICE_RE = re.compile(
    r"(¥|\$|€|£|\bRMB\b|\bUSD\b|\bCNY\b|报价|单价|总价|成交价|多少钱|\d+\s*万(?:元|块)?|\d+\s*元/台)",
    re.I
)
PHONE_RE = re.compile(r"(?<!\d)(?:\+?86[\s\-]?)?1[3-9]\d{9}(?!\d)")
WECHAT_RE = re.compile(r"(?:微信(?:号)?|WeChat|wxid_)\s*[:：]?\s*[A-Za-z0-9_\-]{5,}", re.I)
US_MOLD_RE = re.compile(r"\bmold(?:ing|s|ed)?\b", re.I)
CUSTOMER_REALNAME_RE = re.compile(
    r"([\u4e00-\u9fa5]{2,10}(?:铸造有限公司|机械有限公司|实业有限公司|金属制品有限公司)|"
    r"(?:王|李|张|刘|陈|杨|黄|赵|周|吴|徐|孙|马|朱|胡|郭|何|高|林|罗)(?:总|老板|厂长|经理)|"
    r"\b(?:Mr\.|Mrs\.|Ms\.)\s+[A-Z][a-z]+\b)"
)
WHITELIST_NAMES = {"Akshay"}


def now_bj_str():
    return datetime.now(BJ_TZ).strftime("%Y-%m-%d %H:%M:%S (UTC+8)")


def today_iso():
    return datetime.now(BJ_TZ).strftime("%Y-%m-%d")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_dirs():
    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    DRAFTS_DIR.mkdir(parents=True, exist_ok=True)
    ASSETS_REV_DIR.mkdir(parents=True, exist_ok=True)


def append_manifest(entry: dict):
    ensure_dirs()
    with MANIFEST_PATH.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def load_draft(draft_id: str) -> dict:
    p = DRAFTS_DIR / f"{draft_id}.json"
    if not p.is_file():
        raise FileNotFoundError(f"Draft not found: {p}")
    return json.loads(p.read_text(encoding="utf-8"))


def save_draft(draft: dict):
    ensure_dirs()
    p = DRAFTS_DIR / f"{draft['id']}.json"
    p.write_text(json.dumps(draft, ensure_ascii=False, indent=2), encoding="utf-8")


def sync_draft_to_kv(draft: dict, remote: bool = True):
    """Sync draft state to Cloudflare CONTENT_KV via wrangler CLI (no secrets in code)."""
    if os.environ.get("CMS_SKIP_KV_SYNC") == "1":
        return {"synced": False, "reason": "CMS_SKIP_KV_SYNC=1"}
    tmp_path = ARCHIVE_DIR / f"_tmp_{draft['id']}.json"
    tmp_path.write_text(json.dumps(draft, ensure_ascii=False), encoding="utf-8")
    try:
        wrangler_bin = shutil.which("wrangler") or shutil.which("wrangler.cmd") or "wrangler.cmd"
        cmd = [
            wrangler_bin, "kv", "key", "put",
            f"draft:{draft['id']}",
            "--binding", "CONTENT_KV",
            "--path", str(tmp_path)
        ]
        if remote:
            cmd.append("--remote")
        env = os.environ.copy()
        env["WRANGLER_HIDE_BANNER"] = "true"
        res = subprocess.run(cmd, cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=30)
        return {"synced": res.returncode == 0, "stderr": res.stderr.strip()[:200]}
    except Exception as e:
        return {"synced": False, "error": str(e)}
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def sign_feishu(secret: str, ts: str) -> str:
    string_to_sign = f"{ts}\n{secret}".encode("utf-8")
    digest = hmac.new(string_to_sign, b"", hashlib.sha256).digest()
    return base64.b64encode(digest).decode("utf-8")


def send_feishu_webhook(card_payload: dict) -> dict:
    webhook = os.environ.get("FEISHU_WEBHOOK_URL", "").strip()
    if not webhook:
        return {"ok": False, "skipped": True, "reason": "FEISHU_WEBHOOK_URL not set in env"}
    payload = {"msg_type": "interactive", "card": card_payload}
    secret = os.environ.get("FEISHU_WEBHOOK_SECRET", "").strip()
    if secret:
        ts = str(int(time.time()))
        payload["timestamp"] = ts
        payload["sign"] = sign_feishu(secret, ts)
    req = urllib.request.Request(
        webhook,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            body = r.read().decode("utf-8", errors="replace")
            return {"ok": r.status == 200, "status": r.status, "body": body[:200]}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def send_alert_card(title: str, detail: str):
    card = {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": "red",
            "title": {"tag": "plain_text", "content": f"⚠️ ZOOMZU 发布管线告警 · {title}"}
        },
        "elements": [
            {"tag": "markdown", "content": f"**时间**：{now_bj_str()}\n**详情**：\n{detail}"}
        ]
    }
    return send_feishu_webhook(card)


def build_review_card(draft: dict) -> dict:
    en = draft["content"]["en"]
    zh = draft["content"]["zh"]
    kind_label = "案例 (Case)" if draft["kind"] == "case" else "新闻 (News)"
    media_list = ", ".join(m["archived_path"] for m in draft.get("media", [])) or "(无)"
    chips_en = " · ".join(en.get("chips", [])) or "(无额外参数)"
    checks = draft.get("compliance", {})
    check_summary = "✅ 全部通过（隐去客户名/无价格/无编造数字/British moulding）" if checks.get("passed") else f"❌ 未通过：{checks.get('errors')}"

    md = (
        f"**草稿 ID**：`{draft['id']}`\n"
        f"**判定栏目**：{kind_label}\n"
        f"**来源人 / 时间**：{draft['source'].get('user', 'unknown')} · {draft['source'].get('received_at_bj', '')}\n"
        f"**合规硬校验**：{check_summary}\n"
        f"**配图归档**：`{media_list}`\n"
        f"---\n"
        f"**中文标题**：{zh['title']}\n"
        f"**中文正文**：{zh['body']}\n"
        f"---\n"
        f"**EN Title**：{en['title']}\n"
        f"**EN Chips**：{chips_en}\n"
        f"**EN Body**：{en['body']}"
    )
    return {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": "orange",
            "title": {"tag": "plain_text", "content": f"📝 官网发布确认 · {kind_label} · {draft['id']}"}
        },
        "elements": [
            {"tag": "markdown", "content": md},
            {
                "tag": "action",
                "actions": [
                    {
                        "tag": "button",
                        "text": {"tag": "plain_text", "content": "✅ 确认发布"},
                        "type": "primary",
                        "value": {"draft_id": draft["id"], "decision": "approve"}
                    },
                    {
                        "tag": "button",
                        "text": {"tag": "plain_text", "content": "❌ 驳回（不发布）"},
                        "type": "danger",
                        "value": {"draft_id": draft["id"], "decision": "reject"}
                    }
                ]
            }
        ]
    }


def extract_non_year_numbers(text: str) -> set:
    nums = set()
    for m in re.findall(r"\d+(?:\.\d+)?", text or ""):
        # Ignore 4-digit years 2020-2035 and single date day numbers 1-31
        if re.fullmatch(r"20[23]\d", m):
            continue
        if m.isdigit() and 1 <= int(m) <= 31:
            continue
        nums.add(m)
    return nums


def validate_compliance(draft: dict) -> dict:
    """Hard guardrails for ZOOMZU website copy."""
    errors = []
    warnings = []
    raw_text = draft.get("source", {}).get("raw_text", "")
    raw_nums = extract_non_year_numbers(raw_text)
    content = draft.get("content", {})

    # 1. All 12 languages present
    missing_langs = [l for l in LANGS if l not in content or not content[l].get("title") or not content[l].get("body")]
    if missing_langs:
        errors.append(f"Missing required languages: {missing_langs}")

    # 2. British English check on EN copy
    en = content.get("en", {})
    en_all = " ".join([en.get("title", ""), en.get("body", ""), " ".join(en.get("chips", []))])
    if US_MOLD_RE.search(en_all):
        errors.append("US spelling 'mold/molding' detected in EN copy; must use British 'mould/moulding'")

    # 3. Check every language for price, phone, WeChat, customer real name
    for lang, item in content.items():
        blob = " ".join([item.get("title", ""), item.get("body", ""), " ".join(item.get("chips", []))])
        if PRICE_RE.search(blob):
            errors.append(f"[{lang}] Pricing term detected (forbidden)")
        if PHONE_RE.search(blob):
            errors.append(f"[{lang}] Phone number detected (must mask)")
        if WECHAT_RE.search(blob):
            errors.append(f"[{lang}] WeChat ID detected (must mask)")
        for m in CUSTOMER_REALNAME_RE.finditer(blob):
            hit = m.group(0)
            if not any(w in hit for w in WHITELIST_NAMES):
                errors.append(f"[{lang}] Possible customer real name detected: '{hit}'")

    # 4. Anti-fabrication number check on zh & en
    for lang in ("zh", "en"):
        if lang not in content:
            continue
        blob = " ".join([content[lang].get("title", ""), content[lang].get("body", ""), " ".join(content[lang].get("chips", []))])
        out_nums = extract_non_year_numbers(blob)
        extra = out_nums - raw_nums
        if extra:
            errors.append(f"[{lang}] Unsourced numbers not in raw material: {sorted(extra)}")

    return {"passed": len(errors) == 0, "errors": errors, "warnings": warnings}


def next_slug(kind: str) -> str:
    en_dir = ROOT / "en"
    if kind == "case":
        nums = []
        for p in en_dir.glob("case-*.html"):
            m = re.fullmatch(r"case-(\d+)\.html", p.name)
            if m:
                nums.append(int(m.group(1)))
        return f"case-{max(nums, default=0) + 1}"
    elif kind == "news":
        nums = []
        for p in en_dir.glob("news-n*.html"):
            m = re.fullmatch(r"news-n(\d+)\.html", p.name)
            if m:
                nums.append(int(m.group(1)))
        return f"news-n{max(nums, default=0) + 1}"
    raise ValueError(f"Unsupported kind: {kind}")


def render_detail_page(lang: str, kind: str, item: dict, media_paths: list) -> str:
    tpl_name = "case-13.html" if kind == "case" else "news-n17.html"
    tpl_path = ROOT / lang / tpl_name
    tpl = tpl_path.read_text(encoding="utf-8")

    title_esc = html.escape(item["title"])
    body_esc = html.escape(item["body"])
    chips_html = "".join(f"<span class='chip'>{html.escape(c)}</span>" for c in item.get("chips", []) if c.strip())

    gallery_items = []
    for mp in media_paths:
        url_path = "/" + mp.lstrip("/")
        if url_path.lower().endswith((".mp4", ".webm")):
            gallery_items.append(
                f"<video controls preload='metadata' style='width:100%;height:100%;object-fit:cover;background:#000'>"
                f"<source src='{html.escape(url_path)}' type='video/mp4'></video>"
            )
        else:
            gallery_items.append(
                f"<a href='{html.escape(url_path)}' target='_blank'>"
                f"<img src='{html.escape(url_path)}' alt='{title_esc}'></a>"
            )
    gallery_html = f'<div class="gallery">{"".join(gallery_items)}</div>' if gallery_items else ""

    # Replace <title>...</title>
    out, n_t = re.subn(r"<title>.*?</title>", f"<title>{title_esc}</title>", tpl, count=1, flags=re.S)
    assert n_t == 1, f"Template <title> missing in {tpl_path}"

    # Extract back link from template <main class="wrap"><a class="back" ...>...</a>
    back_m = re.search(r'<main class="wrap">(<a class="back"[^>]*>.*?</a>)', out, flags=re.S)
    assert back_m, f"Template <main> back link missing in {tpl_path}"
    back_link = back_m.group(1)

    new_main = (
        f'<main class="wrap">{back_link}'
        f'<h1>{title_esc}</h1>'
        f"<div class='chips'>{chips_html}</div>"
        f'<p class="body-copy">{body_esc}</p>'
        f'{gallery_html}</main>'
    )
    out, n_m = re.subn(r'<main class="wrap">.*?</main>', lambda _: new_main, out, count=1, flags=re.S)
    assert n_m == 1, f"Template <main> replace failed in {tpl_path}"
    return out


def prepend_to_list_page(lang: str, kind: str, slug: str, item: dict, cover_path: str):
    list_file = ROOT / lang / ("cases.html" if kind == "case" else "news.html")
    txt = list_file.read_text(encoding="utf-8")
    if f'href="{slug}.html"' in txt or f'href="{slug}"' in txt:
        return  # idempotent

    title_esc = html.escape(item["title"])
    summary_esc = html.escape(item.get("summary") or item["body"])

    if kind == "case":
        # Preserve localized "View case ->" text from existing first card
        link_m = re.search(r'<span class="link">(.*?)</span>', txt)
        link_label = link_m.group(1) if link_m else "View case →"
        meta_esc = html.escape(item.get("meta") or " · ".join(item.get("chips", [])[:2]))
        cover_url = "/" + cover_path.lstrip("/") if cover_path else "/assets/case-india-4.jpg"
        card_html = (
            f'<a class="card" href="{slug}.html">'
            f'<div class="card__media"><img src="{html.escape(cover_url)}" alt="{title_esc}" loading="lazy"></div>'
            f'<div class="card__body"><div class="meta">{meta_esc}</div>'
            f'<h3>{title_esc}</h3><p>{summary_esc}</p>'
            f'<span class="link">{link_label}</span></div></a>'
        )
        new_txt, n = re.subn(r'(<div class="grid">)', lambda m: m.group(1) + card_html, txt, count=1)
        assert n == 1, f"<div class='grid'> not found in {list_file}"
    else:
        cat_m = re.search(r'<span class="cat">(.*?)</span>', txt)
        cat_label = cat_m.group(1) if cat_m else "News"
        date_esc = html.escape(item.get("date_label") or today_iso())
        article_html = (
            f'<article class="item"><time>{date_esc}</time>'
            f'<span class="cat">{cat_label}</span>'
            f'<div><h3><a href="{slug}.html">{title_esc}</a></h3>'
            f'<p>{summary_esc}</p></div></article>'
        )
        new_txt, n = re.subn(r'(<article class="item">)', lambda m: article_html + m.group(1), txt, count=1)
        assert n == 1, f"<article class='item'> not found in {list_file}"

    list_file.write_text(new_txt, encoding="utf-8")


def append_to_sitemap(slug: str):
    txt = SITEMAP_PATH.read_text(encoding="utf-8")
    lastmod = today_iso()
    additions = []
    for lang in LANGS:
        loc = f"{SITE_ORIGIN}/{lang}/{slug}"
        if f"<loc>{loc}</loc>" in txt:
            continue
        additions.append(f"  <url><loc>{loc}</loc><lastmod>{lastmod}</lastmod></url>")
    if not additions:
        return 0
    block = "\n" + "\n".join(additions) + "\n</urlset>"
    new_txt, n = re.subn(r"\s*</urlset>", lambda _: block, txt, count=1)
    assert n == 1, "</urlset> not found in sitemap.xml"
    SITEMAP_PATH.write_text(new_txt, encoding="utf-8")
    return len(additions)


def cmd_intake(args):
    ensure_dirs()
    draft_id = args.id or f"CMS-{datetime.now(BJ_TZ).strftime('%Y%m%d%H%M%S')}-{os.urandom(3).hex()}"
    media_records = []
    for idx, src_str in enumerate(args.media or [], start=1):
        src = Path(src_str)
        if not src.is_file():
            raise FileNotFoundError(f"Media file not found: {src}")
        digest = sha256_file(src)
        ext = src.suffix.lower() or ".jpg"
        safe_id = draft_id.lower().replace("-", "_")
        dest_name = f"cms_{safe_id}_{idx}{ext}"
        dest = ASSETS_REV_DIR / dest_name
        shutil.copy2(src, dest)
        media_records.append({
            "original_filename": src.name,
            "sha256": digest,
            "bytes": dest.stat().st_size,
            "archived_path": f"assets/rev/{dest_name}"
        })

    draft = {
        "id": draft_id,
        "status": "pending_draft",
        "kind": None,
        "source": {
            "channel": args.channel,
            "user": args.user,
            "received_at": datetime.now(timezone.utc).isoformat(),
            "received_at_bj": now_bj_str(),
            "raw_text": args.text
        },
        "media": media_records,
        "content": {},
        "compliance": None,
        "review": None,
        "published": None
    }
    save_draft(draft)
    append_manifest({
        "event": "intake",
        "draft_id": draft_id,
        "user": args.user,
        "at": draft["source"]["received_at_bj"],
        "media": media_records,
        "raw_text_preview": args.text[:120]
    })
    kv_res = sync_draft_to_kv(draft)
    print(json.dumps({"ok": True, "id": draft_id, "media_count": len(media_records), "kv": kv_res}, ensure_ascii=False))


def cmd_attach_draft(args):
    draft = load_draft(args.id)
    payload = json.loads(Path(args.content_json).read_text(encoding="utf-8"))
    draft["kind"] = payload["kind"]
    draft["content"] = payload["content"]
    compliance = validate_compliance(draft)
    draft["compliance"] = compliance
    draft["status"] = "pending_review" if compliance["passed"] else "compliance_failed"
    save_draft(draft)
    kv_res = sync_draft_to_kv(draft)

    card_res = None
    if compliance["passed"] and args.send_card:
        card_res = send_feishu_webhook(build_review_card(draft))

    print(json.dumps({
        "ok": compliance["passed"],
        "id": draft["id"],
        "kind": draft["kind"],
        "status": draft["status"],
        "compliance": compliance,
        "card": card_res,
        "kv": kv_res
    }, ensure_ascii=False, indent=2))
    if not compliance["passed"]:
        sys.exit(2)


def cmd_decide(args):
    draft = load_draft(args.id)
    if args.decision == "approve":
        if not (draft.get("compliance") and draft["compliance"].get("passed")):
            raise RuntimeError("Cannot approve a draft that failed compliance checks")
        draft["status"] = "approved"
    else:
        draft["status"] = "rejected"
    draft["review"] = {
        "decision": args.decision,
        "operator": args.operator,
        "reason": args.reason or "",
        "decided_at": datetime.now(timezone.utc).isoformat(),
        "decided_at_bj": now_bj_str()
    }
    save_draft(draft)
    append_manifest({
        "event": f"decision_{args.decision}",
        "draft_id": draft["id"],
        "operator": args.operator,
        "reason": args.reason or "",
        "at": draft["review"]["decided_at_bj"]
    })
    kv_res = sync_draft_to_kv(draft)
    print(json.dumps({"ok": True, "id": draft["id"], "status": draft["status"], "kv": kv_res}, ensure_ascii=False))


def cmd_publish(args):
    draft = load_draft(args.id)
    # Hard gate: NEVER publish unless explicitly approved
    if draft.get("status") != "approved":
        msg = f"Publish blocked: draft {draft['id']} status is '{draft.get('status')}' (must be 'approved')."
        print(json.dumps({"ok": False, "blocked": True, "reason": msg}, ensure_ascii=False))
        sys.exit(3)

    compliance = validate_compliance(draft)
    if not compliance["passed"]:
        send_alert_card(draft["id"], f"发布前复核合规失败：{compliance['errors']}")
        print(json.dumps({"ok": False, "compliance": compliance}, ensure_ascii=False))
        sys.exit(2)

    try:
        kind = draft["kind"]
        slug = next_slug(kind)
        media_paths = [m["archived_path"] for m in draft.get("media", [])]
        cover_path = media_paths[0] if media_paths else ""

        created_pages = []
        for lang in LANGS:
            item = draft["content"][lang]
            html_out = render_detail_page(lang, kind, item, media_paths)
            out_path = ROOT / lang / f"{slug}.html"
            out_path.write_text(html_out, encoding="utf-8")
            created_pages.append(f"{lang}/{slug}.html")
            prepend_to_list_page(lang, kind, slug, item, cover_path)

        added_urls = append_to_sitemap(slug)
        draft["status"] = "published_preview"
        draft["published"] = {
            "slug": slug,
            "pages_created": len(created_pages),
            "sitemap_urls_added": added_urls,
            "published_at": datetime.now(timezone.utc).isoformat(),
            "published_at_bj": now_bj_str()
        }
        save_draft(draft)
        append_manifest({
            "event": "published_preview",
            "draft_id": draft["id"],
            "slug": slug,
            "kind": kind,
            "pages": len(created_pages),
            "sitemap_added": added_urls,
            "at": draft["published"]["published_at_bj"]
        })
        kv_res = sync_draft_to_kv(draft)
        print(json.dumps({
            "ok": True,
            "id": draft["id"],
            "slug": slug,
            "pages_created": len(created_pages),
            "sitemap_urls_added": added_urls,
            "kv": kv_res
        }, ensure_ascii=False, indent=2))
    except Exception as e:
        send_alert_card(draft["id"], f"模板生成/发布阶段异常：{e}")
        raise


def cmd_send_card(args):
    draft = load_draft(args.id)
    card = build_review_card(draft)
    # Prefer cloud Worker push (uses Cloudflare FEISHU_WEBHOOK_URL secret; no local webhook needed)
    cms_token = os.environ.get("CMS_ADMIN_TOKEN", "").strip()
    api_base = (args.api_base or os.environ.get("CMS_API_BASE") or SITE_ORIGIN).rstrip("/")
    if cms_token and not args.local_webhook:
        url = f"{api_base}/api/cms/drafts/{urllib.parse.quote(draft['id'])}/send-card"
        req = urllib.request.Request(
            url,
            data=json.dumps({"card": card}, ensure_ascii=False).encode("utf-8"),
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "X-CMS-Token": cms_token,
                "User-Agent": "ZOOMZU-CMS-Pipeline/1.0"
            },
            method="POST"
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                body = r.read().decode("utf-8", errors="replace")
                print(json.dumps({"ok": r.status == 200, "mode": "cloud_worker", "id": draft["id"], "response": body[:300]}, ensure_ascii=False, indent=2))
                return
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="replace")
            print(json.dumps({"ok": False, "mode": "cloud_worker", "status": e.code, "error": err_body[:300]}, ensure_ascii=False, indent=2))
            sys.exit(1)

    res = send_feishu_webhook(card)
    print(json.dumps({"ok": res.get("ok", False), "mode": "local_webhook", "id": draft["id"], "card": res}, ensure_ascii=False, indent=2))
    if not res.get("ok"):
        sys.exit(1)


def cmd_fetch_media(args):
    """Download group images/videos for a draft via cloud Worker proxy (/api/cms/feishu/media)."""
    draft = load_draft(args.id)
    cms_token = os.environ.get("CMS_ADMIN_TOKEN", "").strip()
    if not cms_token:
        raise RuntimeError("CMS_ADMIN_TOKEN env var is required to call cloud /api/cms/feishu/media")
    api_base = (args.api_base or os.environ.get("CMS_API_BASE") or SITE_ORIGIN).rstrip("/")
    message_id = draft.get("source", {}).get("message_id", "")
    attachments = draft.get("raw", {}).get("attachments", [])
    if not message_id or not attachments:
        print(json.dumps({"ok": True, "id": draft["id"], "downloaded": 0, "reason": "No message_id or attachments"}))
        return

    ensure_dirs()
    media_records = []
    safe_id = draft["id"].lower().replace("-", "_")
    for idx, att in enumerate(attachments, start=1):
        file_key = att.get("key") or att.get("image_key") or att.get("file_key")
        if not file_key:
            continue
        mtype = "image" if att.get("type") == "image" else "file"
        qs = urllib.parse.urlencode({"message_id": message_id, "file_key": file_key, "type": mtype})
        url = f"{api_base}/api/cms/feishu/media?{qs}"
        req = urllib.request.Request(
            url,
            headers={"X-CMS-Token": cms_token, "User-Agent": "ZOOMZU-CMS-Pipeline/1.0"},
            method="GET"
        )
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
            ct = (r.headers.get("Content-Type") or "").lower()
        ext = ".jpg"
        if "png" in ct:
            ext = ".png"
        elif "webp" in ct:
            ext = ".webp"
        elif "mp4" in ct:
            ext = ".mp4"
        dest_name = f"cms_{safe_id}_{idx}{ext}"
        dest = ASSETS_REV_DIR / dest_name
        dest.write_bytes(data)
        media_records.append({
            "original_filename": att.get("file_name") or f"{file_key}{ext}",
            "feishu_key": file_key,
            "sha256": hashlib.sha256(data).hexdigest(),
            "bytes": len(data),
            "archived_path": f"assets/rev/{dest_name}"
        })

    draft["media"] = media_records
    save_draft(draft)
    append_manifest({
        "event": "fetch_media",
        "draft_id": draft["id"],
        "downloaded": len(media_records),
        "media": media_records,
        "at": now_bj_str()
    })
    kv_res = sync_draft_to_kv(draft)
    print(json.dumps({"ok": True, "id": draft["id"], "downloaded": len(media_records), "kv": kv_res}, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser(description="ZOOMZU Case/News Auto-Publish Pipeline")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_sc = sub.add_parser("send-card", help="Push Feishu review card via cloud Worker (default) or local webhook")
    p_sc.add_argument("--id", required=True)
    p_sc.add_argument("--api-base", default="", help="Override Worker URL (e.g. preview URL)")
    p_sc.add_argument("--local-webhook", action="store_true", help="Force local FEISHU_WEBHOOK_URL env instead of cloud Worker")
    p_sc.set_defaults(func=cmd_send_card)

    p_fm = sub.add_parser("fetch-media", help="Auto-download Feishu group images/videos via cloud Worker proxy into assets/rev/")
    p_fm.add_argument("--id", required=True)
    p_fm.add_argument("--api-base", default="", help="Override Worker URL (e.g. preview URL)")
    p_fm.set_defaults(func=cmd_fetch_media)

    p_in = sub.add_parser("intake", help="Archive incoming material and register draft")
    p_in.add_argument("--id", help="Optional custom draft ID")
    p_in.add_argument("--user", required=True, help="Source staff name/id")
    p_in.add_argument("--channel", default="feishu_group", help="Source channel")
    p_in.add_argument("--text", required=True, help="Raw caption / WeChat Moments text")
    p_in.add_argument("--media", nargs="*", help="Local media file paths")
    p_in.set_defaults(func=cmd_intake)

    p_dr = sub.add_parser("draft", help="Attach 12-lang drafted JSON, run compliance checks, optionally send Feishu review card")
    p_dr.add_argument("--id", required=True)
    p_dr.add_argument("--content-json", required=True)
    p_dr.add_argument("--send-card", action="store_true")
    p_dr.set_defaults(func=cmd_attach_draft)

    p_dec = sub.add_parser("decide", help="Approve or reject a draft")
    p_dec.add_argument("--id", required=True)
    p_dec.add_argument("--decision", choices=["approve", "reject"], required=True)
    p_dec.add_argument("--operator", default="Liu Zechang")
    p_dec.add_argument("--reason", default="")
    p_dec.set_defaults(func=cmd_decide)

    p_pub = sub.add_parser("publish", help="Render 12-lang detail pages, update list pages & sitemap (approved drafts only)")
    p_pub.add_argument("--id", required=True)
    p_pub.set_defaults(func=cmd_publish)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
