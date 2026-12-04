# DeepSleep

[English](README.md) | 简体中文

基于 DeepSeek API 和 Cloudflare Workers 的聊天客户端。使用前需登录 DeepSleep 账号，并在设置中填写 DeepSeek API Key。

## 运行

安装 Node.js 22.12+ 和 pnpm 后，在 DeepSleep 项目目录运行以下命令。

```sh
pnpm install
pnpm dev
```

打开 `http://localhost:8787` 使用本地 WebAuthn。

生成静态产物：

```sh
pnpm build
```

构建产物位于 `dist-worker/`。运行完整应用需启动 Worker，并使用支持 WebAuthn 的浏览器。本机数据在浏览器能写 OPFS 时写入 OPFS，否则写入 IndexedDB。

## Cloudflare Workers

安装依赖后，运行 `pnpm dev:worker` 构建并在本地预览，运行 `pnpm deploy:worker` 构建并部署到 Cloudflare 账户。使用 [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) 时，将部署命令设为 `pnpm deploy:worker`。

Worker 托管 `dist-worker/`，校验 DeepSleep 登录会话后将聊天、文件和语音请求转发给 DeepSeek。已登录账号可直接使用预置公共接口，无需自己的密钥。公共接口只允许 `deepseek-flash`，北京时间 9:00–12:00 和 18:00–23:00 一律拒绝；每个账号每分钟 8 次、每 10 分钟 30 次。共享的 50 元基金归零后，公共接口停止服务。自己的 API Key 不受这些限制。将 DeepSeek 密钥配置为 Worker Secret `PUBLIC_API_KEY`。Wrangler 部署时创建 SQLite Durable Object 保存账号。使用多个域名时，可将 Worker 变量 `AUTH_ORIGIN` 设置为正式 HTTPS 站点源。通行密钥和账号都绑定站点源。

## 账号

注册只填写账号名和 15 至 128 字符的密码，创建通行密钥后完成注册。之后可直接使用通行密钥登录。在设置 → 账户中，通过通行密钥验证后可启用或关闭密码登录。关闭密码登录会撤销其他通过密码建立的会话。

## 功能

- 多会话、自动标题、重命名与删除；编辑提问、重新生成和切换消息分支。
- 流式回答、深度思考、智能搜索、链接阅读与来源引用；支持停止和符合条件的继续生成。
- 附件上传、粘贴与拖拽，语音输入和回复朗读；移动端录音时输入框首行显示实时频谱。
- Markdown、代码高亮、KaTeX 公式和 Mermaid 图表。
- 简体中文与英文、浅色与深色主题、移动端布局、位置设置、历史导入导出。

## 安装与离线使用

通过 HTTPS 或 localhost 打开生产构建。在支持的浏览器中，可从通用设置选择安装 DeepSleep，或使用浏览器的安装菜单。iOS 使用「分享 → 添加到主屏幕」，macOS 上的 Safari 使用「文件 → 添加到程序坞」。[浏览器安装支持](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)

Service Worker 会缓存应用资源。打开新的应用窗口时需联网验证会话。已登录并保持打开的窗口可离线查看本机对话和附件及编辑草稿。发送消息、上传文件和语音功能需要联网。有新版本时，完成当前操作并发送或清空草稿后，可选择「重启更新」。

## 数据

API Key、设置、会话和附件原件保存在本机，按登录账号、浏览器用户配置和站点源隔离。浏览器能写 OPFS 时用 OPFS，已有的 OPFS 数据仍留在那里；写不了时用 IndexedDB。已登录的设备还会把会话和图片写进该账号的 R2 存储桶，其他浏览器可以拉下来。账号从独立的空存储开始，可导入此前导出的会话 ZIP。

### Token 用量

设置 → Token 统计可按日期、模型、对话和请求查看输入、输出、思考、缓存和工具用量，也可导出当前筛选结果为 CSV。回复旁的用量按钮可查看该回复的各次请求和续写。总量采用 Messages API 的最终用量，仅有初始用量或无报告的请求单独显示。[DeepSeek 流式用量](https://api-docs.deepseek.com/guides/anthropic_api/#streaming-and-token-usage)

本机用量记录从功能启用后开始，可独立于对话清空。此前的回复若保存过用量，可查看最近一次保存的值。用量记录保存在本机，对话 ZIP 独立存储。

设置中的历史导入导出使用 ZIP 格式。导入会在确认并校验成功后替换全部本地会话和附件；导出包含会话与本地可用的图片原件，不包含 API Key、设置或非图片附件原件。格式与保留范围见[历史导入导出](src/services/chat/history/README.md)。

设置 → 数据管理 → 删除所有对话，会在确认后清空全部本地会话、附件原件和未发送的草稿，停止正在生成的回复并回到新对话。API Key 和其他设置保留，已上传到 API 服务的文件不受影响。

## 开发

| 命令          | 用途                |
| ------------- | ------------------- |
| `pnpm dev`    | 构建并预览 Worker   |
| `pnpm build`  | 构建到 `dist-worker/` |
| `pnpm type`   | TypeScript 类型检查 |
| `pnpm lint`   | oxlint 检查         |
| `pnpm format` | oxfmt 格式化        |

聊天默认使用 `deepseek-flash`，通过 Anthropic 兼容的 Messages / Files API 通信；语音使用 ASR / TTS 接口。请求使用搜索、链接阅读、标题和 `latest_reminder` 等扩展，接入服务需支持相应能力。附件实际支持的格式以服务端校验为准。

```text
src/
  app/                 应用布局、主题与全局样式
  components/          聊天、设置、Markdown 等界面组件
  i18n/                中英文文案
  services/
    api/               API 请求、SSE 与协议类型
    chat/              会话、消息分支、本地存储与历史导入导出
    markdown/          Markdown 解析、代码高亮与图表
    speech/            录音与朗读
  utils/               通用工具
```

## 许可证

DeepSleep 基于 [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo)，采用 [MIT 许可证](LICENSE)。构建会将许可证复制到 `dist-worker/LICENSE`，分发时请一并保留；第三方依赖遵循各自的许可证。
