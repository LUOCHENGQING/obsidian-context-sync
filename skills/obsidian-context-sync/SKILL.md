---
name: obsidian-context-sync
description: 连接桌面端 Obsidian 知识库，管理长对话上下文自动压缩摘要同步、阈值设置，以及切换为仅从 Obsidian 看板读取「已做好 / 没做好 / 接下来要做什么」。当用户询问 Obsidian 连接状态、要求手动压缩同步、调整阈值或从 Obsidian 恢复上下文时启用。
---

# Obsidian 上下文记忆同步手册

## 1. 查看连接状态与阈值

调用 `obsidian_status`，向用户汇报：
- 自动识别到的桌面 Obsidian Vault 路径与名称（读取自 `obsidian.json`，例如 `~/Documents/MyVault`）。
- 当前项目状态看板路径及 `obsidian://` 直达链接。
- 双阈值设置：
  - **压缩摘要阈值**（`compressThresholdTokens`，默认 `120,000`）
  - **Obsidian-Only 切换阈值**（`obsidianOnlyThresholdTokens`，默认 `180,000`）
- 当前会话实时 token 数与运行模式（`normal` / `compressed` / `obsidian_only`）。

## 2. 压缩提取并同步到 Obsidian

- **自动提取**：调用 `obsidian_compress_now`，自动解析 `transcript.jsonl`，提取初始目标、近期需求、已修改文件、命令、报错与最新进展，写入：
  - `<Vault>/20-项目/Antigravity上下文/<项目名>/<项目名>-当前状态看板.md`
  - `<Vault>/20-项目/Antigravity上下文/<项目名>/归档/<项目名>-<日期>-<会话短ID>.md`
- **语义精炼（推荐）**：随后调用 `obsidian_save_checkpoint`，把零散记录提炼为干净的 `done`、`unfinished`、`next_actions`、`key_decisions` 列表。`syncAutoSnapshot` 不会覆盖人工或 LLM 精炼过的这 4 个区块。

## 3. 从 Obsidian 恢复或切换为 Obsidian-Only 模式

- 当上下文达到 `obsidianOnlyThresholdTokens` 或用户刚执行 `/compact` / 新开会话时：
  1. 调用 `obsidian_read_state` 读取最新看板（用户在桌面 Obsidian 中直接勾选/修改的内容也会被实时读到）。
  2. 只依据看板中的 `done`、`unfinished`、`next_actions` 推进后续工作。
  3. 需要桌面核对时，可调用 `obsidian_open_in_app` 直接拉起桌面 Obsidian 定位到看板文件。

## 4. 修改阈值或 Vault 路径

当用户说“把阈值改成 8 万 / 15 万”或“换个 Obsidian 库”时，调用 `obsidian_configure`：
- 确保 `compressThresholdTokens < obsidianOnlyThresholdTokens`。
- 修改会持久化写入插件目录的 `config.json`，即时生效，无需重启。
