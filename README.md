# QuietHub for Orca

High-signal right-sidebar hub plugin for [Orca](https://orca.dev): shows only chats you actually started or joined, filters bot-to-bot and automation noise, keeps pinned chats static and draggable, and surfaces pending **Needs you** cards in place.

> **UI language:** Simplified Chinese (`v0.1.1`)

## Install

- **One-click install:** [Open in Orca](https://orca.dev/plugins/qq101251.quiet-hub?catalog=community)
- **Community plugin catalog:** `https://github.com/stablyai/orca-community-plugins.git` (ref `main`)

Single-machine mode works out of the box with zero configuration.

## Key Features

- **Human-first signal filtering**: Shows chats started by you or where you stepped in; filters bot-to-bot mail, scheduled jobs, and temporary worktree noise into a collapsible toggle at the bottom.
- **Static pinned list & drag reordering**: Pinned chats never jump on background activity. Drag rows directly (or use `Alt+Up` / `Alt+Down`) to reorder; order persists locally.
- **In-place Needs you cards**: Pending decision cards float to the top, collapse by default, expand inline with full context and options/free-text input, and include a persistent quick-jump button.
- **Emerald unread dot across time windows**: Recently completed unread chats stay visible with an emerald indicator even outside the active time window until opened.
- **Hover soft-hide & one-click restore**: Hide non-pinned chats temporarily from hover actions and restore them in one click from the bottom bar.
- **Real activity timestamps**: Uses real turn / human message timestamps (`lastTurn.at` / `observedAt`) so restart batch-updates do not reorder history.
- **Self-contained UI**: Zero external CDN requests, real Orca mascot/uploaded avatars, light & dark themes following Orca (with manual override).

## Security, Privacy & Permissions

QuietHub is built for transparency and minimal surface area:

### Execution Mode & Capabilities

`execution: "trusted-worker"` is required so the background worker can invoke the local `orca` CLI and open Orca's local SQLite databases in read-only mode.

| Capability | Why it is needed |
| --- | --- |
| `storage:own` | Persists plugin preferences (pinned order, hidden list, collapsed bots, read timestamps, time window, theme override) in plugin-scoped storage only. |
| `settings:own` | Reads `pollIntervalSec`, `themeOverride`, `remoteSshEnabled`, `remoteSshHost`, and `windowsTabFocusHelperEnabled` plugin settings. |
| `agent:read` | Subscribes to `agent.status.changed` to refresh sidebar status promptly. |
| `workspace:read` | Reads active workspace context (`workspace.readContext`) to optimize cross-role jumping. |
| `workspace:write` | Opens the target bot workspace (`workspace.open`) when jumping to a chat or workspace. |

### Data Access & Subprocess Boundaries

- **Strictly read-only SQLite + CLI fallback**: `agent-session-domain.db` and `bot-items.sqlite` are opened exclusively with `node:sqlite` `{ readOnly: true }` to read origin metadata (`typedBy` / `from` / `automationRun`), real timestamps, and **Needs you** card details. The plugin never writes to any Orca internal database and automatically falls back to pure `orca` CLI mode if databases are unavailable or their schema changes.
- **No chat body exfiltration**: Only session metadata, titles, origin classifications, timestamps, mascot/small inline avatar references, and **Needs you** card prompts are surfaced. Regular message bodies are never copied or transmitted.
- **Whitelisted CLI execution**: All `orca` commands run via `execFile` argument arrays (no shell string concatenation), restricted to a fixed command whitelist (`bot list`, `bot chats`, `bot chats open`, `bot item list`, `bot item show`, `worktree ps`, `agent send`, `orchestration send`, `plugin list`, `plugin open`), with caller identity environment variables stripped.
- **Optional LAN read-only sync (port `:13495`, OFF by default)**: The plugin never opens a listening port by default. An HTTP read-only index server (`GET /v1/index`, `Cache-Control: no-store`) starts **only** if the user manually creates `~/.secrets/my-hub-lan.json` (or sets `MY_HUB_LAN_CONFIG`) with `mode: "server"`, a port, and a Bearer token of at least 32 characters. When `bind` is omitted, the server defaults to `127.0.0.1` (loopback-only); users who need cross-machine sync must set `bind` explicitly (e.g. to a specific LAN or Tailscale IP) and only use it over a trusted LAN or Tailscale mesh. Inbound requests are restricted to loopback, RFC1918 private subnets, and CGNAT/Tailscale (`100.64.0.0/10`), and verified via timing-safe Bearer token comparison. Client mode likewise accepts only `http://` private/loopback/Tailscale endpoints with no embedded URL credentials.
- **Optional paired-mode SSH read-only probe (OFF by default)**: Disabled unless the user explicitly enables `remoteSshEnabled` and sets `remoteSshHost` in plugin settings (paired mode never automatically derives or probes an SSH host from the environment name, and stays on pure `orca` CLI fallback when disabled). When opted in and no LAN client config is active, the worker runs an inline read-only Node probe over `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes` (strictly validated hostname pattern, never modifies `~/.ssh/known_hosts`, `readOnly: true` SQLite, never returns message bodies). Single-machine mode never invokes SSH.
- **Optional Windows paired-client tab-focus helper (OFF by default)**: `native/tab-focus-helper.cs` is 100% auditable source code using Windows UI Automation to focus the target tab when jumping across roles in a **paired remote** session on Windows. It is disabled by default and only compiles/runs after the user explicitly enables `windowsTabFocusHelperEnabled` in plugin settings. When enabled, it compiles on demand via the system .NET `csc.exe` into the plugin cache directory (`ORCA_PLUGIN_CACHE_DIR` / `ORCA_PLUGIN_DATA_DIR` / `ORCA_PLUGIN_STORAGE_DIR`, falling back to `<os.tmpdir()>/orca-quiet-hub-cache` when no host cache path is provided), never runs in single-machine local mode, performs zero network requests, and no prebuilt `.exe` or binary is shipped in this repository. Turning `windowsTabFocusHelperEnabled` off immediately stops any running helper process and deletes compiled `.exe` binaries (including any legacy `%LOCALAPPDATA%\quiet-hub\tab-focus-helper-*.exe` files).
- **Zero telemetry & zero external requests**: No analytics, no telemetry, no CDN/external font/image requests, no writes to Orca internal databases, and no paid tiers or usage caps.

## Local Development & Verification

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin inspect . --json
orca plugin release-entry . --json
```

Directory overview:

- `orca-plugin.json`: Plugin manifest (`manifestVersion: 2`, `trusted-worker`, `whenHidden: "keep"`).
- `src/protocol.ts`: Shared worker/panel TypeScript contract.
- `src/`: Background worker (`cli.ts`, `session-db.ts`, `avatars.ts`, `lan-sync.ts`, `remote.ts`, `tab-focus-bridge.ts`, `worker.ts`) and unit tests.
- `native/tab-focus-helper.cs`: Auditable source for the optional Windows paired-client UIA tab-focus helper.
- `panel/`: Self-contained right-sidebar UI (`index.html`, `style.css`, `app.ts`) and unit tests.

## 中文简介

**QuietHub for Orca**（界面语言：**简体中文**，`v0.1.1`）是一款高信噪比 Orca 右侧栏个人会话与待拍板中枢插件。

- **安装入口**：[在 Orca 中打开](https://orca.dev/plugins/qq101251.quiet-hub?catalog=community)（社区市场：`https://github.com/stablyai/orca-community-plugins.git`，分支 `main`）。单机模式零配置开箱即用。
- **核心功能**：仅显示本人发起/参与的会话，过滤机器互发与定时噪音；置顶静止与拖拽排序（支持 `Alt+↑/↓`）；待拍板卡原地折展回复与快速跳转；未读翠绿点穿透时间窗；悬停软隐藏与底部一键恢复；基于真实发言/回合时间排序，不受重启批刷影响；零外网 CDN、跟随 Orca 亮/深双主题。
- **安全与隐私**：严格只读 SQLite（`readOnly: true`），异常自动降级纯 `orca` CLI；可选局域网只读同步（`:13495`，默认完全关闭，仅在主动创建 `~/.secrets/my-hub-lan.json` 并配置 ≥32 位 Bearer Token 时启用，未显式指定 `bind` 时默认仅绑定 `127.0.0.1`）；可选配对模式只读 SSH 探测默认关闭（需手动开启 `remoteSshEnabled` 并填写 `remoteSshHost`，严格使用 `StrictHostKeyChecking=yes` 且不自动改写 `known_hosts`）；可选 Windows 配对客户端 UIA 标签瞬点助手默认关闭（需手动开启 `windowsTabFocusHelperEnabled` 才按需用系统 `csc.exe` 编译 `native/tab-focus-helper.cs` 至插件缓存目录，关闭后自动停止进程并清理已编译 `.exe`，单机模式从不启动、零联网、仓内不含任何 exe 二进制）；零遥测、零外网请求、零写内部库、零付费限制。
- **本地校验**：运行 `orca plugin validate . --json`、`check`、`test`、`inspect` 与 `release-entry`。

## License

[MIT](./LICENSE) © 2026 qq101251
