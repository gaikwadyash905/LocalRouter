import type { LocalModel } from "../types.js";
import { inferModelProfile, type GenerateJsonOptions, type LocalProvider } from "./base.js";

/**
 * Supports any local OpenAI-compatible server:
 * LM Studio (http://127.0.0.1:1234/v1), llama.cpp server, vLLM, MLX-LM.
 * Enforces loopback/private-LAN URLs so local-only privacy guarantees hold.
 */
export class OpenAICompatProvider implements LocalProvider {
  readonly type = "openai-compat" as const;

  constructor(private baseUrl: string, private apiKey: string) {
    assertLocalEndpoint(baseUrl);
  }

  async listModels(): Promise<LocalModel[]> {
    try {
      const res = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { data?: Array<{ id: string }> };
      const models = data.data ?? [];

      return models.map((m) => {
        const profile = inferModelProfile(m.id, 0);
        return {
          id: m.id,
          name: m.id,
          provider: "openai-compat",
          sizeBytes: 0,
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
      temperature: opts.temperature ?? 0.1,
      ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      messages: [
        { role: "system", content: opts.systemPrompt },
        { role: "user", content: opts.userPrompt },
      ],
      response_format: opts.jsonSchema
        ? {
            type: "json_schema",
            json_schema: {
              name: "localroute_output",
              strict: true,
              schema: opts.jsonSchema,
            },
          }
        : { type: "json_object" },
    };

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Local OpenAI-compat error (${res.status}): ${errText || res.statusText}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("Local OpenAI-compatible server returned an empty response.");
    }
    return content;
  }
}

export function assertLocalEndpoint(urlStr: string): void {
  let host: string;
  try {
    host = new URL(urlStr).hostname.toLowerCase();
  } catch {
    throw new Error(`Invalid local provider URL: ${urlStr}`);
  }

  const isLocal =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);

  if (!isLocal) {
    throw new Error(
      `Refusing non-local endpoint "${urlStr}". LocalRoute only routes to localhost or private LAN endpoints to guarantee privacy.`
    );
  }
}
