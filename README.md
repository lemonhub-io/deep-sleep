# DeepSleep

English | [简体中文](README.zh-CN.md)

A chat client powered by the DeepSeek API and Cloudflare Workers. A DeepSleep account is required. Enter your DeepSeek API key in Settings before your first chat.

## Getting started

Install Node.js 22.12+ and pnpm, then run these commands from the DeepSleep project directory.

```sh
pnpm install
pnpm dev
```

Open `http://localhost:8787` for local WebAuthn.

To build the static site:

```sh
pnpm build
```

The production build is written to `dist-worker/`. The running app requires the Worker and a browser with WebAuthn. Local data uses writable OPFS when the browser has it, and IndexedDB otherwise.

## Cloudflare Workers

With dependencies installed, run `pnpm dev:worker` to build and preview DeepSleep locally. Run `pnpm deploy:worker` to build and deploy to your Cloudflare account. For [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), use `pnpm deploy:worker` as the deploy command.

The Worker serves `dist-worker/`, verifies the DeepSleep session, and forwards authenticated chat, file, and speech calls to DeepSeek. Signed-in accounts can use the preset public API without a personal key. It allows only `deepseek-flash`, always rejects Beijing time 9:00–12:00 and 18:00–23:00, and allows 8 requests per minute and 30 every 10 minutes. The public API stops when the shared 50 CNY fund reaches zero. A personal API key bypasses those limits. Set the Worker secret `PUBLIC_API_KEY` to the DeepSeek key. Wrangler provisions the SQLite-backed account Durable Object on deploy. If the deployment has multiple hostnames, set `AUTH_ORIGIN` in the Worker to the canonical HTTPS origin. Passkeys and account namespaces are tied to the origin.

## Accounts

Register with an account name and a password of 15 to 128 characters, then create a passkey to complete registration. Sign in with the passkey without entering the password. In Settings → Account, users can enable or disable password sign-in after verifying their passkey. Disabling password sign-in revokes other password-authenticated sessions.

## Features

- Multiple conversations with automatic titles, renaming, and deletion; edit prompts, regenerate replies, and switch between message branches.
- Streaming replies, deep thinking, smart search, link reading, and source citations; stop generation or continue eligible replies.
- Upload, paste, or drag and drop attachments; use voice input and read replies aloud. A live audio spectrum appears in the first row of the input area while recording on mobile.
- Markdown, syntax highlighting, KaTeX math, and Mermaid diagrams.
- Simplified Chinese and English, light and dark themes, mobile layouts, location settings, and chat history import and export.

## Install and use offline

Open a production build over HTTPS or localhost. On supported browsers, choose Install DeepSleep in General settings or use the browser's install menu. On iOS, use Share → Add to Home Screen. Safari on macOS offers File → Add to Dock. [Browser installation support](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)

The service worker caches app assets. Opening a new app window requires an online session check. An open, signed-in window can read locally saved chats and attachments and edit drafts offline. Sending messages, uploading files, and using speech features require a connection. When a new version is ready, choose Reload to update after finishing active work and sending or clearing drafts.

## Data and storage

DeepSleep stores API keys, settings, conversations, and original attachments on the device, scoped to the signed-in account, browser profile, and site origin. Writable OPFS is used when the browser supports it, so existing OPFS data stays there. Otherwise the same records go to IndexedDB. Signed-in devices also copy chats and images into that account's R2 bucket, so another browser can pick them up. Accounts start with their own empty storage. Chat history can be imported from a previously exported ZIP.

### Token usage

Settings → Token usage shows input, output, thinking, cache, and tool counters by day, model, chat, and request. The usage button on each reply shows its attempts and continuations. Download the current selection as CSV. Totals use final Messages API reports, with initial-only and unreported usage shown separately. [DeepSeek streaming usage](https://api-docs.deepseek.com/guides/anthropic_api/#streaming-and-token-usage)

The local usage history starts when this feature is enabled and can be cleared independently of chats. Older replies can show their last saved usage when available. Usage history stays on this device and is separate from chat ZIP archives.

History import and export in Settings use ZIP archives. After confirmation and successful validation, importing replaces all local conversations and attachments. Exports include conversations and locally available original images, but exclude API keys, settings, and original non-image attachments. See the [history import/export documentation (Chinese)](src/services/chat/history/README.md) for the archive format and preservation details.

Settings → Data → Delete all chats clears all local conversations, original attachments, and unsent drafts after confirmation. It stops ongoing replies and returns to a new chat. Your API key and settings are preserved; files already uploaded to the API service are not deleted.

## Development

| Command       | Description                  |
| ------------- | ---------------------------- |
| `pnpm dev`    | Build and preview the Worker |
| `pnpm build`  | Build into `dist-worker/`    |
| `pnpm type`   | Run TypeScript type checks   |
| `pnpm lint`   | Lint with oxlint             |
| `pnpm format` | Format with oxfmt            |

Chat uses `deepseek-flash` by default through Anthropic-compatible Messages / Files APIs. Speech features use ASR / TTS endpoints. Requests include extensions for search, link reading, titles, and `latest_reminder`, so the configured service must support the corresponding capabilities. Supported attachment formats are determined by server-side validation.

```text
src/
  app/                 Application layout, themes, and global styles
  components/          Chat, settings, Markdown, and other UI components
  i18n/                English and Chinese translations
  services/
    api/               API requests, SSE, and protocol types
    chat/              Conversations, message branches, storage, and history import/export
    markdown/          Markdown parsing, syntax highlighting, and diagrams
    speech/            Audio recording and read-aloud playback
  utils/               Shared utilities
```

## License

DeepSleep is based on [deepseek-ai/chat-demo](https://github.com/deepseek-ai/chat-demo) and licensed under the [MIT License](LICENSE). The build copies the license to `dist-worker/LICENSE`; include it when distributing the app. Third-party dependencies are subject to their own licenses.
