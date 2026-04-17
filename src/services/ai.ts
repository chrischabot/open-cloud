import type {
  Ai,
  AiOptions,
  AiProviderConfig,
} from "../types.ts";

interface ProviderEntry {
  name: string;
  config: AiProviderConfig;
}

export class WorkersAiImpl implements Ai {
  private providers: ProviderEntry[];
  private defaultProvider: string;
  private modelProviderMap = new Map<string, string>();

  constructor(defaultProvider: string, providers: Record<string, AiProviderConfig>) {
    this.defaultProvider = defaultProvider;
    this.providers = Object.entries(providers).map(([name, config]) => {
      // Build model → provider lookup
      if (config.models) {
        for (const cfModelName of Object.keys(config.models)) {
          this.modelProviderMap.set(cfModelName, name);
        }
      }
      return { name, config };
    });
  }

  private isOllamaProvider(provider: ProviderEntry): boolean {
    if (provider.config.providerType === "ollama") return true;
    if (provider.config.providerType === "openai") return false;
    // Backward compatibility: detect Ollama by default port
    return provider.config.baseUrl.includes("11434");
  }

  async run(model: string, inputs: Record<string, unknown>, options?: AiOptions): Promise<unknown> {
    const providerName = this.modelProviderMap.get(model) ?? this.defaultProvider;
    const provider = this.providers.find(p => p.name === providerName);
    if (!provider) {
      throw new Error(`No provider found for model "${model}" (looked for provider "${providerName}")`);
    }

    // Determine model type from name conventions
    if (this.isEmbeddingModel(model)) {
      return this.runEmbedding(provider, model, inputs);
    }

    // Default to text generation
    return this.runTextGeneration(provider, model, inputs, options);
  }

  private async runTextGeneration(
    provider: ProviderEntry,
    model: string,
    inputs: Record<string, unknown>,
    options?: AiOptions,
  ): Promise<unknown> {
    const providerModel = provider.config.models?.[model] ?? model;
    const apiKey = provider.config.apiKeyEnvVar
      ? process.env[provider.config.apiKeyEnvVar]
      : undefined;

    const messages = (inputs.messages as Array<{ role: string; content: string }>) ??
      [{ role: "user", content: String(inputs.prompt ?? "") }];

    const isStream = Boolean(inputs.stream);

    const body: Record<string, unknown> = {
      model: providerModel,
      messages,
      stream: isStream,
    };
    if (inputs.max_tokens !== undefined) body.max_tokens = inputs.max_tokens;
    if (inputs.temperature !== undefined) body.temperature = inputs.temperature;
    if (inputs.top_p !== undefined) body.top_p = inputs.top_p;

    const isOllama = this.isOllamaProvider(provider);
    const endpoint = isOllama
      ? `${provider.config.baseUrl}/api/chat`
      : `${provider.config.baseUrl}/chat/completions`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`AI provider error (${response.status}): ${errorText}`);
      }

      if (isStream) {
        return response.body;
      }

      const result = await response.json() as Record<string, unknown>;

      if (isOllama) {
        const msg = (result.message as Record<string, unknown>);
        return {
          response: msg?.content ?? "",
        };
      }

      const choices = result.choices as Array<{ message: { content: string } }>;
      return {
        response: choices?.[0]?.message?.content ?? "",
        usage: result.usage,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async runEmbedding(
    provider: ProviderEntry,
    model: string,
    inputs: Record<string, unknown>,
  ): Promise<unknown> {
    const providerModel = provider.config.models?.[model] ?? model;
    const apiKey = provider.config.apiKeyEnvVar
      ? process.env[provider.config.apiKeyEnvVar]
      : undefined;

    const text = Array.isArray(inputs.text) ? inputs.text : [String(inputs.text)];

    const isOllama = this.isOllamaProvider(provider);
    const endpoint = isOllama
      ? `${provider.config.baseUrl}/api/embed`
      : `${provider.config.baseUrl}/embeddings`;
    const body: Record<string, unknown> = { model: providerModel, input: text };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`AI embedding error (${response.status}): ${errorText}`);
      }

      const result = await response.json() as Record<string, unknown>;

      if (isOllama) {
        const embeddings = result.embeddings as number[][];
        return {
          data: embeddings,
          shape: [embeddings.length, embeddings[0]?.length ?? 0],
        };
      }

      const data = result.data as Array<{ embedding: number[] }>;
      return {
        data: data.map(d => d.embedding),
        shape: [data.length, data[0]?.embedding?.length ?? 0],
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private isEmbeddingModel(model: string): boolean {
    const lowerModel = model.toLowerCase();
    return lowerModel.includes("embed") ||
           lowerModel.includes("bge-") ||
           lowerModel.includes("e5-") ||
           lowerModel.includes("embedding");
  }
}

export function createAiBinding(defaultProvider: string, providers: Record<string, AiProviderConfig>): WorkersAiImpl {
  return new WorkersAiImpl(defaultProvider, providers);
}