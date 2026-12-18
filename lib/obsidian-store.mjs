import fs from "node:fs";
import path from "node:path";
import { buildObsidianUri, resolveProjectSlug, writeFileAtomic } from "./config.mjs";

export const SECTION_TITLES = {
  done: "## ✅ 已经做好了什么（Done）",
  unfinished: "## ⚠️ 没做好什么 / 遗留与卡点（Unfinished & Blockers）",
  next_actions: "## 🎯 接下来要做什么（Next Actions）",
  key_decisions: "## 🧠 关键决策、路径与约束（Key Context）"
};

const PLACEHOLDER_ITEMS = {
  done: ["（尚无记录，等待首次自动压缩或 `obsidian_save_checkpoint` 写入）"],
  unfinished: ["（尚无记录）"],
  next_actions: ["（尚无记录）"],
  key_decisions: ["（尚无记录）"]
};

const STATUS_START = "<!-- agy-status:start -->";
const STATUS_END = "<!-- agy-status:end -->";
const AUTO_START = "<!-- agy-auto-snapshot:start -->";
const AUTO_END = "<!-- agy-auto-snapshot:end -->";

function formatDate(d = new Date()) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatDateTime(d = new Date()) {
  const date = formatDate(d);
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${date} ${hh}:${mi}:${ss}`;
}

function yamlEscape(val) {
  return String(val ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function getBoardPaths(vaultPath, config, workspacePath, conversationId = "") {
  const baseFolder = (config?.baseFolder || "20-项目/Antigravity上下文").replace(/^\/+|\/+$/g, "");
  const projectSlug = resolveProjectSlug(workspacePath);
  const projectDir = path.join(vaultPath, baseFolder, projectSlug);
  const boardFileName = `${projectSlug}-当前状态看板.md`;
  const boardPath = path.join(projectDir, boardFileName);
  const boardRelPath = `${baseFolder}/${projectSlug}/${boardFileName}`;

  const shortId = (conversationId || "session").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "session";
  const archiveFileName = `${projectSlug}-${formatDate()}-${shortId}.md`;
  const archiveDir = path.join(projectDir, "归档");
  const archivePath = path.join(archiveDir, archiveFileName);
  const archiveRelPath = `${baseFolder}/${projectSlug}/归档/${archiveFileName}`;

  const overviewRelPath = `${baseFolder}/Antigravity上下文总览.md`;
  const overviewPath = path.join(vaultPath, baseFolder, "Antigravity上下文总览.md");

  return {
    baseFolder,
    projectSlug,
    projectDir,
    boardPath,
    boardRelPath,
    archiveDir,
    archivePath,
    archiveRelPath,
    overviewPath,
    overviewRelPath
  };
}

function parseFrontmatter(content) {
  const fm = {};
  if (!content.startsWith("---\n")) return { frontmatter: fm, body: content };
  const endIdx = content.indexOf("\n---\n", 4);
  if (endIdx === -1) return { frontmatter: fm, body: content };
  const rawFm = content.slice(4, endIdx);
  const body = content.slice(endIdx + 5);
  for (const line of rawFm.split("\n")) {
    const m = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (m) {
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      fm[m[1]] = v;
    }
  }
  return { frontmatter: fm, body };
}

function extractMarkerBlock(content, startMarker, endMarker) {
  const s = content.indexOf(startMarker);
  const e = content.indexOf(endMarker);
  if (s === -1 || e === -1 || e <= s) return "";
  return content.slice(s + startMarker.length, e).trim();
}

function extractSectionText(body, heading) {
  const lines = body.split("\n");
  const collected = [];
  let inSection = false;
  for (const line of lines) {
    if (line.trim() === heading) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/.test(line)) {
      break;
    }
    if (inSection) {
      collected.push(line);
    }
  }
  return collected.join("\n").trim();
}

function parseItemsFromSection(sectionText, kind) {
  if (!sectionText) return [];
  const items = [];
  const placeholders = new Set(PLACEHOLDER_ITEMS[kind] || []);
  for (const rawLine of sectionText.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("<!--")) continue;
    let item = line
      .replace(/^-\s*\[[ xX]\]\s*/, "")
      .replace(/^[-*]\s+/, "")
      .trim();
    if (!item || placeholders.has(item)) continue;
    items.push(item);
  }
  return items;
}

function isPlaceholderList(items, kind) {
  if (!items || items.length === 0) return true;
  const placeholders = new Set(PLACEHOLDER_ITEMS[kind] || []);
  return items.every((item) => placeholders.has(item.trim()));
}

function dedupeItems(items) {
  const seen = new Set();
  const out = [];
  for (const raw of items || []) {
    const val = String(raw ?? "").trim();
    if (!val) continue;
    const key = val.replace(/\s+/g, " ");
    if (!seen.has(key)) {
      seen.add(key);
      out.push(val);
    }
  }
  return out;
}

function renderSectionLines(kind, items) {
  const clean = dedupeItems(items);
  const effective = clean.length > 0 ? clean : PLACEHOLDER_ITEMS[kind];
  if (kind === "done") {
    return effective
      .map((item) => (PLACEHOLDER_ITEMS.done.includes(item) ? `- ${item}` : `- [x] ${item}`))
      .join("\n");
  }
  if (kind === "unfinished" || kind === "next_actions") {
    return effective
      .map((item) => (PLACEHOLDER_ITEMS[kind].includes(item) ? `- ${item}` : `- [ ] ${item}`))
      .join("\n");
  }
  return effective.map((item) => `- ${item}`).join("\n");
}

function buildStatusCallout({
  mode,
  contextTokens,
  tokenSource,
  compressThreshold,
  obsidianOnlyThreshold,
  conversationId,
  workspacePath,
  syncedAt
}) {
  const modeLabel =
    mode === "obsidian_only"
      ? "OBSIDIAN_ONLY（仅从 Obsidian 读取进度）"
      : mode === "compressed"
        ? "COMPRESSED（已触发自动压缩摘要）"
        : "NORMAL（常规监控中）";
  const calloutType = mode === "obsidian_only" ? "warning" : mode === "compressed" ? "info" : "note";
  const sourceLabel = tokenSource === "exact" ? "精确模型 Token" : "文件字节估算";
  return [
    STATUS_START,
    `> [!${calloutType}] 运行状态：${modeLabel}`,
    `> - **当前上下文**：\`${Number(contextTokens || 0).toLocaleString("en-US")}\` tokens（${sourceLabel}）`,
    `> - **双阈值配置**：压缩 \`${Number(compressThreshold).toLocaleString("en-US")}\` / 仅读 Obsidian \`${Number(obsidianOnlyThreshold).toLocaleString("en-US")}\``,
    `> - **当前工作区**：\`${workspacePath || "unknown"}\``,
    `> - **最近会话 ID**：\`${conversationId || "unknown"}\``,
    `> - **最近同步时间**：\`${syncedAt}\``,
    STATUS_END
  ].join("\n");
}

