# ZOOMZU 官网项目状态（STATUS）

> 更新时间：2026-12-16  
> 安全声明：本文档不含任何密钥、Token、Webhook 或账号 ID；已通过 `.assetsignore` 隔离，不对外发布。

## 1. 线上与仓库现状
- **生产域名**：`https://zoomzumachinery.com`
- **Cloudflare Worker 项目**：`zoomzu-site`（Worker + Assets，`assets.directory: "./"`）
- **当前生产版本号（Worker Version ID）**：`c1f4515a-a645-4fb9-a2cf-b4e62d6e655c`（100% 流量）
- **GitHub 私有仓库**：`lzc13329912722-bit/zoomzu-website`（Private，`main` 分支）
- **页面规模**：12 种语言（`en/zh/hi/es/ar/ru/tr/vi/id/th/ur/ko`）× 38 页 = **456 条 sitemap URL**（含 `case-1`~`13`、`news-n1`~`18`）

## 2. 已完成核心里程碑
- **全站源码恢复（基线 Tag `site-recovered-baseline`）**：444 页 + 102 静态资源完整镜像，17 条线上路由 100% 还原。
- **询盘表单后端 + P0 修复**：
  - `POST /api/inquiry`：字段校验、蜜罐 + 同 IP 限频、飞书机器人卡片通知 + `INQUIRY_KV` 重试队列双通道落地（无假成功）。
  - 修复 12 语言 `line-solutions` 截断句、清理 13 个 `404.html` 的 `/assets/style.css` 残留、修复 `/favicon.ico` 404、统一全站 WhatsApp 号码。
- **案例/新闻自动发布管线（最小版）**：
  - 独立 `CONTENT_KV`、飞书进料口 `/api/cms/feishu/event`、卡片确认回调 `/api/cms/feishu/card`、云端卡片推送与群图自动下载代理、`tools/cms_pipeline.py` 合规硬校验与 12 语言模板发布。
  - 进料群隔离（`CMS_ALLOWED_CHAT_IDS` 白名单、防机器人/卡片自触发、`message_id` 幂等去重）。
  - 首篇真机管线文章 `news-n18`（12 语言）已上线。
- **数据分析**：GA4 衡量 ID `G-5P5KNMCMXZ` 已通过 Worker `HTMLRewriter` 统一注入全站 `<head>`。
- **云端协作**：私有仓推送完成，已建立 `tasks/` 文件邮箱与 `docs/STATUS.md`。

## 3. 下一步队列
1. **中铸获客系统（CRM）入库接口联调与实测**：配置 `CRM_INQUIRY_ENDPOINT` 与 `CRM_API_TOKEN` Secret，实测 `/api/inquiry` 直连入库及失败降级 `INQUIRY_KV` 重试队列消费。
2. **飞书群图片自动下载联调**：补齐 `FEISHU_APP_SECRET` Secret，实测 `fetch-media` 自动拉取群原图入画廊（为 `news-n18` 补齐 6 张现场图）。
3. **Google Search Console 验证**：待提供 `GSC_VERIFICATION_TOKEN` 后填入 `wrangler.jsonc` 并提交 `sitemap.xml`。
