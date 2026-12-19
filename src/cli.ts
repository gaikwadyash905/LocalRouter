#!/usr/bin/env node
import path from "node:path";
import { loadConfig } from "./config.js";
import { LocalRouteDB } from "./db.js";
import { canonicalizePath, PolicyEngine } from "./policy.js";
import { OllamaProvider } from "./providers/ollama.js";
import { OpenAICompatProvider } from "./providers/openai-compat.js";
import { startMcpServer } from "./server.js";
import type { PrivacyLevel } from "./types.js";

function printHelp(): void {
  console.log(`
LocalRoute — Privacy-first local model router (MCP + CLI)

Usage:
  localroute tag <path> <private|internal|public> [note]   Tag a file or folder (human-only)
  localroute untag <path>                                  Remove a privacy tag
  localroute policy [path]                                 List rules or inspect effective level
  localroute models                                        List detected local models
  localroute report [7d|30d|all]                           Show privacy & token savings report
  localroute cache-clear                                   Clear local task cache
  localroute init                                          Print ready-to-paste MCP configs for any agent
  localroute serve                                         Start MCP server over stdio
`);
}

function printAgentConfigs(): void {
  const serverPath = path.resolve(process.cwd(), "dist/server.js");
  const genericConfig = {
    mcpServers: {
      localroute: {
        command: "node",
        args: [serverPath],
        env: {
          LOCALROUTE_PROVIDER: "ollama",
          OLLAMA_HOST: "http://127.0.0.1:11434",
        },
      },
    },
  };

  console.log("=== Universal MCP Config (Claude Desktop, Cursor, Windsurf, Gemini CLI, Cline) ===");
  console.log(JSON.stringify(genericConfig, null, 2));
  console.log("\nTip: For LM Studio / llama.cpp, set:");
  console.log('  LOCALROUTE_PROVIDER="openai-compat"');
  console.log('  LOCALROUTE_OPENAI_URL="http://127.0.0.1:1234/v1"');
}

async function main(): Promise<void> {
  const [, , cmd, ...args] = process.argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "serve") {
    await startMcpServer();
    return;
  }

  if (cmd === "init") {
    printAgentConfigs();
    return;
  }

  const config = loadConfig();
  const db = new LocalRouteDB(config.dbPath);
  const policy = new PolicyEngine(db);

  try {
    switch (cmd) {
      case "tag": {
        const [targetPath, level, ...noteParts] = args;
        if (!targetPath || !level || !["private", "internal", "public"].includes(level)) {
          console.error("Usage: localroute tag <path> <private|internal|public> [note]");
          process.exit(1);
        }
        const canonical = canonicalizePath(targetPath);
        db.setPolicy(canonical, level as PrivacyLevel, noteParts.join(" ") || undefined);
        console.log(`Tagged [${level.toUpperCase()}]: ${canonical}`);
        break;
      }

      case "untag": {
        const [targetPath] = args;
        if (!targetPath) {
          console.error("Usage: localroute untag <path>");
          process.exit(1);
        }
        const canonical = canonicalizePath(targetPath);
        const removed = db.removePolicy(canonical);
        console.log(removed ? `Removed tag: ${canonical}` : `No tag found for: ${canonical}`);
        break;
      }

      case "policy": {
        const [targetPath] = args;
        if (targetPath) {
          console.log(JSON.stringify(policy.resolveLevel(targetPath), null, 2));
        } else {
          console.log(JSON.stringify(policy.listRules(), null, 2));
        }
        break;
      }

      case "models": {
        const provider =
          config.provider === "openai-compat"
            ? new OpenAICompatProvider(config.openaiBaseUrl, config.openaiApiKey)
            : new OllamaProvider(config.ollamaBaseUrl);
        const models = await provider.listModels();
        console.log(JSON.stringify({ provider: provider.type, count: models.length, models }, null, 2));
        break;
      }

      case "report": {
        const sinceArg = args[0] || "7d";
        const match = sinceArg.match(/^(\d+)([dhm])$/i);
        const sinceIso =
          sinceArg === "all"
            ? "1970-01-01T00:00:00.000Z"
            : match
              ? new Date(
                  Date.now() -
                    Number(match[1]) *
                      (match[2].toLowerCase() === "d"
                        ? 86_400_000
                        : match[2].toLowerCase() === "h"
                          ? 3_600_000
                          : 60_000)
                ).toISOString()
              : new Date(Date.now() - 7 * 86_400_000).toISOString();
        console.log(JSON.stringify(db.getUsageReport(sinceIso), null, 2));
        break;
      }

      case "cache-clear": {
        const deleted = db.clearCache();
        console.log(`Cleared ${deleted} cached task result(s).`);
        break;
      }

      default:
        console.error(`Unknown command: ${cmd}`);
        printHelp();
        process.exit(1);
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