function buildAutoSnapshotBlock({ reason, syncedAt, analysis }) {
  const digest = analysis?.formattedDigest || "（暂无可提取的程序化摘要）";
  return [
    AUTO_START,
    `## 🤖 自动压缩提取摘要（Auto-Compressed Transcript）`,
    ``,
    `> 最近同步：\`${syncedAt}\` ｜ 触发原因：\`${reason || "manual"}\` ｜ 步数：\`${analysis?.totalSteps ?? 0}\` ｜ Tokens：\`${analysis?.contextTokens ?? 0}\`（${analysis?.tokenSource || "estimated"}）`,
    ``,
    digest,
    AUTO_END
  ].join("\n");
}

function renderBoardDocument({
  title,
  created,
  updated,
  syncedAt,
  workspacePath,
  conversationId,
  mode,
  contextTokens,
  tokenSource,
  compressThreshold,
  obsidianOnlyThreshold,
  lastStep,
  sections,
  autoSnapshotBlock
}) {
  const fm = [
    "---",
    `title: "${yamlEscape(title)}"`,
    `type: project-note`,
    `source: "antigravity-session:${yamlEscape(conversationId || "unknown")}"`,
    "tags:",
    "  - Antigravity",
    "  - 上下文同步",
    "  - 项目看板",
    `workspace: "${yamlEscape(workspacePath || "")}"`,
    `session_id: "${yamlEscape(conversationId || "")}"`,
    `mode: "${yamlEscape(mode || "normal")}"`,
    `context_tokens: ${Number(contextTokens || 0)}`,
    `compress_threshold: ${Number(compressThreshold || 120000)}`,
    `obsidian_only_threshold: ${Number(obsidianOnlyThreshold || 180000)}`,
    `last_step: ${Number(lastStep || 0)}`,
    `created: ${created}`,
    `updated: ${updated}`,
    `last_synced_at: "${yamlEscape(syncedAt)}"`,
    "---"
  ].join("\n");

  const statusBlock = buildStatusCallout({
    mode,
    contextTokens,
    tokenSource,
    compressThreshold,
    obsidianOnlyThreshold,
    conversationId,
    workspacePath,
    syncedAt
  });

  return [
    fm,
    "",
    `# ${title}`,
    "",
    statusBlock,
    "",
    SECTION_TITLES.done,
    renderSectionLines("done", sections.done),
    "",
    SECTION_TITLES.unfinished,
    renderSectionLines("unfinished", sections.unfinished),
    "",
    SECTION_TITLES.next_actions,
    renderSectionLines("next_actions", sections.next_actions),
    "",
    SECTION_TITLES.key_decisions,
    renderSectionLines("key_decisions", sections.key_decisions),
    "",
    autoSnapshotBlock,
    ""
  ].join("\n");
}

