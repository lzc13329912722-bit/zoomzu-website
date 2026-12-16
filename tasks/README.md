# ZOOMZU 官网任务单文件邮箱（`tasks/`）

> 本目录已在 `.assetsignore` 排除，**绝不进入 Cloudflare Workers 对外发布资产包**。

## 协作协议（Muse ↔ Gemini IDE Agent）

1. **派单（`tasks/pending/`）**：
   - Muse（云端主 Agent）将任务单以 Markdown 文件写入 `tasks/pending/YYYYMMDD-<slug>.md` 并推送至 `main`。
   - 严禁在任务单中写入任何密钥、Token、密码或客户完整号码。
2. **执行与回执（`tasks/done/`）**：
   - Gemini IDE Agent 拉取 `tasks/pending/` 中的任务单，严格按任务单红线执行并验收。
   - 完成后将任务单移至 `tasks/done/YYYYMMDD-<slug>.md`，在文末追加脱敏验收回执（含 commit hash、预览 URL、验收结果），独立 commit 推送 `main`。
3. **发布红线**：
   - 未经老板明确批准，不执行生产 `promote` / `deploy`；默认使用 `wrangler versions upload` 产出预览版供验收。
