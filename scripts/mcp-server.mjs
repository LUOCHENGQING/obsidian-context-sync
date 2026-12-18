import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  buildObsidianUri,
  detectObsidianVault,
  getPluginRoot,
  loadConfig,
  saveConfig
} from "../lib/config.mjs";
import { startMcpStdioServer } from "../lib/mcp-stdio.mjs";
import {
  formatBoardForPrompt,
  getBoardPaths,
  readBoardState,
  saveSemanticCheckpoint,
  syncAutoSnapshot
} from "../lib/obsidian-store.mjs";
import { analyzeTranscript, resolveTranscriptPath } from "../lib/transcript.mjs";

const TOOLS = [
  {
    name: "obsidian_status",
    description:
      "查看当前连接的桌面 Obsidian Vault、上下文压缩/仅读阈值、当前项目状态看板路径、obsidian:// 直达链接，以及（若提供会话ID）当前对话 Token 占用与运行模式。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string", description: "工作区绝对路径（默认当前 cwd）" },
        conversationId: { type: "string", description: "当前会话 UUID（可选）" },
        transcriptPath: { type: "string", description: "transcript.jsonl 路径（可选）" }
      }
    }
  },
  {
    name: "obsidian_read_state",
    description:
      "从桌面 Obsidian 状态看板读取当前项目「已经做好了什么 / 没做好什么 / 接下来要做什么 / 关键决策」。达到 Obsidian-Only 阈值或新开/压缩会话时应调用此工具获取唯一事实来源。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string", description: "工作区绝对路径（默认当前 cwd）" },
        conversationId: { type: "string", description: "会话 UUID（可选）" },
        includeAutoSnapshot: { type: "boolean", description: "是否附带自动提取的原始摘要（默认 false）" },
        includeArchives: { type: "boolean", description: "是否列出最近归档文件（默认 true）" }
      }
    }
  },
  {
    name: "obsidian_save_checkpoint",
    description:
      "向桌面 Obsidian 状态看板写入或更新语义化的「已经做好了什么 / 没做好什么 / 接下来要做什么 / 关键决策」，同时可记录阶段总结到归档。支持 replace（替换指定区块）和 merge（在原条目上追加去重）。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string", description: "工作区绝对路径（默认当前 cwd）" },
        conversationId: { type: "string", description: "会话 UUID（可选）" },
        transcriptPath: { type: "string", description: "transcript.jsonl 路径（可选，用于附带统计 token）" },
        done: {
          type: "array",
          items: { type: "string" },
          description: "已经做好了什么（Done 列表）"
        },
        unfinished: {
          type: "array",
          items: { type: "string" },
          description: "没做好什么 / 遗留问题 / 卡点（Unfinished 列表）"
        },
        next_actions: {
          type: "array",
          items: { type: "string" },
          description: "接下来要做什么（Next Actions 列表）"
        },
        key_decisions: {
          type: "array",
          items: { type: "string" },
          description: "关键决策、文件路径、命令或约束（Key Context 列表）"
        },
        summary: { type: "string", description: "本次阶段的简短文字总结（写入归档日志，可选）" },
        mode: {
          type: "string",
          enum: ["replace", "merge"],
          description: "更新模式：replace 替换传入区块（未传入的区块保持不变），merge 追加去重。默认 replace"
        },
        openInApp: { type: "boolean", description: "保存后是否在桌面端 Obsidian 中打开该看板（默认 false）" }
      }
    }
  },
  {
    name: "obsidian_compress_now",
    description:
      "立即解析当前会话的 transcript.jsonl，执行上下文压缩摘要提取并写入桌面 Obsidian 状态看板与会话归档。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string", description: "工作区绝对路径（默认当前 cwd）" },
        conversationId: { type: "string", description: "当前会话 UUID（若无 transcriptPath 则建议提供）" },
        transcriptPath: { type: "string", description: "transcript.jsonl 路径（可选）" },
        reason: { type: "string", description: "触发原因标签（默认 manual_compress）" }
      }
    }
  },
  {
    name: "obsidian_configure",
    description:
      "修改并持久化插件配置：自动压缩阈值（compressThresholdTokens）、Obsidian-Only 切换阈值（obsidianOnlyThresholdTokens）、自定义 Vault 路径、存储子目录等。",
    inputSchema: {
      type: "object",
      properties: {
        vaultPath: { type: "string", description: "自定义 Obsidian Vault 根目录路径（传空字符串恢复自动识别）" },
        vaultName: { type: "string", description: "Obsidian Vault 名称（可选）" },
        baseFolder: { type: "string", description: "在 Vault 内的存储目录，默认 20-项目/Antigravity上下文" },
        compressThresholdTokens: { type: "number", description: "触发自动压缩提取摘要的 Token 阈值（默认 120000）" },
        obsidianOnlyThresholdTokens: { type: "number", description: "切换为仅从 Obsidian 读进度的 Token 阈值（默认 180000）" },
        autoSyncDeltaTokens: { type: "number", description: "超过压缩阈值后每增量多少 Token 自动同步一次（默认 40000）" },
        stopSyncMinTokens: { type: "number", description: "回合结束时自动补齐同步的最低 Token 阈值（默认 60000）" },
        injectOnSessionStart: { type: "boolean", description: "新会话启动时是否自动注入 Obsidian 看板（默认 true）" },
        notifyUserInline: { type: "boolean", description: "越过阈值时是否在对话流展示提示卡片（默认 true）" }
      }
    }
  },
  {
    name: "obsidian_open_in_app",
    description:
      "调用桌面端 Obsidian 打开指定笔记或当前项目状态看板（通过 obsidian:// URI）。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string", description: "工作区绝对路径（默认当前 cwd）" },
        relPath: { type: "string", description: "Vault 内相对路径（可选，默认当前项目状态看板）" },
        uri: { type: "string", description: "直接指定 obsidian:// URI（可选）" }
      }
    }
  }
];

