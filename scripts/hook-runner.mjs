import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildObsidianUri,
  detectObsidianVault,
  getPluginRoot,
  loadConfig,
  writeFileAtomic
} from "../lib/config.mjs";
import {
  formatBoardForPrompt,
  getBoardPaths,
  readBoardState,
  syncAutoSnapshot
} from "../lib/obsidian-store.mjs";
import { analyzeTranscript, resolveTranscriptPath } from "../lib/transcript.mjs";

function readStdinAll() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function getStateFilePath(payload) {
  const convId = String(payload?.conversationId || "default").replace(/[^a-zA-Z0-9_-]/g, "");
  const artDir = payload?.artifactDirectoryPath ? String(payload.artifactDirectoryPath) : "";
  if (artDir) {
    return path.join(artDir, "scratch", `.obsidian_context_sync_state_${convId}.json`);
  }
  return path.join(os.tmpdir(), `agy-obsidian-context-sync-state-${convId}.json`);
}

function loadHookState(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      return JSON.parse(fs.readFileSync(statePath, "utf8"));
    }
  } catch {
    // ignore corrupt state
  }
  return {
    lastMode: "normal",
    lastSyncedTokens: 0,
    lastSyncedStep: 0,
    lastCheckpointCount: 0,
    lastInjectedBucket: -1,
    lastObservedBoardMtimeMs: 0,
    obsidianOnlyNotified: false
  };
}

function saveHookState(statePath, state) {
  try {
    writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // non-fatal
  }
}

function buildSystemStep(systemText, userMarkdown = "") {
  const step = {
    systemMessage: {
      systemMessage: systemText
    }
  };
  if (userMarkdown) {
    step.systemMessage.metadata = {
      user_markdown: userMarkdown
    };
  }
  return step;
}

function handleSessionStart(payload, config, vault, workspacePath) {
  const conversationId = String(payload?.conversationId || "");
  const paths = getBoardPaths(vault.vaultPath, config, workspacePath, conversationId);
  const obsidianUri = buildObsidianUri(vault.vaultName, paths.boardRelPath);
  const board = readBoardState(vault.vaultPath, config, workspacePath, conversationId);

  const statePath = getStateFilePath(payload);
  const state = loadHookState(statePath);
  if (board.exists && board.mtimeMs) {
    state.lastObservedBoardMtimeMs = board.mtimeMs;
    saveHookState(statePath, state);
  }

  if (board.exists && config.injectOnSessionStart) {
    const summaryView = formatBoardForPrompt(board, 2000);
    const msg = [
      `[obsidian-context-sync] 已连接桌面 Obsidian Vault（${vault.vaultName}）。`,
      `当前项目状态看板：\`${paths.boardPath}\`（[在 Obsidian 中打开](${obsidianUri})）`,
      `阈值策略：>= ${config.compressThresholdTokens.toLocaleString("en-US")} tokens 自动压缩摘要；>= ${config.obsidianOnlyThresholdTokens.toLocaleString("en-US")} tokens 切换为仅从 Obsidian 看板读取进度。`,
      "",
      "当前 Obsidian 看板记录如下（接续任务时优先参考）：",
      summaryView
    ].join("\n");

    return {
      injectSteps: [buildSystemStep(msg)]
    };
  }

  const msg = [
    `[obsidian-context-sync] 已连接桌面 Obsidian Vault（${vault.vaultName}）。`,
    `项目看板目标路径：\`${paths.boardPath}\`（压缩阈值 ${config.compressThresholdTokens.toLocaleString("en-US")} tokens / 仅读 Obsidian 阈值 ${config.obsidianOnlyThresholdTokens.toLocaleString("en-US")} tokens）。`
  ].join("\n");

  return {
    injectSteps: [buildSystemStep(msg)]
  };
}