function appendArchiveEntry({
  archivePath,
  projectSlug,
  conversationId,
  workspacePath,
  syncedAt,
  reason,
  analysis,
  sections,
  summaryNote
}) {
  const today = formatDate();
  const title = `${projectSlug} · 会话上下文归档（${today}）`;
  const existing = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, "utf8") : "";

  const entryLines = [
    `## ${syncedAt} · \`${reason || "sync"}\`（${Number(analysis?.contextTokens || 0).toLocaleString("en-US")} tokens / step ${analysis?.totalSteps ?? 0}）`,
    ""
  ];
  if (summaryNote) {
    entryLines.push(`- **阶段总结**：${summaryNote}`);
  }
  if (sections?.done?.length) {
    entryLines.push(`- **已做好**：${sections.done.slice(0, 5).join("；")}`);
  }
  if (sections?.unfinished?.length) {
    entryLines.push(`- **没做好/卡点**：${sections.unfinished.slice(0, 5).join("；")}`);
  }
  if (sections?.next_actions?.length) {
    entryLines.push(`- **接下来要做**：${sections.next_actions.slice(0, 5).join("；")}`);
  }
  if (analysis?.formattedDigest) {
    entryLines.push("", "### 自动提取压缩摘要", "", analysis.formattedDigest);
  }
  entryLines.push("", "---", "");

  if (!existing) {
    const header = [
      "---",
      `title: "${yamlEscape(title)}"`,
      `type: project-note`,
      `source: "antigravity-session:${yamlEscape(conversationId || "unknown")}"`,
      "tags:",
      "  - Antigravity",
      "  - 上下文归档",
      `workspace: "${yamlEscape(workspacePath || "")}"`,
      `session_id: "${yamlEscape(conversationId || "")}"`,
      `created: ${today}`,
      `updated: ${today}`,
      "---",
      "",
      `# ${title}`,
      "",
      `> 关联主看板：[[${projectSlug}-当前状态看板]]`,
      ""
    ].join("\n");
    writeFileAtomic(archivePath, header + entryLines.join("\n"));
    return;
  }

  const updatedContent = existing.replace(/^updated:\s*.+$/m, `updated: ${today}`);
  writeFileAtomic(archivePath, `${updatedContent.trimEnd()}\n\n${entryLines.join("\n")}`);
}

