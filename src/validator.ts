import Ajv from "ajv";
import type { GenerateJsonOptions, LocalProvider } from "./providers/base.js";

const ajv = new Ajv({ allErrors: true, strict: false });

/**
 * Extracts raw JSON from a model response, stripping markdown code fences
 * if a local model wrapped its JSON output in ```json ... ```.
 */
export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export interface ValidatedGenerationResult {
  data: unknown;
  retries: number;
}

/**
 * Schema-locked execution with automatic repair retries.
 * If a weak local model returns malformed JSON or violates the JSON Schema,
 * feeds the exact validation errors back to the local model up to `maxRetries`.
 */
export async function generateValidatedJson(
  provider: LocalProvider,
  opts: GenerateJsonOptions,
  schema: Record<string, unknown>,
  maxRetries = 2
): Promise<ValidatedGenerationResult> {
  const validate = ajv.compile(schema);
  let lastError = "";
  let currentPrompt = opts.userPrompt;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const raw = await provider.generateJson({
      ...opts,
      userPrompt: currentPrompt,
      jsonSchema: schema,
    });

    const jsonText = extractJsonString(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      lastError = `Invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`;
      currentPrompt =
        `${opts.userPrompt}\n\n` +
        `PREVIOUS OUTPUT FAILED JSON PARSING (${lastError}). ` +
        `Return ONLY a single valid JSON object matching the required schema. No markdown or commentary.`;
      continue;
    }

    if (validate(parsed)) {
      return { data: parsed, retries: attempt };
    }

    const errSummary = (validate.errors ?? [])
      .map((e) => `${e.instancePath || "/"} ${e.message}`)
      .join("; ");
    lastError = `Schema validation failed: ${errSummary}`;
    currentPrompt =
      `${opts.userPrompt}\n\n` +
      `PREVIOUS JSON VIOLATED SCHEMA (${lastError}). ` +
      `Fix the JSON so it strictly satisfies this JSON Schema:\n${JSON.stringify(schema)}`;
  }

  throw new Error(`Local model "${opts.model}" failed schema validation after ${maxRetries + 1} attempts: ${lastError}`);
}
