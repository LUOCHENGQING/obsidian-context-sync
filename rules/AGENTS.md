# Obsidian 上下文同步与防过载规则

1. **同步写入职责**：当对话触发自动压缩提醒（默认 `>= 120,000` tokens）、完成一个关键里程碑，或用户要求“同步到 Obsidian”时，主动调用 `obsidian_save_checkpoint`（`obsidian_context` MCP），用清晰简洁的中文条目维护四块核心内容：
   - `done`：已经做好了什么（附关键文件路径与验证结果）
   - `unfinished`：没做好什么 / 遗留问题 / 阻塞卡点
   - `next_actions`：接下来要做什么（按优先级排列）
   - `key_decisions`：关键决策、环境约束与重要路径
2. **Obsidian-Only 模式（最高优先级）**：当系统注入 `[obsidian-context-sync · OBSIDIAN-ONLY MODE ACTIVE]` 时（默认 `>= 180,000` tokens）：
   - **禁止**再回翻早期长对话历史或重复全量读取已处理过的历史文件；
   - **仅以** Obsidian 状态看板（注入内容或调用 `obsidian_read_state` 获取的最新版本）中的「已做好 / 没做好 / 接下来要做什么」作为唯一事实来源继续执行；
   - 每完成一步或状态变化，立即调用 `obsidian_save_checkpoint` 更新看板，并在回复中提醒用户可随时使用 `/compact` 或新开对话从 Obsidian 无缝接续。
3. **不破坏知识库结构**：所有状态笔记只写入配置目录（默认 `20-项目/Antigravity上下文/<项目名>/`），绝不修改、移动或删除 Vault 内其他既有目录与索引文件。
4. **直达链接**：在交付或同步汇报时，附上 `obsidian://open?...` 直达链接，方便用户一键在桌面端 Obsidian 查看或手动勾选待办。
