import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function truncateText(text, maxLen = 200) {
  if (!text) return "";
  const normalized = String(text).replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`;
}

function extractUserRequestText(content) {
  if (!content) return "";
  const text = String(content);
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const raw = match ? match[1] : text;
  const cleaned = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .trim();
  return cleaned;
}

export function resolveTranscriptPath({ transcriptPath, conversationId } = {}) {
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    return transcriptPath;
  }
  if (!conversationId) return "";
  const home = os.homedir();
  const roots = [
    path.join(home, ".gemini", "antigravity", "brain"),
    path.join(home, ".gemini", "antigravity-cli", "brain"),
    path.join(home, ".gemini", "antigravity-ide", "brain")
  ];
  for (const root of roots) {
    const candidate = path.join(root, conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "";
}

function readFullCheckpointContent(transcriptPath, stepIndex) {
  if (!transcriptPath || stepIndex === undefined || stepIndex === null) return "";
  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  if (!fs.existsSync(fullPath)) return "";
  try {
    const raw = fs.readFileSync(fullPath, "utf8");
    const lines = raw.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      if (!line.includes(`"step_index":${stepIndex}`) && !line.includes(`"step_index": ${stepIndex}`)) {
        continue;
      }
      const entry = JSON.parse(line);
      if (entry.step_index === stepIndex && entry.type === "CHECKPOINT" && entry.content) {
        return String(entry.content);
      }
    }
  } catch {
    return "";
  }
  return "";
}

function pushUniqueLimited(arr, item, limit) {
  if (!item) return;
  const idx = arr.indexOf(item);
  if (idx !== -1) arr.splice(idx, 1);
  arr.push(item);
  if (arr.length > limit) {
    arr.shift();
  }
}

function safeParseArgs(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === "object") return rawArgs;
  if (typeof rawArgs === "string") {
    try {
      return JSON.parse(rawArgs);
    } catch {
      return null;
    }
  }
  return null;
}

export function analyzeTranscript(transcriptPath, config) {
  const empty = {
    exists: false,
    transcriptPath: transcriptPath || "",
    totalSteps: 0,
    userTurnCount: 0,
    plannerCalls: 0,
    checkpointCount: 0,
    lastCheckpointStep: -1,
    justCompacted: false,
    fileBytes: 0,
    contextTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    tokenSource: "estimated",
    mode: "normal",
    model: "",
    digest: {
      initialGoal: "",
      recentUserRequests: [],
      modifiedFiles: [],
      readFiles: [],
      recentCommands: [],
      recentErrors: [],
      recentProgress: [],
      lastCheckpointSummary: ""
    },
    formattedDigest: ""
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return empty;
  }

  const stat = fs.statSync(transcriptPath);
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const lines = raw.split("\n");

  let totalSteps = 0;
  let userTurnCount = 0;
  let plannerCalls = 0;
  let checkpointCount = 0;
  let lastCheckpointStep = -1;
  let lastPlannerStep = -1;
  let lastCheckpointEntry = null;

  let hasExactTokens = false;
  let latestInputTokens = 0;
  let latestCacheReadTokens = 0;
  let latestOutputTokens = 0;
  let latestModel = "";

  let initialGoal = "";
  const recentUserRequests = [];
  const modifiedFiles = [];
  const readFiles = [];
  const recentCommands = [];
  const recentErrors = [];
  const recentProgress = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    totalSteps += 1;
    const type = entry.type || "";
    const stepIndex = typeof entry.step_index === "number" ? entry.step_index : totalSteps - 1;

    if (type === "USER_INPUT") {
      userTurnCount += 1;
      const req = extractUserRequestText(entry.content);
      if (req) {
        if (!initialGoal) {
          initialGoal = truncateText(req, 300);
        }
        pushUniqueLimited(recentUserRequests, truncateText(req, 200), 4);
      }
    } else if (type === "PLANNER_RESPONSE") {
      plannerCalls += 1;
      lastPlannerStep = stepIndex;
      if (entry.model) latestModel = String(entry.model);
      if (entry.input_tokens !== undefined || entry.cache_read_tokens !== undefined) {
        hasExactTokens = true;
        latestInputTokens = Number(entry.input_tokens || 0);
        latestCacheReadTokens = Number(entry.cache_read_tokens || 0);
        latestOutputTokens = Number(entry.output_tokens || 0);
      }
      if (entry.content) {
        const text = truncateText(entry.content, 350);
        if (text) pushUniqueLimited(recentProgress, text, 3);
      }
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          const name = tc?.name || tc?.tool_name || "";
          const args = safeParseArgs(tc?.arguments || tc?.args);
          if (!args) continue;
          if (name === "write_file" || name === "edit_file") {
            const fp = args.Path || args.path || args.TargetFile;
            if (fp) pushUniqueLimited(modifiedFiles, String(fp), 15);
          } else if (name.endsWith("apply_edits")) {
            const cwd = args.cwd || "";
            const edits = Array.isArray(args.edits) ? args.edits : [];
            for (const ed of edits) {
              if (ed && ed.path) {
                const full = cwd && !path.isAbsolute(ed.path) ? path.join(cwd, ed.path) : ed.path;
                pushUniqueLimited(modifiedFiles, String(full), 15);
              }
            }
          } else if (name === "read_file") {
            const fp = args.Path || args.path;
            if (fp) pushUniqueLimited(readFiles, String(fp), 10);
          } else if (name.endsWith("read_slices")) {
            const slices = Array.isArray(args.slices) ? args.slices : [];
            for (const s of slices) {
              if (s?.path) pushUniqueLimited(readFiles, String(s.path), 10);
            }
          } else if (name === "run_command") {
            const cmd = args.CommandLine || args.command;
            if (cmd) pushUniqueLimited(recentCommands, truncateText(cmd, 140), 8);
          } else if (name.endsWith("run_checks")) {
            const cmds = Array.isArray(args.commands) ? args.commands : [];
            for (const c of cmds) {
              if (c?.command) pushUniqueLimited(recentCommands, truncateText(c.command, 140), 8);
            }
          }
        }
      }
    } else if (type === "CHECKPOINT") {
      checkpointCount += 1;
      lastCheckpointStep = stepIndex;
      lastCheckpointEntry = entry;
    } else if (type === "ERROR_MESSAGE") {
      const errText = truncateText(entry.error || entry.content || "", 180);
      if (errText) pushUniqueLimited(recentErrors, errText, 5);
    }

    if (entry.error && type !== "ERROR_MESSAGE") {
      const errText = truncateText(entry.error, 180);
      if (errText) pushUniqueLimited(recentErrors, errText, 5);
    }
  }

  let lastCheckpointSummary = "";
  if (lastCheckpointEntry) {
    let cpContent = String(lastCheckpointEntry.content || "");
    const truncated = Array.isArray(lastCheckpointEntry.truncated_fields)
      && lastCheckpointEntry.truncated_fields.includes("content");
    if (truncated) {
      const fullCp = readFullCheckpointContent(transcriptPath, lastCheckpointStep);
      if (fullCp) cpContent = fullCp;
    }
    lastCheckpointSummary = cpContent.trim().slice(0, 1200);
    if (cpContent.trim().length > 1200) {
      lastCheckpointSummary += "…";
    }
  }

  const fileBytes = stat.size;
  const contextTokens = hasExactTokens
    ? latestInputTokens + latestCacheReadTokens
    : Math.round(fileBytes / 3.5);
  const tokenSource = hasExactTokens ? "exact" : "estimated";

  const compressThreshold = Number(config?.compressThresholdTokens || 120000);
  const obsidianOnlyThreshold = Number(config?.obsidianOnlyThresholdTokens || 180000);
  const fallbackCompressBytes = Number(config?.fallbackCompressBytes || 450000);
  const fallbackObsidianOnlyBytes = Number(config?.fallbackObsidianOnlyBytes || 750000);

  let mode = "normal";
  if (tokenSource === "exact") {
    if (contextTokens >= obsidianOnlyThreshold) {
      mode = "obsidian_only";
    } else if (contextTokens >= compressThreshold) {
      mode = "compressed";
    }
  } else {
    if (fileBytes >= fallbackObsidianOnlyBytes || contextTokens >= obsidianOnlyThreshold) {
      mode = "obsidian_only";
    } else if (fileBytes >= fallbackCompressBytes || contextTokens >= compressThreshold) {
      mode = "compressed";
    }
  }

  const justCompacted = checkpointCount > 0 && lastCheckpointStep > lastPlannerStep;

  const digest = {
    initialGoal,
    recentUserRequests,
    modifiedFiles,
    readFiles,
    recentCommands,
    recentErrors,
    recentProgress,
    lastCheckpointSummary
  };

  const parts = [];
  if (initialGoal) parts.push(`- **初始目标**：${initialGoal}`);
  if (recentUserRequests.length > 0) {
    parts.push(`- **近期用户需求**：\n${recentUserRequests.map((r) => `  - ${r}`).join("\n")}`);
  }
  if (modifiedFiles.length > 0) {
    parts.push(`- **已修改文件（${modifiedFiles.length}）**：\n${modifiedFiles.map((f) => `  - \`${f}\``).join("\n")}`);
  }
  if (recentCommands.length > 0) {
    parts.push(`- **最近执行命令**：\n${recentCommands.map((c) => `  - \`${c}\``).join("\n")}`);
  }
  if (recentErrors.length > 0) {
    parts.push(`- **近期报错/卡点**：\n${recentErrors.map((e) => `  - ${e}`).join("\n")}`);
  }
  if (recentProgress.length > 0) {
    parts.push(`- **近期推进摘要**：\n${recentProgress.map((p) => `  - ${p}`).join("\n")}`);
  }
  if (lastCheckpointSummary) {
    parts.push(`- **原生 CHECKPOINT 摘录**：\n${lastCheckpointSummary}`);
  }

  let formattedDigest = parts.join("\n");
  if (formattedDigest.length > 2400) {
    formattedDigest = `${formattedDigest.slice(0, 2380)}\n…（摘要已按 2400 字符上限截断）`;
  }

  return {
    exists: true,
    transcriptPath,
    totalSteps,
    userTurnCount,
    plannerCalls,
    checkpointCount,
    lastCheckpointStep,
    justCompacted,
    fileBytes,
    contextTokens,
    inputTokens: latestInputTokens,
    cacheReadTokens: latestCacheReadTokens,
    outputTokens: latestOutputTokens,
    tokenSource,
    mode,
    model: latestModel,
    digest,
    formattedDigest
  };
}
