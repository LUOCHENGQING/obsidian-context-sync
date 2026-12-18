import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildObsidianUri,
  DEFAULT_CONFIG,
  detectObsidianVault,
  loadConfig,
  resolveProjectSlug,
  saveConfig
} from "../lib/config.mjs";
import {
  formatBoardForPrompt,
  getBoardPaths,
  readBoardState,
  saveSemanticCheckpoint,
  syncAutoSnapshot
} from "../lib/obsidian-store.mjs";
import { analyzeTranscript } from "../lib/transcript.mjs";

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(__filename), "..");

function makeTempDir(prefix = "ocs-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockTranscript(dir, entries, fullEntries = null) {
  const logsDir = path.join(dir, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const tPath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(tPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  if (fullEntries) {
    const fPath = path.join(logsDir, "transcript_full.jsonl");
    fs.writeFileSync(fPath, fullEntries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  }
  return tPath;
}

test("detectObsidianVault discovers obsidian.json and respects overrides", () => {
  const tmpVault = makeTempDir("ocs-vault-");
  const tmpHome = makeTempDir("ocs-home-");
  const prevHome = process.env.HOME;
  try {
    // 1) Auto-discovery from obsidian.json in HOME
    const obsConfigDir = path.join(tmpHome, "Library", "Application Support", "obsidian");
    const linuxObsConfigDir = path.join(tmpHome, ".config", "obsidian");
    fs.mkdirSync(obsConfigDir, { recursive: true });
    fs.mkdirSync(linuxObsConfigDir, { recursive: true });
    const mockObsJson = JSON.stringify({
      vaults: {
        v1: { path: tmpVault, ts: 1700000000000, open: true }
      }
    });
    fs.writeFileSync(path.join(obsConfigDir, "obsidian.json"), mockObsJson, "utf8");
    fs.writeFileSync(path.join(linuxObsConfigDir, "obsidian.json"), mockObsJson, "utf8");

    process.env.HOME = tmpHome;
    const detected = detectObsidianVault({ ...DEFAULT_CONFIG });
    assert.equal(path.resolve(detected.vaultPath), path.resolve(tmpVault));
    assert.equal(detected.vaultName, path.basename(tmpVault));
    assert.ok(detected.source.startsWith("obsidian.json:"));

    // 2) config.vaultPath override
    const byConfig = detectObsidianVault({ ...DEFAULT_CONFIG, vaultPath: tmpVault });
    assert.equal(path.resolve(byConfig.vaultPath), path.resolve(tmpVault));
    assert.equal(byConfig.source, "config.vaultPath");

    // 3) Env override takes highest priority
    const prevEnv = process.env.OBSIDIAN_VAULT_PATH;
    process.env.OBSIDIAN_VAULT_PATH = tmpVault;
    try {
      const byEnv = detectObsidianVault({ ...DEFAULT_CONFIG, vaultPath: "/nonexistent/path" });
      assert.equal(path.resolve(byEnv.vaultPath), path.resolve(tmpVault));
      assert.equal(byEnv.source, "env:OBSIDIAN_VAULT_PATH");
    } finally {
      if (prevEnv === undefined) delete process.env.OBSIDIAN_VAULT_PATH;
      else process.env.OBSIDIAN_VAULT_PATH = prevEnv;
    }

    // 4) Slug & URI helpers
    assert.equal(resolveProjectSlug("/Users/demo/workspace/gemini"), "gemini");
    assert.equal(
      buildObsidianUri("MyVault", "20-项目/Antigravity上下文/gemini/gemini-当前状态看板.md"),
      "obsidian://open?vault=MyVault&file=20-%E9%A1%B9%E7%9B%AE%2FAntigravity%E4%B8%8A%E4%B8%8B%E6%96%87%2Fgemini%2Fgemini-%E5%BD%93%E5%89%8D%E7%8A%B6%E6%80%81%E7%9C%8B%E6%9D%BF"
    );
  } finally {
    process.env.HOME = prevHome;
    fs.rmSync(tmpVault, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("analyzeTranscript computes exact tokens, detects checkpoints, and falls back to byte estimation", () => {
  const tmpDir = makeTempDir("ocs-tr-");
  try {
    // Exact token calculation + CHECKPOINT full recovery
    const compactEntries = [
      {
        step_index: 0,
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n实现一个连接 Obsidian 的上下文压缩插件\n</USER_REQUEST>"
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 15000,
        cache_read_tokens: 110000,
        output_tokens: 500,
        content: "已完成核心目录规划并创建 plugin.json。",
        tool_calls: [
          { name: "write_file", arguments: JSON.stringify({ Path: "/tmp/a.mjs" }) },
          { name: "run_command", arguments: JSON.stringify({ CommandLine: "node --test" }) }
        ]
      },
      {
        step_index: 2,
        type: "ERROR_MESSAGE",
        error: "ENOENT: missing mock file"
      },
      {
        step_index: 3,
        type: "CHECKPOINT",
        content: "truncated...",
        truncated_fields: ["content"]
      }
    ];
    const fullEntries = [
      {
        step_index: 3,
        type: "CHECKPOINT",
        content: "# Resuming from a compaction\n已完成 A 和 B，下一步需要运行测试 C。"
      }
    ];
    const tPath = makeMockTranscript(tmpDir, compactEntries, fullEntries);
    const res = analyzeTranscript(tPath, DEFAULT_CONFIG);
    assert.equal(res.exists, true);
    assert.equal(res.tokenSource, "exact");
    assert.equal(res.contextTokens, 125000);
    assert.equal(res.mode, "compressed");
    assert.equal(res.checkpointCount, 1);
    assert.equal(res.justCompacted, true);
    assert.deepEqual(res.digest.modifiedFiles, ["/tmp/a.mjs"]);
    assert.deepEqual(res.digest.recentCommands, ["node --test"]);
    assert.ok(res.digest.lastCheckpointSummary.includes("下一步需要运行测试 C"));

    // Byte estimation fallback when no token fields exist
    const subDir = path.join(tmpDir, "fallback");
    const bigText = "A".repeat(1000);
    const estPath = makeMockTranscript(subDir, [
      { step_index: 0, type: "USER_INPUT", content: `<USER_REQUEST>\n${bigText}\n</USER_REQUEST>` }
    ]);
    const estRes = analyzeTranscript(estPath, {
      ...DEFAULT_CONFIG,
      fallbackCompressBytes: 500,
      fallbackObsidianOnlyBytes: 5000
    });
    assert.equal(estRes.tokenSource, "estimated");
    assert.equal(estRes.mode, "compressed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("obsidian-store preserves semantic sections across syncAutoSnapshot and supports replace/merge", () => {
  const tmpVault = makeTempDir("ocs-store-");
  const workspace = "/tmp/my-test-project";
  try {
    // 1. Save semantic checkpoint first
    const saved1 = saveSemanticCheckpoint({
      vaultPath: tmpVault,
      vaultName: "MockVault",
      config: DEFAULT_CONFIG,
      workspacePath: workspace,
      conversationId: "conv-12345678",
      done: ["完成架构设计"],
      unfinished: ["未跑端到端测试"],
      next_actions: ["编写并执行 E2E 测试"],
      key_decisions: ["默认双阈值 120k / 180k"],
      summary: "第一阶段完成"
    });
    assert.ok(fs.existsSync(saved1.boardPath));
    assert.ok(fs.existsSync(saved1.archivePath));
    assert.ok(fs.existsSync(saved1.overviewPath));

    const content1 = fs.readFileSync(saved1.boardPath, "utf8");
    assert.ok(content1.includes("type: project-note"));
    assert.ok(content1.includes("## ✅ 已经做好了什么（Done）"));
    assert.ok(content1.includes("- [x] 完成架构设计"));
    assert.ok(content1.includes("- [ ] 未跑端到端测试"));

    // 2. Auto snapshot must NOT overwrite semantic sections
    const trDir = makeTempDir("ocs-store-tr-");
    try {
      const tPath = makeMockTranscript(trDir, [
        { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n测试任务\n</USER_REQUEST>" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          input_tokens: 190000,
          cache_read_tokens: 0,
          content: "自动推进中"
        }
      ]);
      const analysis = analyzeTranscript(tPath, DEFAULT_CONFIG);
      assert.equal(analysis.mode, "obsidian_only");

      syncAutoSnapshot({
        vaultPath: tmpVault,
        vaultName: "MockVault",
        config: DEFAULT_CONFIG,
        workspacePath: workspace,
        conversationId: "conv-12345678",
        analysis,
        reason: "threshold_obsidian_only"
      });

      const boardAfterAuto = readBoardState(tmpVault, DEFAULT_CONFIG, workspace, "conv-12345678");
      assert.deepEqual(boardAfterAuto.sections.done, ["完成架构设计"]);
      assert.deepEqual(boardAfterAuto.sections.unfinished, ["未跑端到端测试"]);
      assert.deepEqual(boardAfterAuto.sections.next_actions, ["编写并执行 E2E 测试"]);
      assert.equal(boardAfterAuto.frontmatter.mode, "obsidian_only");
      assert.ok(boardAfterAuto.autoSnapshot.includes("自动推进中"));
    } finally {
      fs.rmSync(trDir, { recursive: true, force: true });
    }

    // 3. Merge mode & replace mode
    saveSemanticCheckpoint({
      vaultPath: tmpVault,
      vaultName: "MockVault",
      config: DEFAULT_CONFIG,
      workspacePath: workspace,
      conversationId: "conv-12345678",
      done: ["完成 E2E 测试"],
      unfinished: [],
      mode: "merge"
    });
    const merged = readBoardState(tmpVault, DEFAULT_CONFIG, workspace, "conv-12345678");
    assert.deepEqual(merged.sections.done, ["完成架构设计", "完成 E2E 测试"]);
    assert.deepEqual(merged.sections.unfinished, ["未跑端到端测试"]);

    saveSemanticCheckpoint({
      vaultPath: tmpVault,
      vaultName: "MockVault",
      config: DEFAULT_CONFIG,
      workspacePath: workspace,
      conversationId: "conv-12345678",
      unfinished: [],
      mode: "replace"
    });
    const replaced = readBoardState(tmpVault, DEFAULT_CONFIG, workspace, "conv-12345678");
    assert.deepEqual(replaced.sections.unfinished, []);
    assert.ok(formatBoardForPrompt(replaced).includes("完成 E2E 测试"));
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test("hook-runner handles SessionStart, PreInvocation thresholds/debounce/external edits, and Stop", () => {
  const tmpVault = makeTempDir("ocs-hook-vault-");
  const tmpArt = makeTempDir("ocs-hook-art-");
  const tmpTr = makeTempDir("ocs-hook-tr-");
  const workspace = "/tmp/hook-demo-ws";
  const convId = "conv-hook-001";

  const runHook = (payload) => {
    const res = spawnSync(
      path.join(PLUGIN_ROOT, "bin", "run-node.sh"),
      [path.join(PLUGIN_ROOT, "scripts", "hook-runner.mjs")],
      {
        cwd: PLUGIN_ROOT,
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: {
          ...process.env,
          OBSIDIAN_VAULT_PATH: tmpVault
        }
      }
    );
    assert.equal(res.status, 0, `Hook exited with ${res.status}: ${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  try {
    // 1. SessionStart without existing board
    const ss1 = runHook({
      hookEventName: "SessionStart",
      conversationId: convId,
      workspacePaths: [workspace],
      artifactDirectoryPath: tmpArt
    });
    assert.ok(ss1.injectSteps[0].systemMessage.systemMessage.includes("已连接桌面 Obsidian Vault"));

    // 2. Normal (<120k) -> returns {}
    const tPath = makeMockTranscript(tmpTr, [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n实现需求X\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 20000, cache_read_tokens: 10000, content: "起步中" }
    ]);
    const preNormal = runHook({
      hookEventName: "PreInvocation",
      invocationNum: 0,
      conversationId: convId,
      workspacePaths: [workspace],
      artifactDirectoryPath: tmpArt,
      transcriptPath: tPath
    });
    assert.deepEqual(preNormal, {});

    // 3. Cross 120k -> compressed, writes Obsidian board and injects notice
    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        input_tokens: 25000,
        cache_read_tokens: 100000,
        content: "已修改核心文件"
      }) + "\n"
    );
    const preComp = runHook({
      hookEventName: "PreInvocation",
      invocationNum: 1,
      conversationId: convId,
      workspacePaths: [workspace],
      artifactDirectoryPath: tmpArt,
      transcriptPath: tPath
    });
    assert.ok(preComp.injectSteps?.[0]?.systemMessage?.systemMessage.includes("自动压缩已同步"));
    assert.ok(preComp.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown.includes("obsidian://open"));

    const paths = getBoardPaths(tmpVault, DEFAULT_CONFIG, workspace, convId);
    assert.ok(fs.existsSync(paths.boardPath));

    // 4. Same turn invocationNum: 2 -> debounced to {}
    const preDebounced = runHook({
      hookEventName: "PreInvocation",
      invocationNum: 2,
      conversationId: convId,
      workspacePaths: [workspace],
      artifactDirectoryPath: tmpArt,
      transcriptPath: tPath
    });
    assert.deepEqual(preDebounced, {});

    // 5. Cross 180k -> OBSIDIAN-ONLY MODE ACTIVE
    saveSemanticCheckpoint({
      vaultPath: tmpVault,
      vaultName: path.basename(tmpVault),
      config: DEFAULT_CONFIG,
      workspacePath: workspace,
      conversationId: convId,
      done: ["完成模块 A"],
      unfinished: ["待完成模块 B"],
      next_actions: ["实现模块 B 并验证"]
    });
    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        input_tokens: 15000,
        cache_read_tokens: 175000,
        content: "达到高阈值"
      }) + "\n"
    );
    const preOnly = runHook({
      hookEventName: "PreInvocation",
      invocationNum: 3,
      conversationId: convId,
      workspacePaths: [workspace],
      artifactDirectoryPath: tmpArt,
      transcriptPath: tPath
    });
    const onlyMsg = preOnly.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.ok(onlyMsg.includes("OBSIDIAN-ONLY MODE ACTIVE"));
    assert.ok(onlyMsg.includes("完成模块 A"));
    assert.ok(onlyMsg.includes("待完成模块 B"));

    // 6. Stop hook returns {} and syncs new steps
    fs.appendFileSync(
      tPath,
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        input_tokens: 16000,
        cache_read_tokens: 176000,
        content: "回合收尾"
      }) + "\n"
    );
    const stopOut = runHook({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      conversationId: convId,
      workspacePaths: [workspace],
      artifactDirectoryPath: tmpArt,
      transcriptPath: tPath
    });
    assert.deepEqual(stopOut, {});
    const afterStop = readBoardState(tmpVault, DEFAULT_CONFIG, workspace, convId);
    assert.equal(Number(afterStop.frontmatter.last_step), 5);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
    fs.rmSync(tmpArt, { recursive: true, force: true });
    fs.rmSync(tmpTr, { recursive: true, force: true });
  }
});

async function runMcpSession(pluginRoot, env, requests, useContentLength = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      path.join(pluginRoot, "bin", "run-node.sh"),
      [path.join(pluginRoot, "scripts", "mcp-server.mjs")],
      {
        cwd: pluginRoot,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    let outBuf = Buffer.alloc(0);
    let stderr = "";
    child.stdout.on("data", (d) => {
      outBuf = Buffer.concat([outBuf, d]);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`MCP exited ${code}: ${stderr}`));
      }
      const messages = [];
      const raw = outBuf.toString("utf8");
      if (useContentLength) {
        let rest = outBuf;
        while (rest.length > 0) {
          const idx = rest.indexOf("\r\n\r\n");
          if (idx === -1) break;
          const header = rest.slice(0, idx).toString("utf8");
          const m = header.match(/Content-Length:\s*(\d+)/i);
          if (!m) break;
          const len = Number(m[1]);
          const body = rest.slice(idx + 4, idx + 4 + len).toString("utf8");
          messages.push(JSON.parse(body));
          rest = rest.slice(idx + 4 + len);
        }
      } else {
        for (const line of raw.split("\n")) {
          if (line.trim()) messages.push(JSON.parse(line));
        }
      }
      resolve(messages);
    });

    for (const req of requests) {
      const json = JSON.stringify(req);
      if (useContentLength) {
        const len = Buffer.byteLength(json, "utf8");
        child.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`);
      } else {
        child.stdin.write(`${json}\n`);
      }
    }
    child.stdin.end();
  });
}

test("mcp-server E2E works over both NDJSON and Content-Length framing", async () => {
  const tmpPlugin = makeTempDir("ocs-mcp-plugin-");
  const tmpVault = makeTempDir("ocs-mcp-vault-");
  const tmpTr = makeTempDir("ocs-mcp-tr-");
  const workspace = "/tmp/mcp-demo-ws";

  try {
    // Copy plugin to isolated temp dir so obsidian_configure won't mutate real config
    fs.cpSync(PLUGIN_ROOT, tmpPlugin, {
      recursive: true,
      filter: (src) => !src.endsWith(`${path.sep}test`)
    });
    const tPath = makeMockTranscript(tmpTr, [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n测试 MCP\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 50000, cache_read_tokens: 80000, content: "MCP 进行中" }
    ]);

    const ndjsonRes = await runMcpSession(
      tmpPlugin,
      { OBSIDIAN_VAULT_PATH: tmpVault, PLUGIN_ROOT: tmpPlugin },
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "obsidian_save_checkpoint",
            arguments: {
              workspacePath: workspace,
              conversationId: "mcp-conv-1",
              done: ["MCP 写入成功"],
              unfinished: ["待补充文档"],
              next_actions: ["验证读取"]
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "obsidian_read_state",
            arguments: { workspacePath: workspace }
          }
        },
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "obsidian_compress_now",
            arguments: { workspacePath: workspace, conversationId: "mcp-conv-1", transcriptPath: tPath }
          }
        },
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "obsidian_configure",
            arguments: { compressThresholdTokens: 90000, obsidianOnlyThresholdTokens: 150000 }
          }
        },
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "obsidian_configure",
            arguments: { compressThresholdTokens: 200000, obsidianOnlyThresholdTokens: 150000 }
          }
        }
      ],
      false
    );

    assert.equal(ndjsonRes.find((m) => m.id === 1).result.protocolVersion, "2025-03-26");
    assert.equal(ndjsonRes.find((m) => m.id === 2).result.tools.length, 6);

    const readPayload = JSON.parse(ndjsonRes.find((m) => m.id === 4).result.content[0].text);
    assert.deepEqual(readPayload.sections.done, ["MCP 写入成功"]);

    const compressPayload = JSON.parse(ndjsonRes.find((m) => m.id === 5).result.content[0].text);
    assert.equal(compressPayload.contextTokens, 130000);
    assert.equal(compressPayload.mode, "compressed");

    const cfgOk = JSON.parse(ndjsonRes.find((m) => m.id === 6).result.content[0].text);
    assert.equal(cfgOk.config.compressThresholdTokens, 90000);
    assert.equal(loadConfig(tmpPlugin).obsidianOnlyThresholdTokens, 150000);

    const cfgErr = ndjsonRes.find((m) => m.id === 7).result;
    assert.equal(cfgErr.isError, true);

    // Content-Length framing test
    const clRes = await runMcpSession(
      tmpPlugin,
      { OBSIDIAN_VAULT_PATH: tmpVault, PLUGIN_ROOT: tmpPlugin },
      [
        { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "obsidian_status", arguments: { workspacePath: workspace } }
        }
      ],
      true
    );
    assert.equal(clRes.length, 2);
    const statusPayload = JSON.parse(clRes[1].result.content[0].text);
    assert.equal(statusPayload.connected, true);
    assert.equal(statusPayload.board.exists, true);
  } finally {
    fs.rmSync(tmpPlugin, { recursive: true, force: true });
    fs.rmSync(tmpVault, { recursive: true, force: true });
    fs.rmSync(tmpTr, { recursive: true, force: true });
  }
});
