import Database from "better-sqlite3";
import type {
  BatchItemResult,
  BatchJob,
  PolicyRule,
  PrivacyLevel,
  TaskType,
  UsageReport,
} from "./types.js";

export class LocalRouteDB {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS policies (
        path TEXT PRIMARY KEY,
        level TEXT NOT NULL CHECK(level IN ('private', 'internal', 'public')),
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_cache (
        cache_key TEXT PRIMARY KEY,
        file_hash TEXT NOT NULL,
        task TEXT NOT NULL,
        model TEXT NOT NULL,
        output_json TEXT NOT NULL,
        input_tokens_est INTEGER NOT NULL,
        output_tokens_est INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        task TEXT NOT NULL,
        model TEXT NOT NULL,
        privacy_level TEXT NOT NULL,
        cached INTEGER NOT NULL,
        input_tokens_est INTEGER NOT NULL,
        output_tokens_est INTEGER NOT NULL,
        tokens_kept_local INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        folder TEXT NOT NULL,
        glob TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        total_files INTEGER NOT NULL,
        processed_files INTEGER NOT NULL,
        cached_files INTEGER NOT NULL,
        failed_files INTEGER NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS batch_items (
        batch_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        status TEXT NOT NULL,
        cached INTEGER NOT NULL DEFAULT 0,
        privacy_level TEXT NOT NULL,
        output_json TEXT,
        error TEXT,
        PRIMARY KEY (batch_id, file_path),
        FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_created_at ON ledger(created_at);
    `);
  }

  // --- Policies (CLI-only writes) ---
  setPolicy(canonicalPath: string, level: PrivacyLevel, note?: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO policies (path, level, note, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET level = excluded.level, note = excluded.note, created_at = excluded.created_at
    `);
    stmt.run(canonicalPath, level, note ?? null, new Date().toISOString());
  }

  removePolicy(canonicalPath: string): boolean {
    const res = this.db.prepare("DELETE FROM policies WHERE path = ?").run(canonicalPath);
    return res.changes > 0;
  }

  listPolicies(): PolicyRule[] {
    const rows = this.db
      .prepare("SELECT path, level, note, created_at FROM policies ORDER BY path ASC")
      .all() as Array<{ path: string; level: PrivacyLevel; note: string | null; created_at: string }>;
    return rows.map((r) => ({
      path: r.path,
      level: r.level,
      createdAt: r.created_at,
      ...(r.note ? { note: r.note } : {}),
    }));
  }

  // --- Cache ---
  getCache(cacheKey: string): { output: unknown; inputTokensEst: number; outputTokensEst: number } | null {
    const row = this.db
      .prepare("SELECT output_json, input_tokens_est, output_tokens_est FROM task_cache WHERE cache_key = ?")
      .get(cacheKey) as
      | { output_json: string; input_tokens_est: number; output_tokens_est: number }
      | undefined;
    if (!row) return null;
    return {
      output: JSON.parse(row.output_json),
      inputTokensEst: row.input_tokens_est,
      outputTokensEst: row.output_tokens_est,
    };
  }

  setCache(
    cacheKey: string,
    fileHash: string,
    task: TaskType,
    model: string,
    output: unknown,
    inputTokensEst: number,
    outputTokensEst: number
  ): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO task_cache
        (cache_key, file_hash, task, model, output_json, input_tokens_est, output_tokens_est, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        cacheKey,
        fileHash,
        task,
        model,
        JSON.stringify(output),
        inputTokensEst,
        outputTokensEst,
        new Date().toISOString()
      );
  }

  clearCache(): number {
    return this.db.prepare("DELETE FROM task_cache").run().changes;
  }

