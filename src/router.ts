import type { LocalModel, PrivacyLevel, TaskType } from "../types.js";

/**
 * Internal model router: selects the fastest local model that is capable enough
 * for the requested task and input size. Never routes to any remote endpoint.
 */
export function selectBestModel(
  models: LocalModel[],
  task: TaskType,
  inputTokensEst: number,
  _privacyLevel: PrivacyLevel,
  requestedModel?: string
): LocalModel {
  const available = models.filter((m) => m.available);
  if (available.length === 0) {
    throw new Error(
      "No local models are available. Ensure Ollama (or your local OpenAI-compatible server) is running and has at least one model pulled."
    );
  }

  if (requestedModel && requestedModel !== "auto") {
    const exact = available.find(
      (m) => m.id === requestedModel || m.name.toLowerCase() === requestedModel.toLowerCase()
    );
    if (!exact) {
      throw new Error(
        `Requested local model "${requestedModel}" is not available. Installed models: ${available
          .map((m) => m.id)
          .join(", ")}`
      );
    }
    return exact;
  }

  // Filter to models that can comfortably fit the prompt (or pick largest context if all need chunking)
  const fitting = available.filter((m) => m.contextWindow >= inputTokensEst + 1024);
  const pool = fitting.length > 0 ? fitting : available;

  // Score models: prefer cheapest/fastest model that has the required strength
  const scored = pool.map((m) => {
    let score = 0;

    if (task === "classify") {
      // Small fast models shine at classification
      if (m.speedTier === "fast") score += 40;
      else if (m.speedTier === "medium") score += 25;
      else score += 10;
    } else if (task === "extract" || task === "redact") {
      // Medium models balance instruction-following and speed
      if (m.speedTier === "medium") score += 40;
      else if (m.speedTier === "slow") score += 30;
      else score += 20;
    } else {
      // summarize / custom_json benefit from medium-to-larger models
      if (m.speedTier === "medium") score += 35;
      else if (m.speedTier === "slow") score += 35;
      else score += 15;
    }

    if (task !== "custom_json" && m.strengths.includes(task)) {
      score += 20;
    }

    // Prefer well-known strong structured-output families
    const lower = m.id.toLowerCase();
    if (/qwen2\.5|qwen3|llama3\.[123]|gemma3|mistral/.test(lower)) {
      score += 15;
    }
    // Avoid embedding-only models
    if (/embed|nomic-embed|bge-|mxbai-embed/.test(lower)) {
      score -= 1000;
    }

    return { model: m, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < 0) {
    throw new Error("No chat-capable local models found (only embedding models detected).");
  }
  return best.model;
}
