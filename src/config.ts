import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalRouteConfig, ProviderType } from "./types.js";

const DEFAULT_DATA_DIR = path.join(os.homedir(), ".localroute");

export function loadConfig(): LocalRouteConfig {
  const dataDir = process.env.LOCALROUTE_DATA_DIR || DEFAULT_DATA_DIR;
  fs.mkdirSync(dataDir, { recursive: true });

  const configFile = path.join(dataDir, "config.json");
  let fileCfg: Partial<LocalRouteConfig> = {};
  if (fs.existsSync(configFile)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configFile, "utf8")) as Partial<LocalRouteConfig>;
    } catch {
      // Ignore malformed config file and fall back to defaults/env
    }
  }

  const providerEnv = (process.env.LOCALROUTE_PROVIDER || fileCfg.provider || "ollama") as ProviderType;

  return {
    dataDir,
    dbPath: process.env.LOCALROUTE_DB_PATH || fileCfg.dbPath || path.join(dataDir, "localroute.db"),
    provider: providerEnv === "openai-compat" ? "openai-compat" : "ollama",
    ollamaBaseUrl: (
      process.env.OLLAMA_HOST ||
      process.env.LOCALROUTE_OLLAMA_URL ||
      fileCfg.ollamaBaseUrl ||
      "http://127.0.0.1:11434"
    ).replace(/\/+$/, ""),
    openaiBaseUrl: (
      process.env.LOCALROUTE_OPENAI_URL ||
      fileCfg.openaiBaseUrl ||
      "http://127.0.0.1:1234/v1"
    ).replace(/\/+$/, ""),
    openaiApiKey: process.env.LOCALROUTE_OPENAI_KEY || fileCfg.openaiApiKey || "local-no-key",
    defaultMaxOutputTokens: Number(
      process.env.LOCALROUTE_MAX_OUTPUT_TOKENS || fileCfg.defaultMaxOutputTokens || 1024
    ),
    maxRetries: Number(process.env.LOCALROUTE_MAX_RETRIES || fileCfg.maxRetries || 2),
    batchConcurrency: Number(process.env.LOCALROUTE_BATCH_CONCURRENCY || fileCfg.batchConcurrency || 2),
    maxFileSizeBytes: Number(
      process.env.LOCALROUTE_MAX_FILE_BYTES || fileCfg.maxFileSizeBytes || 2 * 1024 * 1024
    ),
  };
}
