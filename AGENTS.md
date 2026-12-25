# Contributing to QuietHub for Orca

This repository is the source for **QuietHub for Orca** (`quiet-hub`), a high-signal right-sidebar hub plugin for Orca.

## Core Boundaries

1. **No private data or binaries**: Never commit real chat transcripts, account IDs, tokens, IP addresses of personal machines, screenshots containing real conversations, or compiled binaries (`.exe`, etc.). Unit tests and examples must use fictional, sanitized fixtures only.
2. **Host-first and strictly read-only**:
   - Jump to chats, list bots and items, and send replies exclusively through the native `orca` CLI (using `execFile` argument arrays with the strict command whitelist in `src/cli.ts`; never use shell string concatenation) and the Orca Host API.
   - Only for fields not yet exposed by `orca bot chats --json` (message sender metadata such as `typedBy` / `from` / `automationRun`, and full item metadata), open local `agent-session-domain.db` / `bot-items.sqlite` in **strictly read-only** mode (`node:sqlite` `{ readOnly: true }`). Always preserve the pure `orca` CLI fallback when databases are absent or schemas change. Never write to any Orca internal database.
3. **Panel/worker decoupling**: `src/protocol.ts` is the single shared contract. Keep `src/` (worker) and `panel/` (UI) strictly separated, with zero external CDN requests and no `100vh` layout locks.
4. **Pull requests and checks**: Work on feature branches and submit PRs rather than pushing directly to `main`. Before merging, pass:
   - `orca plugin validate . --json`
   - `orca plugin test . --json`
   - `orca plugin check . --json`
   Include screenshots for visible UI changes.
5. **User approval for plugin loading**: Never run `orca plugin dev load --approve` or `orca plugin install --approve` automatically on behalf of a user; always surface the capability list and approval fingerprint for the user to confirm.
