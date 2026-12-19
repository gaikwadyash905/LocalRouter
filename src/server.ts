#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BatchManager } from "./batch.js";
import { loadConfig } from "./config.js";
import { LocalRouteDB } from "./db.js";
import { PolicyEngine } from "./policy.js";
import { OllamaProvider } from "./providers/ollama.js";
import { OpenAICompatProvider } from "./providers/openai-compat.js";
import { TaskRunner } from "./runner.js";

function parseSince(since?: string): string {
  if (!since || since === "all") return "1970-01-01T00:00:00.000Z";
  const match = since.match(/^(\d+)([dhm])$/i);
  if (match) {
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const ms =
      unit === "d"
        ? amount * 86_400_000
        : unit === "h"
          ? amount * 3_600_000
          : amount * 60_000;
    return new Date(Date.now() - ms).toISOString();
  }
  const parsed = Date.parse(since);
  return Number.isNaN(parsed) ? new Date(Date.now() - 7 * 86_400_000).toISOString() : new Date(parsed).toISOString();
}

export async function startMcpServer(): Promise<void> {
  const config = loadConfig();
  const db = new LocalRouteDB(config.dbPath);
  const policy = new PolicyEngine(db);
  const provider =
    config.provider === "openai-compat"
      ? new OpenAICompatProvider(config.openaiBaseUrl, config.openaiApiKey)
      : new OllamaProvider(config.ollamaBaseUrl);

  const runner = new TaskRunner(config, db, policy, provider);
  const batches = new BatchManager(config, db, policy, runner);

  const server = new McpServer({
    name: "localroute",
    version: "1.0.0",
  });

  // 1. list_models (combines model discovery + live health status)
  server.tool(
    "list_models",
    "List available local LLM models with live reachability, size, speed tier, context window, and strengths.",
    {},
    async () => {
      const models = await provider.listModels();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                provider: provider.type,
                endpoint: provider.type === "ollama" ? config.ollamaBaseUrl : config.openaiBaseUrl,
                reachable: models.length > 0,
                count: models.length,
                models,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 2. list_policies (read-only! Tagging is strictly CLI-only so agents cannot downgrade privacy)
  server.tool(
    "list_policies",
    "View configured local privacy rules (private/internal/public paths) and built-in secret patterns. Read-only: privacy tags can only be changed by the user via the `localroute tag` CLI.",
    {},
    async () => {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(policy.listRules(), null, 2),
          },
        ],
      };
    }
  );

  // 3. run_task (automatic routing + automatic SHA-256 caching + schema-locked validation + hybrid redaction)
  server.tool(
    "run_task",
    "Run a privacy-preserving local LLM task (classify, summarize, extract, redact, custom_json) on a local file. Raw file contents never leave the machine; only compact, schema-validated JSON is returned.",
    {
      task: z.enum(["classify", "summarize", "extract", "redact", "custom_json"]),
      input_path: z.string().describe("Absolute or relative path to the local file to process."),
      model: z
        .string()
        .optional()
        .default("auto")
        .describe("Local model ID or 'auto' to pick the fastest suitable local model."),
      labels: z
        .array(z.string())
        .optional()
        .describe("Optional allowed labels when task is 'classify'."),
      schema: z
        .record(z.unknown())
        .optional()
        .describe("Optional JSON Schema to strictly enforce on the local model output."),
      instruction: z
        .string()
        .optional()
        .describe("Optional extra instruction for extraction, summarization, or custom_json."),
      max_output_tokens: z.number().int().positive().max(4096).optional(),
      bypass_cache: z.boolean().optional().default(false),
    },
    async (args) => {
      const result = await runner.runTask({
        task: args.task,
        inputPath: args.input_path,
        model: args.model,
        labels: args.labels,
        schema: args.schema,
        instruction: args.instruction,
        maxOutputTokens: args.max_output_tokens,
        bypassCache: args.bypass_cache,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // 4. batch_run (background folder processing)
  server.tool(
    "batch_run",
    "Start an asynchronous local batch job across a folder matching a glob pattern (e.g. '**/*.md'). Returns a batch_id immediately so you can keep working.",
    {
      task: z.enum(["classify", "summarize", "extract", "redact", "custom_json"]),
      folder: z.string().describe("Directory containing files to process locally."),
      glob: z.string().optional().default("**/*").describe("Glob pattern relative to folder."),
      model: z.string().optional().default("auto"),
      labels: z.array(z.string()).optional(),
      schema: z.record(z.unknown()).optional(),
      instruction: z.string().optional(),
      bypass_cache: z.boolean().optional().default(false),
    },
    async (args) => {
      const job = await batches.startBatch({
        task: args.task,
        folder: args.folder,
        glob: args.glob,
        model: args.model,
        labels: args.labels,
        schema: args.schema,
        instruction: args.instruction,
        bypassCache: args.bypass_cache,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(job, null, 2) }],
      };
    }
  );

  // 5. get_batch (status, paginated results, or cancel)
  server.tool(
    "get_batch",
    "Check progress, fetch compact results, or cancel a background batch job.",
    {
      batch_id: z.string(),
      action: z.enum(["status", "results", "cancel"]).optional().default("status"),
      limit: z.number().int().positive().max(500).optional().default(100),
      offset: z.number().int().min(0).optional().default(0),
    },
    async (args) => {
      if (args.action === "cancel") {
        const cancelled = batches.cancelBatch(args.batch_id);
        if (!cancelled) {
          throw new Error(`Batch not found: ${args.batch_id}`);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(cancelled, null, 2) }],
        };
      }

      const data = batches.getBatchStatus(
        args.batch_id,
        args.action === "results",
        args.limit,
        args.offset
      );
      if (!data) {
        throw new Error(`Batch not found: ${args.batch_id}`);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    }
  );

  // 6. usage_report (local privacy & token savings ledger)
  server.tool(
    "usage_report",
    "Get local privacy and efficiency stats: tasks run, cache hit rate, tokens kept off-cloud, and estimated time saved.",
    {
      since: z
        .string()
        .optional()
        .default("7d")
        .describe("Window like '24h', '7d', '30d', 'all', or an ISO date string."),
    },
    async (args) => {
      const report = db.getUsageReport(parseSince(args.since));
      return {
        content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
      };
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Start directly when executed as entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  startMcpServer().catch((err) => {
    console.error("[localroute-mcp] Fatal error:", err);
    process.exit(1);
  });
}
