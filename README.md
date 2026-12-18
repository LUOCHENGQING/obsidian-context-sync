# obsidian-context-sync

[English](./README.en.md) | 简体中文

连接桌面端 **Obsidian** 知识库的 **Antigravity** 插件：当长对话上下文超过阈值时，自动压缩提取摘要并同步到 Obsidian；当上下文达到更高阈值时，自动切换为**仅从 Obsidian 状态看板读取「已经做好了什么 / 没做好什么 / 接下来要做什么」**，防止长对话上下文过载、失焦或丢进度。

---

## 核心特性

1. **自动发现桌面端 Obsidian Vault**
   - 自动读取桌面端 Obsidian 配置文件（macOS `~/Library/Application Support/obsidian/obsidian.json`、Linux `~/.config/obsidian/obsidian.json`、Windows `%APPDATA%/obsidian/obsidian.json`），优先匹配当前正在打开的 Vault（如 `~/Documents/MyVault`）。
   - 支持通过 `obsidian_configure` 工具或 `OBSIDIAN_VAULT_PATH` 环境变量覆盖。

2. **双阈值上下文管理（自动压缩 + Obsidian-Only 接管）**
   - **自动压缩阈值（默认 `120,000` tokens）**：在 `PreInvocation` / `Stop` 钩子或触发原生 `CHECKPOINT` 时，自动解析会话 `transcript.jsonl`（优先读取模型精确 `input_tokens + cache_read_tokens`，无该字段时按字节回退估算），提取目标、修改文件、执行命令、报错与进展摘要，原子写入 Obsidian 状态看板与会话归档。
   - **Obsidian-Only 切换阈值（默认 `180,000` tokens）**：自动激活 `OBSIDIAN-ONLY MODE`，向当前会话注入 Obsidian 状态看板正文与强约束规则，要求 Agent **停止回翻早期长对话与历史文件，仅以 Obsidian 看板中的「已做好 / 没做好 / 接下来要做什么」作为唯一事实来源继续执行**。

3. **双向安全协作与无缝接续**
   - **不覆盖语义区**：自动提取摘要写入独立的 `<!-- agy-auto-snapshot:... -->` 区块，**绝不覆盖**你或 Agent 精炼维护的「已做好 / 没做好 / 接下来要做什么 / 关键决策」四个主区块。
   - **桌面修改热更新**：你在桌面端 Obsidian 直接勾选复选框或增改待办，下一次模型调用会自动检测文件 `mtimeMs` 变化并同步给 Agent。
   - **跨 `/compact` 与新会话接续**：触发高阈值后搭配 `/compact` 或新开对话，`SessionStart` 钩子会自动把 Obsidian 状态看板注入新会话，实现零上下文负担的无缝接续。
   - **不破坏现有知识库结构**：所有笔记仅写入 `<Vault>/<baseFolder>/`（默认 `20-项目/Antigravity上下文/`），绝不改动 Vault 内其他既有目录或索引。

---

## 快速安装

零第三方依赖（仅需 Node.js >= 18），将仓库克隆到 Antigravity 全局插件目录即可：

```bash
git clone https://github.com/LUOCHENGQING/obsidian-context-sync.git ~/.gemini/config/plugins/obsidian-context-sync
```

> 若提示权限或启动问题，确保 `bin/run-node.sh` 具备可执行权限：`chmod +x ~/.gemini/config/plugins/obsidian-context-sync/bin/run-node.sh`。

---

## Obsidian 写入目录结构

```text
<Vault>/20-项目/Antigravity上下文/
├── Antigravity上下文总览.md                 # 跨项目状态总览表
└── <projectSlug>/
    ├── <projectSlug>-当前状态看板.md         # 四大语义区块 + 自动压缩摘要
    └── 归档/
        └── <projectSlug>-YYYY-MM-DD-<id>.md # 每次压缩与里程碑归档
```

---

## 提供的 MCP 工具（`obsidian_context`）

| 工具名 | 用途 |
|---|---|
| `obsidian_status` | 查看连接的 Vault、双阈值、看板路径、`obsidian://` 链接与当前会话 Token 占用 |
| `obsidian_read_state` | 从 Obsidian 看板读取当前「已做好 / 没做好 / 接下来要做什么 / 关键决策」 |
| `obsidian_save_checkpoint` | 写入或更新语义化看板（支持 `replace` 与 `merge` 模式）并记录归档 |
| `obsidian_compress_now` | 立即解析当前会话 `transcript.jsonl` 执行压缩提取并写入 Obsidian |
| `obsidian_configure` | 修改并持久化阈值、Vault 路径、存储目录等配置 |
| `obsidian_open_in_app` | 通过 `obsidian://open?...` URI 直接在桌面 Obsidian App 中打开看板 |

---

## 配置项说明（`config.json`）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `vaultPath` | `""` | 自定义 Vault 根目录（留空则自动识别桌面 Obsidian） |
| `vaultName` | `""` | 自定义 Vault 名称（留空则取 Vault 目录名） |
| `baseFolder` | `"20-项目/Antigravity上下文"` | Vault 内的输出子目录 |
| `compressThresholdTokens` | `120000` | 触发自动压缩提取摘要的 Token 阈值 |
| `obsidianOnlyThresholdTokens` | `180000` | 触发仅从 Obsidian 看板读取进度的 Token 阈值 |
| `autoSyncDeltaTokens` | `40000` | 越过压缩阈值后每隔多少增量 Token 自动同步一次 |
| `stopSyncMinTokens` | `60000` | 回合结束时自动补齐同步的最低 Token 阈值 |
| `injectOnSessionStart` | `true` | 新会话启动时是否自动注入当前项目 Obsidian 看板 |
| `notifyUserInline` | `true` | 越过阈值时是否在对话流展示内联提示卡片 |

---

## 本地测试

```bash
node --test test/plugin.test.mjs
```

---

## License

[MIT](./LICENSE)
