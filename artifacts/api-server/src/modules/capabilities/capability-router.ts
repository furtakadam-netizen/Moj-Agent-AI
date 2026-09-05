import {
  AmbiguousCapabilityError,
  CapabilityRegistry,
  CapabilityUnavailableError,
} from "./capability-registry";
import type { ExecutionResult } from "./execution-contracts";
import type {
  CapabilityContext,
  CapabilityDefinition,
} from "./capability-types";

export type CapabilitySelection =
  | string
  | {
      capability: string;
      providerId?: string;
      provider?: string;
    };

export type CapabilityRoute = {
  capability: string;
  providerId: string;
  definition: CapabilityDefinition<unknown, unknown>;
};

export type CapabilityStatus = {
  capability: string;
  state: "ready" | "unavailable";
  providerId?: string;
  availableProviders: string[];
  reason?: "no_provider" | "ambiguous";
};

const selectionParts = (
  selection: CapabilitySelection,
): { capability: string; providerId?: string } => {
  if (typeof selection === "string") return { capability: selection };
  if (
    selection.providerId &&
    selection.provider &&
    selection.providerId !== selection.provider
  ) {
    throw new Error("Capability selection has conflicting provider ids");
  }
  const providerId = selection.providerId ?? selection.provider;
  if (providerId !== undefined && providerId.trim().length === 0) {
    throw new Error("Capability selection provider id must not be empty");
  }
  return {
    capability: selection.capability,
    providerId,
  };
};

/**
 * Resolves a logical capability to exactly one usable provider.
 *
 * No provider is guessed when several are usable. Callers may make the
 * selection deterministic by supplying a providerId.
 */
export class CapabilityRouter {
  constructor(private readonly registry: CapabilityRegistry) {}

  async resolve(
    selection: CapabilitySelection,
    context: CapabilityContext,
  ): Promise<CapabilityRoute> {
    const parts = selectionParts(selection);
    return this.registry.resolve(
      parts.capability,
      context,
      parts.providerId,
    );
  }

  async listStatus(context: CapabilityContext): Promise<CapabilityStatus[]> {
    const capabilities = [
      ...new Set(this.registry.list().map((definition) => definition.name)),
    ].sort();

    return Promise.all(
      capabilities.map(async (capability): Promise<CapabilityStatus> => {
        const availableProviders = await this.registry.listAvailableProviders(
          capability,
          context,
        );
        try {
          const route = await this.resolve(capability, context);
          return {
            capability,
            state: "ready",
            providerId: route.providerId,
            availableProviders,
          };
        } catch (error) {
          return {
            capability,
            state: "unavailable",
            availableProviders,
            reason:
              error instanceof AmbiguousCapabilityError
                ? "ambiguous"
                : error instanceof CapabilityUnavailableError
                  ? "no_provider"
                  : "no_provider",
          };
        }
      }),
    );
  }

  async execute(
    selection: CapabilitySelection,
    input: unknown,
    context: CapabilityContext,
  ): Promise<ExecutionResult> {
    const parts = selectionParts(selection);
    let route: CapabilityRoute;
    try {
      route = await this.resolve(selection, context);
    } catch (error) {
      if (error instanceof Error && error.name === "CapabilityUnavailableError") {
        return {
          status: "unavailable",
          error: "CAPABILITY_UNAVAILABLE",
          capability: parts.capability,
          ...(parts.providerId ? { providerId: parts.providerId } : {}),
        };
      }
      throw error;
    }
    const result = await route.definition.execute(input, context);
    if (
      result &&
      typeof result === "object" &&
      "status" in result &&
      (result.status === "completed" ||
        result.status === "failed" ||
        result.status === "human_required" ||
        result.status === "unavailable")
    ) {
      return result as ExecutionResult;
    }
    return {
      status: "completed",
      output: result,
    };
  }
}

export const createCapabilityRouter = (
  registry: CapabilityRegistry,
): CapabilityRouter => new CapabilityRouter(registry);