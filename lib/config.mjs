import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CONFIG = {
  vaultPath: "",
  vaultName: "",
  baseFolder: "20-项目/Antigravity上下文",
  compressThresholdTokens: 120000,
  obsidianOnlyThresholdTokens: 180000,
  autoSyncDeltaTokens: 40000,
  stopSyncMinTokens: 60000,
  fallbackCompressBytes: 450000,
  fallbackObsidianOnlyBytes: 750000,
  injectOnSessionStart: true,
  notifyUserInline: true
};

export function getPluginRoot() {
  if (process.env.PLUGIN_ROOT && fs.existsSync(process.env.PLUGIN_ROOT)) {
    return path.resolve(process.env.PLUGIN_ROOT);
  }
  const __filename = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(__filename), "..");
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function loadConfig(pluginRoot = getPluginRoot()) {
  const cfgPath = path.join(pluginRoot, "config.json");
  let userCfg = {};
  try {
    if (fs.existsSync(cfgPath)) {
      userCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    }
  } catch {
    userCfg = {};
  }
  return {
    ...DEFAULT_CONFIG,
    ...(userCfg && typeof userCfg === "object" ? userCfg : {})
  };
}

export function saveConfig(patch, pluginRoot = getPluginRoot()) {
  const current = loadConfig(pluginRoot);
  const next = { ...current };

  const numericKeys = [
    "compressThresholdTokens",
    "obsidianOnlyThresholdTokens",
    "autoSyncDeltaTokens",
    "stopSyncMinTokens",
    "fallbackCompressBytes",
    "fallbackObsidianOnlyBytes"
  ];
  for (const key of numericKeys) {
    if (patch[key] !== undefined) {
      const n = Number(patch[key]);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid numeric config value for ${key}: ${patch[key]}`);
      }
      next[key] = Math.round(n);
    }
  }

  const boolKeys = ["injectOnSessionStart", "notifyUserInline"];
  for (const key of boolKeys) {
    if (patch[key] !== undefined) {
      next[key] = Boolean(patch[key]);
    }
  }

  if (patch.vaultPath !== undefined) {
    const vp = String(patch.vaultPath).trim();
    if (vp) {
      const resolved = vp.startsWith("~")
        ? path.join(os.homedir(), vp.slice(1))
        : path.resolve(vp);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new Error(`vaultPath does not exist or is not a directory: ${resolved}`);
      }
      next.vaultPath = resolved;
      if (patch.vaultName === undefined) {
        next.vaultName = path.basename(resolved);
      }
    } else {
      next.vaultPath = "";
    }
  }

  if (patch.vaultName !== undefined) {
    next.vaultName = String(patch.vaultName).trim();
  }

  if (patch.baseFolder !== undefined) {
    const bf = String(patch.baseFolder).trim().replace(/^\/+|\/+$/g, "");
    if (!bf || bf.includes("..")) {
      throw new Error(`Invalid baseFolder: ${patch.baseFolder}`);
    }
    next.baseFolder = bf;
  }

  if (next.compressThresholdTokens >= next.obsidianOnlyThresholdTokens) {
    throw new Error(
      `compressThresholdTokens (${next.compressThresholdTokens}) must be strictly less than obsidianOnlyThresholdTokens (${next.obsidianOnlyThresholdTokens})`
    );
  }

  const cfgPath = path.join(pluginRoot, "config.json");
  writeFileAtomic(cfgPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function getObsidianConfigCandidates() {
  const home = os.homedir();
  const candidates = [
    path.join(home, "Library", "Application Support", "obsidian", "obsidian.json"),
    path.join(home, ".config", "obsidian", "obsidian.json")
  ];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "obsidian", "obsidian.json"));
  }
  return candidates;
}

export function detectObsidianVault(config = loadConfig()) {
  const envVault = (process.env.OBSIDIAN_VAULT_PATH || "").trim();
  if (envVault) {
    const resolved = envVault.startsWith("~")
      ? path.join(os.homedir(), envVault.slice(1))
      : path.resolve(envVault);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return {
        vaultPath: resolved,
        vaultName: (config.vaultName || "").trim() || path.basename(resolved),
        source: "env:OBSIDIAN_VAULT_PATH"
      };
    }
  }

  const cfgVault = (config.vaultPath || "").trim();
  if (cfgVault) {
    const resolved = cfgVault.startsWith("~")
      ? path.join(os.homedir(), cfgVault.slice(1))
      : path.resolve(cfgVault);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return {
        vaultPath: resolved,
        vaultName: (config.vaultName || "").trim() || path.basename(resolved),
        source: "config.vaultPath"
      };
    }
  }

  for (const jsonPath of getObsidianConfigCandidates()) {
    if (!fs.existsSync(jsonPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      const vaultsObj = parsed && parsed.vaults && typeof parsed.vaults === "object"
        ? parsed.vaults
        : {};
      const entries = Object.values(vaultsObj).filter(
        (v) => v && typeof v.path === "string" && fs.existsSync(v.path) && fs.statSync(v.path).isDirectory()
      );
      if (entries.length === 0) continue;

      entries.sort((a, b) => {
        const openDiff = (b.open ? 1 : 0) - (a.open ? 1 : 0);
        if (openDiff !== 0) return openDiff;
        return Number(b.ts || 0) - Number(a.ts || 0);
      });

      const chosen = entries[0];
      const resolved = path.resolve(chosen.path);
      return {
        vaultPath: resolved,
        vaultName: (config.vaultName || "").trim() || path.basename(resolved),
        source: `obsidian.json:${jsonPath}`
      };
    } catch {
      // Ignore malformed obsidian.json and try next candidate
    }
  }

  return {
    vaultPath: "",
    vaultName: "",
    source: "not_found"
  };
}

export function resolveProjectSlug(workspacePath) {
  if (!workspacePath || typeof workspacePath !== "string") {
    return "default-workspace";
  }
  const trimmed = workspacePath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "default-workspace";
  const base = path.basename(trimmed);
  if (!base || base === "." || base === "..") return "default-workspace";
  const cleaned = base
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default-workspace";
}

export function buildObsidianUri(vaultName, relPath) {
  if (!vaultName || !relPath) return "";
  const normalized = relPath.replace(/\\/g, "/").replace(/\.md$/i, "");
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(normalized)}`;
}
