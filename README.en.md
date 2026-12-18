# obsidian-context-sync

English | [简体中文](./README.md)

An **Antigravity** plugin that connects to your desktop **Obsidian** vault: automatically compresses and extracts session digests into Obsidian when conversation context grows too long, and switches to **reading "Done / Unfinished / Next Actions" solely from your Obsidian status board** once a configurable token threshold is reached.

---

## Key Features

1. **Zero-Config Desktop Obsidian Discovery**
   - Automatically reads desktop Obsidian configuration (`~/Library/Application Support/obsidian/obsidian.json` on macOS, `~/.config/obsidian/obsidian.json` on Linux, `%APPDATA%/obsidian/obsidian.json` on Windows) and selects the currently open vault (e.g., `~/Documents/MyVault`).
   - Can be overridden anytime via `obsidian_configure` or the `OBSIDIAN_VAULT_PATH` environment variable.

2. **Two-Stage Context Thresholds**
   - **Auto-Compress Threshold (default `120,000` tokens)**: On `PreInvocation` / `Stop` hooks or native `CHECKPOINT` events, parses `transcript.jsonl` (using exact `input_tokens + cache_read_tokens` when present, with byte-size fallback), extracts goals, modified files, recent commands, errors, and progress, and atomically writes to your Obsidian board and session archive.
   - **Obsidian-Only Mode Threshold (default `180,000` tokens)**: Activates `OBSIDIAN-ONLY MODE` by injecting the live Obsidian board and strict rules into the conversation, instructing the agent to **stop scanning early conversation history and rely exclusively on the Obsidian board for Done / Unfinished / Next Actions**.

3. **Safe Bidirectional Workflow**
   - **Preserves Semantic Sections**: Auto-compressed snapshots live inside `<!-- agy-auto-snapshot:... -->` markers and **never overwrite** the 4 semantic sections (`Done`, `Unfinished`, `Next Actions`, `Key Context`).
   - **Live Desktop Edit Sync**: Checking off or editing items directly in desktop Obsidian is automatically detected via `mtimeMs` on the next model call.
   - **Seamless `/compact` & Cross-Session Resume**: Pair high-threshold mode with `/compact` or start a fresh session—the `SessionStart` hook immediately restores your project board from Obsidian.

---

## Installation

Zero external runtime dependencies (Node.js >= 18 required):

```bash
git clone https://github.com/LUOCHENGQING/obsidian-context-sync.git ~/.gemini/config/plugins/obsidian-context-sync
```

Ensure the wrapper script is executable:

```bash
chmod +x ~/.gemini/config/plugins/obsidian-context-sync/bin/run-node.sh
```

---

## Vault Output Layout

```text
<Vault>/20-项目/Antigravity上下文/
├── Antigravity上下文总览.md
└── <projectSlug>/
    ├── <projectSlug>-当前状态看板.md
    └── 归档/
        └── <projectSlug>-YYYY-MM-DD-<id>.md
```

---

## MCP Tools (`obsidian_context`)

- `obsidian_status` — Inspect connected vault, thresholds, board path, `obsidian://` URI, and live token usage.
- `obsidian_read_state` — Read `Done`, `Unfinished`, `Next Actions`, and `Key Context` from Obsidian.
- `obsidian_save_checkpoint` — Write or refine the 4 semantic sections (`replace` or `merge` mode) and append to the archive.
- `obsidian_compress_now` — Manually compress and sync the current `transcript.jsonl` to Obsidian.
- `obsidian_configure` — Persist threshold, vault path, or folder settings in `config.json`.
- `obsidian_open_in_app` — Open the current project board in desktop Obsidian via `obsidian://`.

---

## Running Tests

```bash
node --test test/plugin.test.mjs
```

---

## License

[MIT](./LICENSE)