function handlePreInvocation(payload, config, vault, workspacePath) {
  const conversationId = String(payload?.conversationId || "");
  const invocationNum = Number(payload?.invocationNum ?? 0);
  const tPath = resolveTranscriptPath({
    transcriptPath: payload?.transcriptPath,
    conversationId
  });

  if (!tPath) {
    return {};
  }

  const analysis = analyzeTranscript(tPath, config);
  if (!analysis.exists) {
    return {};
  }

  const statePath = getStateFilePath(payload);
  const state = loadHookState(statePath);

  const boardBefore = readBoardState(vault.vaultPath, config, workspacePath, conversationId);
  const boardEditedExternally =
    boardBefore.exists &&
    state.lastObservedBoardMtimeMs > 0 &&
    boardBefore.mtimeMs > state.lastObservedBoardMtimeMs + 5;

  const crossedToCompressed =
    analysis.mode === "compressed" && state.lastMode === "normal";
  const crossedToObsidianOnly =
    analysis.mode === "obsidian_only" && state.lastMode !== "obsidian_only";
  const newCheckpoint = analysis.checkpointCount > (state.lastCheckpointCount || 0);
  const deltaExceeded =
    analysis.mode !== "normal" &&
    analysis.contextTokens - (state.lastSyncedTokens || 0) >= Number(config.autoSyncDeltaTokens || 40000);

  let latestBoard = boardBefore;
  let justSynced = false;
  let syncReason = "";

  if (crossedToObsidianOnly || crossedToCompressed || newCheckpoint || deltaExceeded) {
    syncReason = crossedToObsidianOnly
      ? "threshold_obsidian_only"
      : crossedToCompressed
        ? "threshold_compress"
        : newCheckpoint
          ? "native_checkpoint"
          : "token_delta";

    const synced = syncAutoSnapshot({
      vaultPath: vault.vaultPath,
      vaultName: vault.vaultName,
      config,
      workspacePath,
      conversationId,
      analysis,
      reason: syncReason
    });

    latestBoard = readBoardState(vault.vaultPath, config, workspacePath, conversationId);
    state.lastSyncedTokens = analysis.contextTokens;
    state.lastSyncedStep = analysis.totalSteps;
    state.lastCheckpointCount = analysis.checkpointCount;
    state.lastObservedBoardMtimeMs = synced.mtimeMs;
    justSynced = true;
  } else if (boardBefore.exists) {
    state.lastObservedBoardMtimeMs = boardBefore.mtimeMs;
  }

  const obsidianUri = buildObsidianUri(vault.vaultName, latestBoard.boardRelPath);
  const bucketSize = Math.max(1000, Number(config.autoSyncDeltaTokens || 40000));
  const currentBucket = Math.floor(analysis.contextTokens / bucketSize);

  let result = {};

  if (analysis.mode === "obsidian_only") {
    const shouldInject =
      !state.obsidianOnlyNotified ||
      crossedToObsidianOnly ||
      invocationNum === 0 ||
      boardEditedExternally;

    if (shouldInject) {
      const boardText = formatBoardForPrompt(latestBoard, 2400);
      const editNotice = boardEditedExternally
        ? "\n> [!NOTE] 检测到你在桌面端 Obsidian 中刚更新过看板，以下为最新同步内容。"
        : "";
      const sysMsg = [
        `[obsidian-context-sync · OBSIDIAN-ONLY MODE ACTIVE]`,
        `当前对话上下文已达到 \`${analysis.contextTokens.toLocaleString("en-US")}\` tokens（>= 阈值 \`${config.obsidianOnlyThresholdTokens.toLocaleString("en-US")}\`）。`,
        `强制指令：从现在起，**不要再回翻早期长对话或重复检索历史过程**，请**只从下方 Obsidian 状态看板读取已经做好了什么、没做好什么、接下来要做什么**并直接继续执行。`,
        `每完成一个子任务或发现新卡点，必须调用 \`obsidian_save_checkpoint\` 更新 Obsidian 看板；也可建议用户随时执行 \`/compact\` 或新开会话以彻底释放历史上下文。`,
        `看板位置：\`${latestBoard.boardPath}\`（[在 Obsidian 中打开](${obsidianUri})）`,
        editNotice,
        "",
        boardText
      ]
        .filter(Boolean)
        .join("\n");

      const firstTimeBanner =
        !state.obsidianOnlyNotified && config.notifyUserInline
          ? `> **Obsidian 上下文切换已触发**：当前上下文约 \`${analysis.contextTokens.toLocaleString("en-US")}\` tokens（已达 \`${config.obsidianOnlyThresholdTokens.toLocaleString("en-US")}\` 阈值）。已自动同步摘要并切换为**仅从 Obsidian 看板读取进度**。👉 [在 Obsidian 中查看当前状态看板](${obsidianUri})`
          : "";

      result = {
        injectSteps: [buildSystemStep(sysMsg, firstTimeBanner)]
      };
      state.obsidianOnlyNotified = true;
      state.lastInjectedBucket = currentBucket;
    }
  } else if (analysis.mode === "compressed") {
    const bucketAdvanced = currentBucket > (state.lastInjectedBucket ?? -1);
    const shouldInject =
      crossedToCompressed ||
      (invocationNum === 0 && (bucketAdvanced || newCheckpoint || boardEditedExternally));

    if (shouldInject) {
      const boardText = formatBoardForPrompt(latestBoard, 1600);
      const sysMsg = [
        `[obsidian-context-sync · 自动压缩已同步]`,
        `当前上下文已达 \`${analysis.contextTokens.toLocaleString("en-US")}\` tokens（>= 压缩阈值 \`${config.compressThresholdTokens.toLocaleString("en-US")}\`）。`,
        `系统已自动将提取摘要写入桌面 Obsidian 看板：\`${latestBoard.boardPath}\`（[在 Obsidian 中打开](${obsidianUri})）。`,
        `请在当前关键进度处调用 \`obsidian_save_checkpoint\` 精炼更新「已经做好了什么 / 没做好什么 / 接下来要做什么」，确保后续达到 ${config.obsidianOnlyThresholdTokens.toLocaleString("en-US")} tokens 时可零损耗切换为仅读 Obsidian 模式。`,
        "",
        boardText
      ].join("\n");

      const firstTimeBanner =
        crossedToCompressed && config.notifyUserInline
          ? `> **Obsidian 自动压缩已触发**：当前上下文约 \`${analysis.contextTokens.toLocaleString("en-US")}\` tokens，已自动提取摘要存入桌面 Obsidian。👉 [打开状态看板](${obsidianUri})`
          : "";

      result = {
        injectSteps: [buildSystemStep(sysMsg, firstTimeBanner)]
      };
      state.lastInjectedBucket = currentBucket;
    }
  } else if (invocationNum === 0 && boardEditedExternally) {
    const boardText = formatBoardForPrompt(latestBoard, 1600);
    const sysMsg = [
      `[obsidian-context-sync] 检测到你在桌面端 Obsidian 中手动更新了状态看板（\`${latestBoard.boardPath}\`），以下是最新任务状态：`,
      "",
      boardText
    ].join("\n");
    result = {
      injectSteps: [buildSystemStep(sysMsg)]
    };
  }

  state.lastMode = analysis.mode;
  if (!justSynced && analysis.checkpointCount > (state.lastCheckpointCount || 0)) {
    state.lastCheckpointCount = analysis.checkpointCount;
  }
  saveHookState(statePath, state);

  return result;
}

