import type { LocalModel } from "../types.js";
import { inferModelProfile, type GenerateJsonOptions, type LocalProvider } from "./base.js";

interface OllamaTagModel {
  name: string;
  size?: number;
  details?: {
    parameter_size?: string;
    family?: string;
  };
}

export class OllamaProvider implements LocalProvider {
  readonly type = "ollama" as const;

  constructor(private baseUrl: string) {}

  async listModels(): Promise<LocalModel[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: OllamaTagModel[] };
      const models = data.models ?? [];

      return models.map((m) => {
        const sizeBytes = m.size ?? 0;
        const profile = inferModelProfile(m.name, sizeBytes, m.details?.parameter_size);
        return {
          id: m.name,
          name: m.name,
          provider: "ollama",
          sizeBytes,
          ...profile,
          available: true,
        };
      });
    } catch {
      return [];
    }
  }

  async generateJson(opts: GenerateJsonOptions): Promise<string> {
    const body: Record<string, unknown> = {
      model: opts.model,
      stream: false,
      messages: [
        { role: "system", content: opts.systemPrompt },
        { role: "user", content: opts.userPrompt },
      ],
      format: opts.jsonSchema ?? "json",
      options: {
        temperature: opts.temperature ?? 0.1,
        ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}),
      },
    };

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Ollama error (${res.status}): ${errText || res.statusText}`);
    }

    const data = (await res.json()) as { message?: { content?: string } };
    const content = data.message?.content;
    if (!content) {
      throw new Error("Ollama returned an empty response.");
    }
    return content;
  }
}
