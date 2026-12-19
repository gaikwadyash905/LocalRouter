import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LocalRouteDB } from "./db.js";
import type { PolicyEngine } from "./policy.js";
import type { LocalProvider } from "./providers/base.js";
import { deterministicRedact } from "./redactor.js";
import { selectBestModel } from "./router.js";
import type { LocalRouteConfig, TaskRequest, TaskResult, TaskType } from "./types.js";
import { generateValidatedJson } from "./validator.js";

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Default JSON Schemas per task so agents get guaranteed structured output
 * even if they don't supply a custom JSON Schema.
 */
export function getDefaultSchema(task: TaskType, labels?: string[]): Record<string, unknown> {
  switch (task) {
    case "classify":
      return {
        type: "object",
        properties: {
          label: labels && labels.length > 0 ? { type: "string", enum: labels } : { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
        },
        required: ["label", "confidence", "reason"],
        additionalProperties: false,
      };
    case "summarize":
      return {
        type: "object",
        properties: {
          summary: { type: "string" },
          key_points: { type: "array", items: { type: "string" }, maxItems: 7 },
        },
        required: ["summary", "key_points"],
        additionalProperties: false,
      };
    case "extract":
      return {
        type: "object",
        properties: {
          entities: { type: "array", items: { type: "string" } },
          dates: { type: "array", items: { type: "string" } },
          action_items: { type: "array", items: { type: "string" } },
          facts: { type: "object", additionalProperties: true },
        },
        required: ["entities", "dates", "action_items"],
        additionalProperties: true,
      };
    case "redact":
      return {
        type: "object",
        properties: {
          redacted_text: { type: "string" },
          redacted_categories: { type: "array", items: { type: "string" } },
          replacement_count: { type: "integer", minimum: 0 },
        },
        required: ["redacted_text", "redacted_categories", "replacement_count"],
        additionalProperties: false,
      };
    case "custom_json":
      return {
        type: "object",
        additionalProperties: true,
      };
  }
}

function chunkText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end);
      if (nl > start + Math.floor(maxChars * 0.6)) {
        end = nl + 1;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function buildSystemPrompt(task: TaskType, schema: Record<string, unknown>, instruction?: string): string {
  const base =
    "You are LocalRoute, a strict local data-processing engine. " +
    "Return ONLY a single valid JSON object conforming to the provided JSON Schema. " +
    "Never include raw PII when asked to redact, and keep outputs concise.";

  const taskGuide: Record<TaskType, string> = {
    classify: "Classify the document into the single best label with confidence (0..1) and a 1-sentence reason.",
    summarize: "Write a compact, factual summary and up to 7 concise key points.",
    extract: "Extract structured entities, dates, action items, and key facts from the document.",
    redact:
      "Remove all remaining personal names, organization names, street addresses, account numbers, and identifying details by replacing them with [REDACTED_NAME], [REDACTED_ORG], [REDACTED_ADDRESS], or [REDACTED_ID]. Preserve all existing [REDACTED_*] tokens verbatim.",
    custom_json: "Follow the user's instruction and populate the JSON Schema accurately.",
  };

  return [
    base,
    `Task: ${taskGuide[task]}`,
    instruction ? `Additional instruction: ${instruction}` : "",
    `Required JSON Schema:\n${JSON.stringify(schema)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export class TaskRunner {
  constructor(
    private config: LocalRouteConfig,
    private db: LocalRouteDB,
    private policy: PolicyEngine,
    private provider: LocalProvider
  ) {}

  async runTask(req: TaskRequest): Promise<TaskResult> {
    const startedAt = Date.now();

    // 1. Enforce privacy policy (resolves symlinks & auto-secret rules)
    const verdict = this.policy.checkAccess(req.inputPath, "local");
    if (!verdict.allowed) {
      throw new Error(verdict.reason);
    }

    const filePath = verdict.canonicalPath;
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${req.inputPath}`);
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`Path is not a file: ${req.inputPath}`);
    }
    if (stat.size > this.config.maxFileSizeBytes) {
      throw new Error(
        `File exceeds maxFileSizeBytes (${stat.size} > ${this.config.maxFileSizeBytes}). Split the file or raise LOCALROUTE_MAX_FILE_BYTES.`
      );
    }

    // 2. Read file locally (raw content NEVER leaves this process)
    const rawContent = fs.readFileSync(filePath, "utf8");
    const inputTokensEst = estimateTokens(rawContent);
    const fileHash = sha256(rawContent);

    // 3. Resolve schema & select best local model automatically
    const schema = req.schema ?? getDefaultSchema(req.task, req.labels);
    const models = await this.provider.listModels();
    const chosenModel = selectBestModel(models, req.task, inputTokensEst, verdict.level, req.model);

    // 4. Transparent cache lookup (keyed on file hash + task + model + schema + instruction + labels)
    const cacheKey = sha256(
      JSON.stringify({
        fileHash,
        task: req.task,
        model: chosenModel.id,
        schema,
        instruction: req.instruction ?? "",
        labels: req.labels ?? [],
      })
    );

    if (!req.bypassCache) {
      const cached = this.db.getCache(cacheKey);
      if (cached) {
        const latencyMs = Date.now() - startedAt;
        const tokensKeptLocal = Math.max(0, cached.inputTokensEst - cached.outputTokensEst);
        this.db.recordUsage({
          task: req.task,
          model: chosenModel.id,
          privacyLevel: verdict.level,
          cached: true,
          inputTokensEst: cached.inputTokensEst,
          outputTokensEst: cached.outputTokensEst,
          tokensKeptLocal,
          latencyMs,
        });
        return {
          task: req.task,
          inputPath: path.basename(filePath),
          privacyLevel: verdict.level,
          modelUsed: chosenModel.id,
          provider: this.provider.type,
          cached: true,
          output: cached.output,
          stats: {
            inputTokensEst: cached.inputTokensEst,
            outputTokensEst: cached.outputTokensEst,
            tokensKeptLocal,
            latencyMs,
            retries: 0,
            chunksProcessed: 0,
          },
        };
      }
    }

    // 5. Hybrid deterministic PII pre-scrubbing for redact mode
    let workingContent = rawContent;
    let deterministicCounts: Record<string, number> = {};
    let deterministicTotal = 0;

    if (req.task === "redact") {
      const scrubbed = deterministicRedact(rawContent);
      workingContent = scrubbed.cleanedText;
      deterministicCounts = scrubbed.counts;
      deterministicTotal = scrubbed.totalReplacements;
    }

    // 6. Smart chunking when content exceeds model context window
    const maxInputTokensPerChunk = Math.max(1500, Math.floor(chosenModel.contextWindow * 0.65));
    const chunks = chunkText(workingContent, maxInputTokensPerChunk * 4);
    const systemPrompt = buildSystemPrompt(req.task, schema, req.instruction);
    const maxOutputTokens = req.maxOutputTokens ?? this.config.defaultMaxOutputTokens;

    let finalOutput: unknown;
    let totalRetries = 0;

    if (chunks.length === 1) {
      const userPrompt =
        req.labels && req.labels.length > 0
          ? `Allowed labels: ${req.labels.join(", ")}\n\nDocument:\n${chunks[0]}`
          : `Document:\n${chunks[0]}`;

      const validated = await generateValidatedJson(
        this.provider,
        {
          model: chosenModel.id,
          systemPrompt,
          userPrompt,
          maxTokens: maxOutputTokens,
        },
        schema,
        this.config.maxRetries
      );
      finalOutput = validated.data;
      totalRetries += validated.retries;
    } else {
      // Map-reduce across chunks locally
      const partials: unknown[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const res = await generateValidatedJson(
          this.provider,
          {
            model: chosenModel.id,
            systemPrompt,
            userPrompt: `Chunk ${i + 1} of ${chunks.length}:\n${chunks[i]}`,
            maxTokens: maxOutputTokens,
          },
          schema,
          this.config.maxRetries
        );
        partials.push(res.data);
        totalRetries += res.retries;
      }

      if (req.task === "redact") {
        // Concatenate redacted chunks deterministically without risking LLM re-insertion
        const texts = partials.map((p) => String((p as Record<string, unknown>).redacted_text ?? ""));
        const cats = new Set<string>(Object.keys(deterministicCounts));
        let count = deterministicTotal;
        for (const p of partials) {
          const obj = p as Record<string, unknown>;
          if (Array.isArray(obj.redacted_categories)) {
            obj.redacted_categories.forEach((c) => cats.add(String(c)));
          }
          if (typeof obj.replacement_count === "number") {
            count += obj.replacement_count;
          }
        }
        finalOutput = {
          redacted_text: texts.join("\n"),
          redacted_categories: Array.from(cats),
          replacement_count: count,
        };
      } else {
        // Reduce step
        const reduced = await generateValidatedJson(
          this.provider,
          {
            model: chosenModel.id,
            systemPrompt,
            userPrompt:
              `Merge these ${partials.length} partial chunk results into a single final JSON object matching the schema:\n` +
              JSON.stringify(partials),
            maxTokens: maxOutputTokens,
          },
          schema,
          this.config.maxRetries
        );
        finalOutput = reduced.data;
        totalRetries += reduced.retries;
      }
    }

    // Merge deterministic redaction counts into redact output
    if (req.task === "redact" && finalOutput && typeof finalOutput === "object") {
      const obj = finalOutput as Record<string, unknown>;
      const cats = new Set<string>(
        Array.isArray(obj.redacted_categories) ? obj.redacted_categories.map(String) : []
      );
      Object.keys(deterministicCounts).forEach((k) => cats.add(k));
      obj.redacted_categories = Array.from(cats);
      obj.replacement_count =
        (typeof obj.replacement_count === "number" ? obj.replacement_count : 0) + deterministicTotal;
    }

    const outputJsonStr = JSON.stringify(finalOutput);
    const outputTokensEst = estimateTokens(outputJsonStr);
    const tokensKeptLocal = Math.max(0, inputTokensEst - outputTokensEst);
    const latencyMs = Date.now() - startedAt;

    // 7. Save to cache & audit ledger
    this.db.setCache(cacheKey, fileHash, req.task, chosenModel.id, finalOutput, inputTokensEst, outputTokensEst);
    this.db.recordUsage({
      task: req.task,
      model: chosenModel.id,
      privacyLevel: verdict.level,
      cached: false,
      inputTokensEst,
      outputTokensEst,
      tokensKeptLocal,
      latencyMs,
    });

    return {
      task: req.task,
      inputPath: path.basename(filePath),
      privacyLevel: verdict.level,
      modelUsed: chosenModel.id,
      provider: this.provider.type,
      cached: false,
      output: finalOutput,
      stats: {
        inputTokensEst,
        outputTokensEst,
        tokensKeptLocal,
        latencyMs,
        retries: totalRetries,
        chunksProcessed: chunks.length,
      },
    };
  }
}
