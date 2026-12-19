export type PrivacyLevel = "private" | "internal" | "public";

export type TaskType =
  | "classify"
  | "summarize"
  | "extract"
  | "redact"
  | "custom_json";

export type ProviderType = "ollama" | "openai-compat";

export type ModelStrength =
  | "fast"
  | "classify"
  | "summarize"
  | "extract"
  | "redact"
  | "reasoning"
  | "code";

export interface LocalModel {
  id: string;
  name: string;
  provider: ProviderType;
  sizeBytes: number;
  parameterSize: string;
  contextWindow: number;
  speedTier: "fast" | "medium" | "slow";
  strengths: ModelStrength[];
  available: boolean;
}

export interface PolicyRule {
  path: string;
  level: PrivacyLevel;
  createdAt: string;
  note?: string;
}

export interface AccessVerdict {
  allowed: boolean;
  level: PrivacyLevel;
  matchedRule: string;
  reason: string;
  canonicalPath: string;
}

export interface TaskRequest {
  task: TaskType;
  inputPath: string;
  model?: string; // "auto" or specific model id
  schema?: Record<string, unknown>;
  instruction?: string;
  labels?: string[]; // for classify
  maxOutputTokens?: number;
  bypassCache?: boolean;
}

export interface TaskResult {
  task: TaskType;
  inputPath: string;
  privacyLevel: PrivacyLevel;
  modelUsed: string;
  provider: ProviderType;
  cached: boolean;
  output: unknown;
  stats: {
    inputTokensEst: number;
    outputTokensEst: number;
    tokensKeptLocal: number;
    latencyMs: number;
    retries: number;
    chunksProcessed: number;
  };
}

export interface BatchJob {
  id: string;
  task: TaskType;
  folder: string;
  glob: string;
  model: string;
  status: "queued" | "running" | "completed" | "cancelled" | "failed";
  totalFiles: number;
  processedFiles: number;
  cachedFiles: number;
  failedFiles: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface BatchItemResult {
  filePath: string;
  status: "ok" | "error" | "skipped";
  cached: boolean;
  privacyLevel: PrivacyLevel;
  output?: unknown;
  error?: string;
}

export interface UsageReport {
  since: string;
  totalTasks: number;
  cacheHits: number;
  cacheHitRate: number;
  tokensKeptLocal: number;
  tokensReturnedToAgent: number;
  estimatedSecondsSaved: number;
  byTask: Record<string, number>;
  byModel: Record<string, number>;
  byPrivacyLevel: Record<PrivacyLevel, number>;
}

export interface LocalRouteConfig {
  dataDir: string;
  dbPath: string;
  provider: ProviderType;
  ollamaBaseUrl: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  defaultMaxOutputTokens: number;
  maxRetries: number;
  batchConcurrency: number;
  maxFileSizeBytes: number;
}