function okJson(data) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2)
      }
    ]
  };
}

function errText(message) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: message
      }
    ]
  };
}

function listRecentArchives(archiveDir, limit = 5) {
  if (!fs.existsSync(archiveDir)) return [];
  const files = fs
    .readdirSync(archiveDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".md"))
    .map((d) => {
      const fullPath = path.join(archiveDir, d.name);
      const stat = fs.statSync(fullPath);
      return { name: d.name, path: fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit);
  return files;
}

function openObsidianUri(uri) {
  if (!uri || !uri.startsWith("obsidian://")) {
    throw new Error(`Refusing non-obsidian URI: ${uri}`);
  }
  if (process.platform === "darwin") {
    execFileSync("open", [uri], { stdio: "ignore" });
  } else if (process.platform === "win32") {
    execFileSync("cmd", ["/c", "start", "", uri], { stdio: "ignore" });
  } else {
    execFileSync("xdg-open", [uri], { stdio: "ignore" });
  }
}

async function handleToolCall(name, args) {
  const pluginRoot = getPluginRoot();
  const config = loadConfig(pluginRoot);
  const workspacePath = String(args.workspacePath || process.cwd());
  const conversationId = String(args.conversationId || "");

  if (name === "obsidian_configure") {
    try {
      const updated = saveConfig(args, pluginRoot);
      const vault = detectObsidianVault(updated);
      return okJson({
        ok: true,
        config: updated,
        vault
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }

  const vault = detectObsidianVault(config);
  if (!vault.vaultPath) {
    return errText(
      "未找到可用的 Obsidian Vault。请打开桌面端 Obsidian，或调用 obsidian_configure 设置 vaultPath。"
    );
  }

  if (name === "obsidian_status") {
    const paths = getBoardPaths(vault.vaultPath, config, workspacePath, conversationId);
    const board = readBoardState(vault.vaultPath, config, workspacePath, conversationId);
    const tPath = resolveTranscriptPath({
      transcriptPath: args.transcriptPath,
      conversationId
    });
    const analysis = tPath ? analyzeTranscript(tPath, config) : null;
    const obsidianUri = buildObsidianUri(vault.vaultName, paths.boardRelPath);

    return okJson({
      connected: true,
      vault,
      config,
      workspacePath,
      board: {
        exists: board.exists,
        path: paths.boardPath,
        relPath: paths.boardRelPath,
        obsidianUri,
        frontmatter: board.frontmatter,
        counts: {
          done: board.sections.done.length,
          unfinished: board.sections.unfinished.length,
          next_actions: board.sections.next_actions.length,
          key_decisions: board.sections.key_decisions.length
        }
      },
      session: analysis
        ? {
            transcriptPath: analysis.transcriptPath,
            contextTokens: analysis.contextTokens,
            tokenSource: analysis.tokenSource,
            mode: analysis.mode,
            totalSteps: analysis.totalSteps,
            checkpointCount: analysis.checkpointCount
          }
        : null
    });
  }

  if (name === "obsidian_read_state") {
    const board = readBoardState(vault.vaultPath, config, workspacePath, conversationId);
    const obsidianUri = buildObsidianUri(vault.vaultName, board.boardRelPath);
    const result = {
      exists: board.exists,
      vault,
      boardPath: board.boardPath,
      boardRelPath: board.boardRelPath,
      obsidianUri,
      frontmatter: board.frontmatter,
      sections: board.sections,
      formattedPromptView: formatBoardForPrompt(board, 2600)
    };
    if (args.includeAutoSnapshot) {
      result.autoSnapshot = board.autoSnapshot;
    }
    if (args.includeArchives !== false) {
      result.recentArchives = listRecentArchives(board.archiveDir, 5);
    }
    return okJson(result);
  }

  if (name === "obsidian_save_checkpoint") {
    const tPath = resolveTranscriptPath({
      transcriptPath: args.transcriptPath,
      conversationId
    });
    const analysis = tPath ? analyzeTranscript(tPath, config) : null;
    const saved = saveSemanticCheckpoint({
      vaultPath: vault.vaultPath,
      vaultName: vault.vaultName,
      config,
      workspacePath,
      conversationId,
      done: args.done,
      unfinished: args.unfinished,
      next_actions: args.next_actions,
      key_decisions: args.key_decisions,
      summary: args.summary ? String(args.summary) : "",
      mode: args.mode === "merge" ? "merge" : "replace",
      analysis
    });

    if (args.openInApp && saved.obsidianUri) {
      try {
        openObsidianUri(saved.obsidianUri);
      } catch {
        // non-fatal if Obsidian app cannot be focused in headless tests
      }
    }

    return okJson({
      ok: true,
      boardPath: saved.boardPath,
      boardRelPath: saved.boardRelPath,
      archivePath: saved.archivePath,
      obsidianUri: saved.obsidianUri,
      syncedAt: saved.syncedAt,
      sections: saved.sections
    });
  }

  if (name === "obsidian_compress_now") {
    const tPath = resolveTranscriptPath({
      transcriptPath: args.transcriptPath,
      conversationId
    });
    if (!tPath) {
      return errText(
        "未找到 transcript.jsonl。请传入 conversationId 或 transcriptPath，或先使用 obsidian_save_checkpoint 手动记录进度。"
      );
    }
    const analysis = analyzeTranscript(tPath, config);
    const synced = syncAutoSnapshot({
      vaultPath: vault.vaultPath,
      vaultName: vault.vaultName,
      config,
      workspacePath,
      conversationId,
      analysis,
      reason: String(args.reason || "manual_compress")
    });
    return okJson({
      ok: true,
      boardPath: synced.boardPath,
      archivePath: synced.archivePath,
      obsidianUri: synced.obsidianUri,
      syncedAt: synced.syncedAt,
      contextTokens: analysis.contextTokens,
      tokenSource: analysis.tokenSource,
      mode: analysis.mode,
      digest: analysis.formattedDigest
    });
  }

  if (name === "obsidian_open_in_app") {
    const paths = getBoardPaths(vault.vaultPath, config, workspacePath, conversationId);
    const targetUri = args.uri
      ? String(args.uri)
      : buildObsidianUri(vault.vaultName, args.relPath ? String(args.relPath) : paths.boardRelPath);
    try {
      openObsidianUri(targetUri);
      return okJson({ ok: true, openedUri: targetUri });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }

  return errText(`Unknown tool: ${name}`);
}

startMcpStdioServer({
  serverInfo: {
    name: "obsidian-context-sync",
    version: "1.0.0"
  },
  tools: TOOLS,
  onToolCall: handleToolCall
});
