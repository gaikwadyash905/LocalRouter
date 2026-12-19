import crypto from "node:crypto";
import path from "node:path";
import fg from "fast-glob";
import type { LocalRouteDB } from "./db.js";
import { canonicalizePath, type PolicyEngine } from "./policy.js";
import type { TaskRunner } from "./runner.js";
import type { BatchItemResult, BatchJob, LocalRouteConfig, TaskType } from "./types.js";

export interface StartBatchOptions {
  task: TaskType;
  folder: string;
  glob?: string;
  model?: string;
  schema?: Record<string, unknown>;
  instruction?: string;
  labels?: string[];
  bypassCache?: boolean;
}

export class BatchManager {
  private activeControllers = new Map<string, AbortController>();

  constructor(
    private config: LocalRouteConfig,
    private db: LocalRouteDB,
    private policy: PolicyEngine,
    private runner: TaskRunner
  ) {}

  async startBatch(opts: StartBatchOptions): Promise<BatchJob> {
    const canonicalFolder = canonicalizePath(opts.folder);
    const globPattern = opts.glob || "**/*";
    const files = await fg(globPattern, {
      cwd: canonicalFolder,
      onlyFiles: true,
      absolute: true,
      dot: false,
      ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**"],
    });

    const id = `batch_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const job: BatchJob = {
      id,
      task: opts.task,
      folder: canonicalFolder,
      glob: globPattern,
      model: opts.model || "auto",
      status: files.length === 0 ? "completed" : "queued",
      totalFiles: files.length,
      processedFiles: 0,
      cachedFiles: 0,
      failedFiles: 0,
      createdAt: now,
      updatedAt: now,
    };

    this.db.createBatch(job);

    if (files.length > 0) {
      const controller = new AbortController();
      this.activeControllers.set(id, controller);
      void this.executeInBackground(id, files, opts, controller.signal);
    }

    return job;
  }

  cancelBatch(batchId: string): BatchJob | null {
    const job = this.db.getBatch(batchId);
    if (!job) return null;
    const controller = this.activeControllers.get(batchId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(batchId);
    }
    if (job.status === "queued" || job.status === "running") {
      this.db.updateBatch(batchId, { status: "cancelled" });
    }
    return this.db.getBatch(batchId);
  }

  getBatchStatus(batchId: string, includeResults = false, limit = 100, offset = 0): {
    job: BatchJob;
    results?: BatchItemResult[];
  } | null {
    const job = this.db.getBatch(batchId);
    if (!job) return null;
    if (!includeResults) {
      return { job };
    }
    return {
      job,
      results: this.db.getBatchItems(batchId, limit, offset),
    };
  }

  private async executeInBackground(
    batchId: string,
    files: string[],
    opts: StartBatchOptions,
    signal: AbortSignal
  ): Promise<void> {
    this.db.updateBatch(batchId, { status: "running" });

    let processed = 0;
    let cached = 0;
    let failed = 0;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < files.length && !signal.aborted) {
        const idx = cursor++;
        const filePath = files[idx];
        const relPath = path.relative(canonicalizePath(opts.folder), filePath);
        const { level } = this.policy.resolveLevel(filePath);

        try {
          const result = await this.runner.runTask({
            task: opts.task,
            inputPath: filePath,
            model: opts.model,
            schema: opts.schema,
            instruction: opts.instruction,
            labels: opts.labels,
            bypassCache: opts.bypassCache,
          });

          processed += 1;
          if (result.cached) cached += 1;

          this.db.saveBatchItem(batchId, {
            filePath: relPath,
            status: "ok",
            cached: result.cached,
            privacyLevel: level,
            output: result.output,
          });
        } catch (err) {
          processed += 1;
          failed += 1;
          this.db.saveBatchItem(batchId, {
            filePath: relPath,
            status: "error",
            cached: false,
            privacyLevel: level,
            error: err instanceof Error ? err.message : String(err),
          });
        }

        this.db.updateBatch(batchId, {
          processedFiles: processed,
          cachedFiles: cached,
          failedFiles: failed,
        });
      }
    };

    try {
      const concurrency = Math.max(1, Math.min(this.config.batchConcurrency, files.length));
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      this.db.updateBatch(batchId, {
        status: signal.aborted ? "cancelled" : "completed",
        processedFiles: processed,
        cachedFiles: cached,
        failedFiles: failed,
      });
    } catch (err) {
      this.db.updateBatch(batchId, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.activeControllers.delete(batchId);
    }
  }
}