  // --- Ledger ---
  recordUsage(entry: {
    task: TaskType;
    model: string;
    privacyLevel: PrivacyLevel;
    cached: boolean;
    inputTokensEst: number;
    outputTokensEst: number;
    tokensKeptLocal: number;
    latencyMs: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO ledger
        (created_at, task, model, privacy_level, cached, input_tokens_est, output_tokens_est, tokens_kept_local, latency_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        new Date().toISOString(),
        entry.task,
        entry.model,
        entry.privacyLevel,
        entry.cached ? 1 : 0,
        entry.inputTokensEst,
        entry.outputTokensEst,
        entry.tokensKeptLocal,
        entry.latencyMs
      );
  }

  getUsageReport(sinceIso: string): UsageReport {
    const rows = this.db
      .prepare(`
        SELECT task, model, privacy_level, cached, input_tokens_est, output_tokens_est, tokens_kept_local, latency_ms
        FROM ledger
        WHERE created_at >= ?
      `)
      .all(sinceIso) as Array<{
      task: string;
      model: string;
      privacy_level: PrivacyLevel;
      cached: number;
      input_tokens_est: number;
      output_tokens_est: number;
      tokens_kept_local: number;
      latency_ms: number;
    }>;

    const byTask: Record<string, number> = {};
    const byModel: Record<string, number> = {};
    const byPrivacyLevel: Record<PrivacyLevel, number> = {
      private: 0,
      internal: 0,
      public: 0,
    };

    let cacheHits = 0;
    let tokensKeptLocal = 0;
    let tokensReturnedToAgent = 0;
    let savedMs = 0;

    for (const r of rows) {
      byTask[r.task] = (byTask[r.task] || 0) + 1;
      byModel[r.model] = (byModel[r.model] || 0) + 1;
      byPrivacyLevel[r.privacy_level] = (byPrivacyLevel[r.privacy_level] || 0) + 1;
      tokensKeptLocal += r.tokens_kept_local;
      tokensReturnedToAgent += r.output_tokens_est;
      if (r.cached === 1) {
        cacheHits += 1;
        savedMs += Math.max(1500, Math.round(r.input_tokens_est * 1.5));
      }
    }

    const totalTasks = rows.length;
    return {
      since: sinceIso,
      totalTasks,
      cacheHits,
      cacheHitRate: totalTasks > 0 ? Number((cacheHits / totalTasks).toFixed(3)) : 0,
      tokensKeptLocal,
      tokensReturnedToAgent,
      estimatedSecondsSaved: Math.round(savedMs / 1000),
      byTask,
      byModel,
      byPrivacyLevel,
    };
  }

  // --- Batches ---
  createBatch(job: BatchJob): void {
    this.db
      .prepare(`
        INSERT INTO batches
        (id, task, folder, glob, model, status, total_files, processed_files, cached_files, failed_files, error, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        job.id,
        job.task,
        job.folder,
        job.glob,
        job.model,
        job.status,
        job.totalFiles,
        job.processedFiles,
        job.cachedFiles,
        job.failedFiles,
        job.error ?? null,
        job.createdAt,
        job.updatedAt
      );
  }

  updateBatch(id: string, patch: Partial<BatchJob>): void {
    const current = this.getBatch(id);
    if (!current) return;
    const next: BatchJob = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(`
        UPDATE batches
        SET status = ?, total_files = ?, processed_files = ?, cached_files = ?, failed_files = ?, error = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        next.status,
        next.totalFiles,
        next.processedFiles,
        next.cachedFiles,
        next.failedFiles,
        next.error ?? null,
        next.updatedAt,
        id
      );
  }

  getBatch(id: string): BatchJob | null {
    const r = this.db.prepare("SELECT * FROM batches WHERE id = ?").get(id) as
      | {
          id: string;
          task: TaskType;
          folder: string;
          glob: string;
          model: string;
          status: BatchJob["status"];
          total_files: number;
          processed_files: number;
          cached_files: number;
          failed_files: number;
          error: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      task: r.task,
      folder: r.folder,
      glob: r.glob,
      model: r.model,
      status: r.status,
      totalFiles: r.total_files,
      processedFiles: r.processed_files,
      cachedFiles: r.cached_files,
      failedFiles: r.failed_files,
      ...(r.error ? { error: r.error } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  saveBatchItem(batchId: string, item: BatchItemResult): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO batch_items
        (batch_id, file_path, status, cached, privacy_level, output_json, error)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        batchId,
        item.filePath,
        item.status,
        item.cached ? 1 : 0,
        item.privacyLevel,
        item.output !== undefined ? JSON.stringify(item.output) : null,
        item.error ?? null
      );
  }

  getBatchItems(batchId: string, limit = 100, offset = 0): BatchItemResult[] {
    const rows = this.db
      .prepare(`
        SELECT file_path, status, cached, privacy_level, output_json, error
        FROM batch_items
        WHERE batch_id = ?
        ORDER BY file_path ASC
        LIMIT ? OFFSET ?
      `)
      .all(batchId, limit, offset) as Array<{
      file_path: string;
      status: BatchItemResult["status"];
      cached: number;
      privacy_level: PrivacyLevel;
      output_json: string | null;
      error: string | null;
    }>;

    return rows.map((r) => ({
      filePath: r.file_path,
      status: r.status,
      cached: r.cached === 1,
      privacyLevel: r.privacy_level,
      ...(r.output_json ? { output: JSON.parse(r.output_json) } : {}),
      ...(r.error ? { error: r.error } : {}),
    }));
  }

  close(): void {
    this.db.close();
  }
}
