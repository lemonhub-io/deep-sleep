# DeepSleep 项目规范

## 提交与部署

- **GitHub 账号与提交身份**：本仓库归属 `lemonhub-io`（`origin` 为 `https://github.com/lemonhub-io/deep-sleep.git`，仓库本地已配置 `user.name = lemonhub-io`、`user.email = 305792375+lemonhub-io@users.noreply.github.com`）。涉及推送时使用 `lemonhub-io` 的 `gh` 账号凭证（若当前全局激活账号不是 `lemonhub-io`，推送后恢复原激活账号，不修改全局配置）。
- **自动部署流程**：本项目修改代码后一律提交并推送到 `lemonhub-io`（`origin main`），Cloudflare 会自动触发构建并部署上线，无需再手动执行 `wrangler deploy` 等部署操作。
- **推送前自检**：由于 Cloudflare 打包会剥离 TypeScript 类型而不一定阻断部署（例如块级作用域外引用变量会在运行期才暴露为 `ReferenceError` / 502），改动 `worker/` 或前端代码后推送前应先运行最小必要检查（如 `./node_modules/.bin/oxlint` 校验改动文件，改动 `worker/` 时额外执行 `./node_modules/.bin/tsc -p worker/tsconfig.json --noEmit`）。
