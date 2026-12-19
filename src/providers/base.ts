import type { LocalModel, ModelStrength, ProviderType } from "../types.js";

export interface GenerateJsonOptions {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema?: Record<string, unknown>;
  maxTokens?: number;
  temperature?: number;
}

export interface LocalProvider {
  readonly type: ProviderType;
  listModels(): Promise<LocalModel[]>;
  generateJson(opts: GenerateJsonOptions): Promise<string>;
}

/**
 * Heuristically infers model strengths, speed tier, and context window
 * from the model name and parameter size so routing works out of the box.
 */
export function inferModelProfile(
  name: string,
  sizeBytes: number,
  paramSizeHint?: string
): Pick<LocalModel, "parameterSize" | "contextWindow" | "speedTier" | "strengths"> {
  const lower = name.toLowerCase();
  const paramMatch = (paramSizeHint || name).match(/(\d+(?:\.\d+)?)\s*b/i);
  const billions = paramMatch ? parseFloat(paramMatch[1]) : sizeBytes > 0 ? sizeBytes / 7e8 : 7;
  const parameterSize = paramSizeHint || (billions > 0 ? `${Math.round(billions * 10) / 10}B` : "unknown");

  let speedTier: "fast" | "medium" | "slow" = "medium";
  if (billions <= 4) speedTier = "fast";
  else if (billions >= 14) speedTier = "slow";

  let contextWindow = 8192;
  if (/qwen2\.5|qwen3|llama3\.1|llama3\.2|llama3\.3|mistral-nemo|gemma3|phi4/.test(lower)) {
    contextWindow = 32768;
  } else if (/deepseek|claude|command-r/.test(lower)) {
    contextWindow = 16384;
  }

  const strengths: ModelStrength[] = ["classify", "extract"];
  if (speedTier === "fast") strengths.push("fast");
  if (billions >= 7) strengths.push("summarize", "redact");
  if (/coder|code|qwen2\.5-coder|deepseek-coder|starcoder/.test(lower)) strengths.push("code");
  if (/r1|qwq|reasoning|think/.test(lower) || billions >= 14) strengths.push("reasoning");

  return { parameterSize, contextWindow, speedTier, strengths };
}
