# ZOOMZU Website Task Mailbox Protocol (`tasks/`)

本目录为云端架构验收（Muse）与本地执行（IDE Agent / Gemini）的异步文件邮箱，减少人工复制粘贴。

> **安全红线**：本目录已通过根目录 `.assetsignore` 隔离，不打包进 Cloudflare Workers 静态资源，线上访问 `/tasks/*` 恒返回 `404`。严禁在任务单或回执中写入任何密钥、Token、Webhook URL、账号 ID 或私人号码。

## 目录分工
- `tasks/pending/`：由 **Muse** 写入待执行任务单，命名建议：`YYYYMMDD-NNN-<short-slug>.md`（如 `20261216-001-crm-sync-test.md`）。
- `tasks/done/`：由 **Gemini（IDE Agent）** 执行完毕后，将原任务单移入 `tasks/done/`（或在同目录生成对应 `-receipt.md` 回执），包含改动清单、Git Commit、预览 URL、脱敏实测证据。

## 标准流转（模式 A）
1. **出单**：Muse 提交任务单到 `tasks/pending/<task>.md` 并推送至私有仓 `main`。
2. **拉取与执行**：Gemini `git pull` 读取 `tasks/pending/` 任务单，执行开发、测试、独立 Commit 与 `wrangler versions upload` 预览上传（**禁止直接 promote 生产**）。
3. **回执归档**：Gemini 将任务单与回执写入 `tasks/done/` 并推送 `main`。
4. **验收与上线**：Muse 在预览 URL 验收通过后下达 promote 指令，Gemini 执行 `wrangler versions deploy` 并补录生产版本号。