function updateOverviewIndex(vaultPath, config, currentProjectSlug, currentBoardInfo) {
  const baseFolder = (config?.baseFolder || "20-项目/Antigravity上下文").replace(/^\/+|\/+$/g, "");
  const baseDir = path.join(vaultPath, baseFolder);
  fs.mkdirSync(baseDir, { recursive: true });
  const overviewPath = path.join(baseDir, "Antigravity上下文总览.md");
  const today = formatDate();

  const rows = [];
  for (const dirent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const slug = dirent.name;
    const bp = path.join(baseDir, slug, `${slug}-当前状态看板.md`);
    if (!fs.existsSync(bp)) continue;
    try {
      const content = fs.readFileSync(bp, "utf8");
      const { frontmatter } = parseFrontmatter(content);
      const rel = `${baseFolder}/${slug}/${slug}-当前状态看板`;
      rows.push({
        slug,
        link: `[[${rel}|${slug}]]`,
        mode: frontmatter.mode || "normal",
        tokens: frontmatter.context_tokens || "0",
        updated: frontmatter.last_synced_at || frontmatter.updated || ""
      });
    } catch {
      // skip unreadable board
    }
  }

  rows.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  const tableLines = rows.length
    ? rows.map((r) => `| ${r.link} | \`${r.mode}\` | ${r.tokens} | ${r.updated} |`)
    : [`| [[${currentBoardInfo.boardRelPath.replace(/\.md$/, "")}|${currentProjectSlug}]] | \`${currentBoardInfo.mode}\` | ${currentBoardInfo.contextTokens} | ${currentBoardInfo.syncedAt} |`];

  const doc = [
    "---",
    `title: "Antigravity 上下文同步总览"`,
    `type: project-note`,
    `source: "antigravity-plugin:obsidian-context-sync"`,
    "tags:",
    "  - Antigravity",
    "  - 上下文同步",
    "  - 索引",
    `created: ${today}`,
    `updated: ${today}`,
    "---",
    "",
    "# Antigravity 上下文同步总览",
    "",
    "> 由 `obsidian-context-sync` 插件自动维护。各项目看板相互独立，上下文达到阈值时 Agent 会直接从对应项目看板继续执行。",
    "",
    "| 项目看板 | 当前模式 | 最近 Tokens | 最近同步时间 |",
    "|---|---|---|---|",
    ...tableLines,
    ""
  ].join("\n");

  writeFileAtomic(overviewPath, doc);
}

export function readBoardState(vaultPath, config, workspacePath, conversationId = "") {
  const paths = getBoardPaths(vaultPath, config, workspacePath, conversationId);
  if (!fs.existsSync(paths.boardPath)) {
    return {
      exists: false,
      ...paths,
      frontmatter: {},
      sections: {
        done: [],
        unfinished: [],
        next_actions: [],
        key_decisions: []
      },
      autoSnapshot: "",
      mtimeMs: 0,
      obsidianUri: ""
    };
  }

  const stat = fs.statSync(paths.boardPath);
  const raw = fs.readFileSync(paths.boardPath, "utf8");
  const { frontmatter, body } = parseFrontmatter(raw);

  const sections = {
    done: parseItemsFromSection(extractSectionText(body, SECTION_TITLES.done), "done"),
    unfinished: parseItemsFromSection(extractSectionText(body, SECTION_TITLES.unfinished), "unfinished"),
    next_actions: parseItemsFromSection(extractSectionText(body, SECTION_TITLES.next_actions), "next_actions"),
    key_decisions: parseItemsFromSection(extractSectionText(body, SECTION_TITLES.key_decisions), "key_decisions")
  };

  const autoSnapshot = extractMarkerBlock(body, AUTO_START, AUTO_END);

  return {
    exists: true,
    ...paths,
    frontmatter,
    sections,
    autoSnapshot,
    mtimeMs: stat.mtimeMs,
    obsidianUri: ""
  };
}