function handleStop(payload, config, vault, workspacePath) {
  const conversationId = String(payload?.conversationId || "");
  const tPath = resolveTranscriptPath({
    transcriptPath: payload?.transcriptPath,
    conversationId
  });
  if (!tPath) return {};

  const analysis = analyzeTranscript(tPath, config);
  if (!analysis.exists) return {};

  const statePath = getStateFilePath(payload);
  const state = loadHookState(statePath);

  const shouldSync =
    analysis.mode !== "normal" ||
    analysis.contextTokens >= Number(config.stopSyncMinTokens || 60000) ||
    payload?.terminationReason === "MAX_TOKEN_BUDGET_EXCEEDED";

  if (shouldSync && analysis.totalSteps > (state.lastSyncedStep || 0)) {
    const synced = syncAutoSnapshot({
      vaultPath: vault.vaultPath,
      vaultName: vault.vaultName,
      config,
      workspacePath,
      conversationId,
      analysis,
      reason: `stop:${payload?.terminationReason || "turn_end"}`
    });
    state.lastMode = analysis.mode;
    state.lastSyncedTokens = analysis.contextTokens;
    state.lastSyncedStep = analysis.totalSteps;
    state.lastCheckpointCount = analysis.checkpointCount;
    state.lastObservedBoardMtimeMs = synced.mtimeMs;
    saveHookState(statePath, state);
  }

  return {};
}

function main() {
  const raw = readStdinAll().trim();
  if (!raw) {
    process.stdout.write("{}");
    return;
  }

  const payload = JSON.parse(raw);
  const event = String(payload?.hookEventName || "");
  const pluginRoot = getPluginRoot();
  const config = loadConfig(pluginRoot);
  const vault = detectObsidianVault(config);

  if (!vault.vaultPath) {
    process.stdout.write("{}");
    return;
  }

  const workspacePath = String(
    (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) ||
      payload?.cwd ||
      process.cwd()
  );

  let out = {};
  if (event === "SessionStart") {
    out = handleSessionStart(payload, config, vault, workspacePath);
  } else if (event === "PreInvocation") {
    out = handlePreInvocation(payload, config, vault, workspacePath);
  } else if (event === "Stop") {
    out = handleStop(payload, config, vault, workspacePath);
  }

  process.stdout.write(JSON.stringify(out || {}));
}

try {
  main();
} catch {
  process.stdout.write("{}");
}
