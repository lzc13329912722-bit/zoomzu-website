# ZOOMZU 官网项目状态总览（STATUS）

> 更新日期：2026-12-16 ｜ 本文件位于 `docs/`，已在 `.assetsignore` 排除，绝不对外公网暴露。

## 一、仓库与生产现状
- **GitHub 私有仓**：`zoomzu-website`（分支 `main`，基线 `3050b81`）
- **部署架构**：Cloudflare Workers + Static Assets（`zoomzu-site`，根目录即对外发布资产目录，通过 `.assetsignore` 严格隔离 `docs/`、`tasks/`、`tools/`、`_audit/`、`content_archive/` 等非公开目录）
- **多语言与路由**：12 语言静态站点（`en/zh/ru/tr/ar/es/hi/id/ko/th/ur/vi`）+ 根目录 301 重定向 `/en/` + Clean URL 路由 + `sitemap.xml` / `robots.txt`
- **已上线核心能力**：
  - `/api/inquiry`：官网询盘提交（限流 + INQUIRY_KV 持久化 + 飞书交互卡片通知 + CRM 入库通道预留）
  - `/api/cms/feishu/event`：飞书群素材进料（`chat_id` 白名单 + 机器人/卡片过滤 + `message_id` 幂等 + CONTENT_KV）
  - `/api/cms/feishu/card`：飞书草稿审批卡片回调（`approve` / `reject`）
  - GA4 统计已配置（`GA4_MEASUREMENT_ID = G-5P5KNMCMXZ`）

## 二、云端协作机制
- **任务单文件邮箱**：`tasks/pending/`（Muse 云端派单）→ `tasks/done/`（Gemini 执行回执），详见 `tasks/README.md`。
- **安全红线**：密钥仅存 Cloudflare Worker Secrets（`wrangler secret`），零密钥/零完整号码入 Git；所有改动优先 `wrangler versions upload` 预览验收，经确认后再 promote 生产。

## 三、下一步队列
1. **CRM 入库实测**：联调官网 `/api/inquiry` → 中铸获客系统 CRM 入库端点（`CRM_INQUIRY_ENDPOINT` + `CRM_API_TOKEN`），验证询盘自动落库与防重。
2. **CMS 素材→12 语言草稿预览闭环**：验证飞书群发素材 → 草稿审批 → 预览版发布全链路。