function buildInitialSectionsFromAnalysis(analysis) {
  const d = analysis?.digest || {};
  const done = [];
  if (d.modifiedFiles?.length) {
    done.push(`已修改/创建文件：${d.modifiedFiles.slice(0, 6).map((f) => `\`${f}\``).join("、")}`);
  }
  if (d.recentProgress?.length) {
    done.push(`阶段进展：${d.recentProgress[d.recentProgress.length - 1]}`);
  }

  const unfinished = [];
  if (d.recentErrors?.length) {
    for (const err of d.recentErrors.slice(0, 3)) {
      unfinished.push(`待排查报错：${err}`);
    }
  }

  const nextActions = [];
  if (d.recentUserRequests?.length) {
    nextActions.push(`继续推进用户目标：${d.recentUserRequests[d.recentUserRequests.length - 1]}`);
  }

  const keyDecisions = [];
  if (d.initialGoal) {
    keyDecisions.push(`初始需求：${d.initialGoal}`);
  }
  if (d.recentCommands?.length) {
    keyDecisions.push(`近期命令参考：${d.recentCommands.slice(-3).map((c) => `\`${c}\``).join("；")}`);
  }

  return {
    done,
    unfinished,
    next_actions: nextActions,
    key_decisions: keyDecisions
  };
}

export function syncAutoSnapshot({
  vaultPath,
  vaultName,
  config,
  workspacePath,
  conversationId,
  analysis,
  reason = "auto_compress"
}) {
  const paths = getBoardPaths(vaultPath, config, workspacePath, conversationId);
  const existing = readBoardState(vaultPath, config, workspacePath, conversationId);
  const today = formatDate();
  const syncedAt = formatDateTime();

  const fallbackSections = buildInitialSectionsFromAnalysis(analysis);
  const sections = {
    done: isPlaceholderList(existing.sections.done, "done") ? fallbackSections.done : existing.sections.done,
    unfinished: isPlaceholderList(existing.sections.unfinished, "unfinished")
      ? fallbackSections.unfinished
      : existing.sections.unfinished,
    next_actions: isPlaceholderList(existing.sections.next_actions, "next_actions")
      ? fallbackSections.next_actions
      : existing.sections.next_actions,
    key_decisions: isPlaceholderList(existing.sections.key_decisions, "key_decisions")
      ? fallbackSections.key_decisions
      : existing.sections.key_decisions
  };

  const title = existing.frontmatter.title || `${paths.projectSlug} · 当前状态看板`;
  const created = existing.frontmatter.created || today;
  const mode = analysis?.mode || existing.frontmatter.mode || "normal";
  const contextTokens = analysis?.contextTokens ?? Number(existing.frontmatter.context_tokens || 0);
  const lastStep = analysis?.totalSteps ?? Number(existing.frontmatter.last_step || 0);

  const autoSnapshotBlock = buildAutoSnapshotBlock({ reason, syncedAt, analysis });

  const doc = renderBoardDocument({
    title,
    created,
    updated: today,
    syncedAt,
    workspacePath,
    conversationId,
    mode,
    contextTokens,
    tokenSource: analysis?.tokenSource || "estimated",
    compressThreshold: config.compressThresholdTokens,
    obsidianOnlyThreshold: config.obsidianOnlyThresholdTokens,
    lastStep,
    sections,
    autoSnapshotBlock
  });

  writeFileAtomic(paths.boardPath, doc);
  appendArchiveEntry({
    archivePath: paths.archivePath,
    projectSlug: paths.projectSlug,
    conversationId,
    workspacePath,
    syncedAt,
    reason,
    analysis,
    sections
  });
  updateOverviewIndex(vaultPath, config, paths.projectSlug, {
    boardRelPath: paths.boardRelPath,
    mode,
    contextTokens,
    syncedAt
  });

  const stat = fs.statSync(paths.boardPath);
  return {
    ...paths,
    mtimeMs: stat.mtimeMs,
    syncedAt,
    mode,
    contextTokens,
    sections,
    obsidianUri: buildObsidianUri(vaultName, paths.boardRelPath)
  };
}

export function saveSemanticCheckpoint({
  vaultPath,
  vaultName,
  config,
  workspacePath,
  conversationId,
  done,
  unfinished,
  next_actions,
  key_decisions,
  summary = "",
  mode = "replace",
  analysis = null
}) {
  const paths = getBoardPaths(vaultPath, config, workspacePath, conversationId);
  const existing = readBoardState(vaultPath, config, workspacePath, conversationId);
  const today = formatDate();
  const syncedAt = formatDateTime();

  const applyField = (incoming, current) => {
    if (incoming === undefined) return current;
    const list = Array.isArray(incoming) ? incoming : [incoming];
    if (mode === "merge") {
      return dedupeItems([...(current || []), ...list]);
    }
    return dedupeItems(list);
  };

  const sections = {
    done: applyField(done, existing.sections.done),
    unfinished: applyField(unfinished, existing.sections.unfinished),
    next_actions: applyField(next_actions, existing.sections.next_actions),
    key_decisions: applyField(key_decisions, existing.sections.key_decisions)
  };

  const title = existing.frontmatter.title || `${paths.projectSlug} · 当前状态看板`;
  const created = existing.frontmatter.created || today;
  const runtimeMode = analysis?.mode || existing.frontmatter.mode || "normal";
  const contextTokens = analysis?.contextTokens ?? Number(existing.frontmatter.context_tokens || 0);
  const lastStep = analysis?.totalSteps ?? Number(existing.frontmatter.last_step || 0);

  const autoSnapshotBlock = existing.autoSnapshot
    ? `${AUTO_START}\n${existing.autoSnapshot}\n${AUTO_END}`
    : buildAutoSnapshotBlock({ reason: "semantic_checkpoint", syncedAt, analysis });

  const doc = renderBoardDocument({
    title,
    created,
    updated: today,
    syncedAt,
    workspacePath,
    conversationId,
    mode: runtimeMode,
    contextTokens,
    tokenSource: analysis?.tokenSource || "exact",
    compressThreshold: config.compressThresholdTokens,
    obsidianOnlyThreshold: config.obsidianOnlyThresholdTokens,
    lastStep,
    sections,
    autoSnapshotBlock
  });

  writeFileAtomic(paths.boardPath, doc);

  if (summary || analysis) {
    appendArchiveEntry({
      archivePath: paths.archivePath,
      projectSlug: paths.projectSlug,
      conversationId,
      workspacePath,
      syncedAt,
      reason: "semantic_checkpoint",
      analysis,
      sections,
      summaryNote: summary
    });
  }

  updateOverviewIndex(vaultPath, config, paths.projectSlug, {
    boardRelPath: paths.boardRelPath,
    mode: runtimeMode,
    contextTokens,
    syncedAt
  });

  const stat = fs.statSync(paths.boardPath);
  return {
    ...paths,
    mtimeMs: stat.mtimeMs,
    syncedAt,
    mode: runtimeMode,
    contextTokens,
    sections,
    obsidianUri: buildObsidianUri(vaultName, paths.boardRelPath)
  };
}

export function formatBoardForPrompt(boardState, maxChars = 2200) {
  if (!boardState || !boardState.exists) {
    return "（Obsidian 看板尚未建立，请先调用 `obsidian_save_checkpoint` 创建。）";
  }

  const lines = [];
  const pushSection = (label, items) => {
    lines.push(label);
    if (!items || items.length === 0) {
      lines.push("- （无）");
    } else {
      for (const item of items) {
        lines.push(`- ${item}`);
      }
    }
    lines.push("");
  };

  pushSection("### ✅ 已经做好了什么（Done）", boardState.sections.done);
  pushSection("### ⚠️ 没做好什么 / 遗留与卡点（Unfinished）", boardState.sections.unfinished);
  pushSection("### 🎯 接下来要做什么（Next Actions）", boardState.sections.next_actions);
  if (boardState.sections.key_decisions?.length) {
    pushSection("### 🧠 关键决策与约束（Key Context）", boardState.sections.key_decisions);
  }

  let out = lines.join("\n").trim();
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars - 24)}\n…（看板内容已按长度上限截断）`;
  }
  return out;
}
