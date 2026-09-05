import { z } from "zod";
import {
  ConfiguredOpenAIExternalModelProvider,
  ConfiguredClaudeExternalModelProvider,
} from "./provider";
import {
  ModelGateway,
  type ModelGatewayRequest,
} from "./model-gateway";
import type {
  ExternalModelProvider,
} from "../capabilities/execution-contracts";

export type MultiModelConsultRequest = {
  task: string;
  context?: unknown;
  constraints?: string[];
  responseContract?: string;
  evidence?: unknown;
  providers?: string[];
  budget?: {
    timeoutMs?: number;
    maxTokens?: number;
    maxProviders?: number;
  };
};

export const MultiModelConsultRequestSchema = z.object({
  task: z.string().trim().min(1),
  context: z.unknown().optional(),
  constraints: z.array(z.string().trim().min(1)).optional(),
  responseContract: z.string().trim().min(1).optional(),
  evidence: z.unknown().optional(),
  providers: z
    .array(z.string().trim().min(1))
    .min(1)
    .refine(
      (providerIds) => new Set(providerIds).size === providerIds.length,
      "providers must not contain duplicates",
    )
    .optional(),
  budget: z.object({
    timeoutMs: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    maxProviders: z.number().int().positive().optional(),
  }).optional(),
});

export type MultiModelConsultProviderResult = {
  providerId: string;
  model?: string;
  status: "completed" | "failed" | "unavailable";
  output?: unknown;
  error?: string;
  retryable?: boolean;
  startedAt?: string;
  completedAt?: string;
};

export type MultiModelConsultResult = {
  status: "completed" | "partial" | "failed";
  results: MultiModelConsultProviderResult[];
};

export type ModelProviderRegistration = {
  providerId: string;
  provider: ExternalModelProvider;
  model?: string;
  isUsable?: () => boolean;
};

export class ModelProviderRegistry {
  private readonly providers = new Map<string, ModelProviderRegistration>();

  register(registration: ModelProviderRegistration): void {
    if (registration.providerId.trim().length === 0) {
      throw new Error("Model provider id must not be empty");
    }
    if (this.providers.has(registration.providerId)) {
      throw new Error(
        `Model provider already registered: ${registration.providerId}`,
      );
    }
    this.providers.set(registration.providerId, registration);
  }

  get(providerId: string): ModelProviderRegistration | undefined {
    return this.providers.get(providerId);
  }

  list(): ModelProviderRegistration[] {
    return [...this.providers.values()];
  }
}

export const createDefaultModelProviderRegistry = (): ModelProviderRegistry => {
  const registry = new ModelProviderRegistry();
  registry.register({
    providerId: "openai",
    provider: new ConfiguredOpenAIExternalModelProvider(),
    model:
      process.env.AI_INTEGRATIONS_OPENAI_MODEL ??
      process.env.OPENAI_MODEL ??
      "gpt-5.4-mini",
    isUsable: () =>
      Boolean(
        process.env.AI_INTEGRATIONS_OPENAI_API_KEY ??
          process.env.OPENAI_API_KEY,
      ),
  });
  const configuredClaudeModel =
    process.env.AI_INTEGRATIONS_ANTHROPIC_MODEL ??
    process.env.ANTHROPIC_MODEL;
  registry.register({
    providerId: "claude",
    provider: new ConfiguredClaudeExternalModelProvider(),
    ...(configuredClaudeModel ? { model: configuredClaudeModel } : {}),
    isUsable: () =>
      Boolean(
        (process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY ??
          process.env.ANTHROPIC_API_KEY) &&
          (process.env.AI_INTEGRATIONS_ANTHROPIC_MODEL ??
            process.env.ANTHROPIC_MODEL),
      ),
  });
  return registry;
};

const uniqueProviderIds = (providerIds: string[]): string[] => [
  ...new Set(providerIds),
];

const providerRequestFor = (
  request: MultiModelConsultRequest,
): ModelGatewayRequest<unknown> => ({
  task: request.task,
  context: request.context,
  constraints: request.constraints,
  responseContract: request.responseContract,
  evidence: request.evidence,
  budget: {
    timeoutMs: request.budget?.timeoutMs,
    maxTokens: request.budget?.maxTokens,
  },
  responseSchema: z.unknown(),
});

export class MultiModelGateway {
  constructor(private readonly providers: ModelProviderRegistry) {}

  async consult(
    request: MultiModelConsultRequest,
  ): Promise<MultiModelConsultResult> {
    const parsedRequest = MultiModelConsultRequestSchema.safeParse(request);
    if (!parsedRequest.success) {
      throw new Error("Invalid multi-model consultation request");
    }
    const validatedRequest = parsedRequest.data;
    const requestedProviderIds = uniqueProviderIds(
      validatedRequest.providers?.length
        ? validatedRequest.providers
        : this.providers.list().map((registration) => registration.providerId),
    );
    const maxProviders = validatedRequest.budget?.maxProviders;
    const providerIds =
      typeof maxProviders === "number"
        ? requestedProviderIds.slice(0, Math.max(0, Math.floor(maxProviders)))
        : requestedProviderIds;

    const results = await Promise.all(
      providerIds.map((providerId) =>
        this.consultProvider(providerId, validatedRequest),
      ),
    );
    const completedCount = results.filter(
      (result) => result.status === "completed",
    ).length;

    return {
      status:
        completedCount === 0
          ? "failed"
          : completedCount === results.length
            ? "completed"
            : "partial",
      results,
    };
  }

  private async consultProvider(
    providerId: string,
    request: MultiModelConsultRequest,
  ): Promise<MultiModelConsultProviderResult> {
    const startedAt = new Date().toISOString();
    const registration = this.providers.get(providerId);
    let usable = Boolean(registration);
    try {
      usable = usable && (registration?.isUsable?.() ?? true);
    } catch {
      usable = false;
    }
    if (!registration || !usable) {
      return {
        providerId,
        model: registration?.model,
        status: "unavailable",
        error: "MODEL_UNAVAILABLE",
        retryable: true,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }

    const result = await new ModelGateway(registration.provider).consult(
      providerRequestFor(request),
    );
    const completedAt = new Date().toISOString();
    if (result.status === "failed") {
      return {
        providerId,
        model: registration.model,
        status: "failed",
        error: `${result.code}: ${result.error}`,
        retryable: result.retryable,
        startedAt,
        completedAt,
      };
    }
    return {
      providerId,
      model: registration.model,
      status: "completed",
      output: result.output,
      startedAt,
      completedAt,
    };
  }
}