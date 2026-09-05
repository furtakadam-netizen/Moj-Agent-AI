import type {
  CapabilityContext,
  CapabilityDefinition,
} from "./capability-types";

const providerIdFor = (definition: CapabilityDefinition<unknown, unknown>) =>
  definition.providerId ?? definition.name;

const providerPriorityFor = (
  definition: CapabilityDefinition<unknown, unknown>,
): number =>
  typeof definition.priority === "number" &&
  Number.isFinite(definition.priority)
    ? definition.priority
    : 0;

export class CapabilityUnavailableError extends Error {
  constructor(capability: string, providerId?: string) {
    super(
      providerId
        ? `Capability provider is unavailable: ${capability}/${providerId}`
        : `Capability has no available provider: ${capability}`,
    );
    this.name = "CapabilityUnavailableError";
  }
}

export class AmbiguousCapabilityError extends Error {
  constructor(capability: string, providerIds: string[]) {
    super(
      `Capability has multiple available providers: ${capability} (${providerIds.join(", ")})`,
    );
    this.name = "AmbiguousCapabilityError";
  }
}

export class CapabilityRegistry {
  private readonly definitions = new Map<
    string,
    Map<string, CapabilityDefinition<unknown, unknown>>
  >();

  register(
    definition: CapabilityDefinition<unknown, unknown>,
  ): void {
    const providerId = providerIdFor(definition);
    if (providerId.trim().length === 0) {
      throw new Error(`Capability provider id must not be empty: ${definition.name}`);
    }
    const providers = this.definitions.get(definition.name) ?? new Map();
    if (providers.has(providerId)) {
      throw new Error(
        `Capability already registered: ${definition.name}/${providerId}`,
      );
    }
    providers.set(providerId, definition);
    this.definitions.set(definition.name, providers);
  }

  get(
    name: string,
    providerId?: string,
  ): CapabilityDefinition<unknown, unknown> | undefined {
    const providers = this.definitions.get(name);
    if (!providers) return undefined;
    if (providerId) return providers.get(providerId);
    return providers.size === 1 ? providers.values().next().value : undefined;
  }

  listProviders(name: string): string[] {
    return [...(this.definitions.get(name)?.keys() ?? [])];
  }

  async listAvailableProviders(
    name: string,
    context: CapabilityContext,
  ): Promise<string[]> {
    const providers = this.definitions.get(name);
    if (!providers) return [];

    const available: string[] = [];
    for (const [providerId, definition] of providers) {
      if (await this.isUsable(definition, context)) {
        available.push(providerId);
      }
    }
    return available;
  }

  list(): CapabilityDefinition<unknown, unknown>[] {
    return [...this.definitions.values()].flatMap((providers) => [
      ...providers.values(),
    ]);
  }

  async listAvailable(
    context: CapabilityContext,
  ): Promise<CapabilityDefinition<unknown, unknown>[]> {
    const available: CapabilityDefinition<unknown, unknown>[] = [];
    for (const definition of this.list()) {
      if (await this.isUsable(definition, context)) {
        available.push(definition);
      }
    }
    return available;
  }

  async resolve(
    name: string,
    context: CapabilityContext,
    providerId?: string,
  ): Promise<{
    capability: string;
    providerId: string;
    definition: CapabilityDefinition<unknown, unknown>;
  }> {
    const providers = this.definitions.get(name);
    if (!providers) throw new CapabilityUnavailableError(name, providerId);

    if (providerId) {
      const definition = providers.get(providerId);
      if (!definition || !(await this.isUsable(definition, context))) {
        throw new CapabilityUnavailableError(name, providerId);
      }
      return { capability: name, providerId, definition };
    }

    const available: Array<{
      providerId: string;
      definition: CapabilityDefinition<unknown, unknown>;
      priority: number;
    }> = [];
    for (const [candidateId, definition] of providers) {
      if (await this.isUsable(definition, context)) {
        available.push({
          providerId: candidateId,
          definition,
          priority: providerPriorityFor(definition),
        });
      }
    }
    if (available.length === 0) {
      throw new CapabilityUnavailableError(name);
    }
    const highestPriority = Math.min(
      ...available.map((candidate) => candidate.priority),
    );
    const preferred = available.filter(
      (candidate) => candidate.priority === highestPriority,
    );
    if (preferred.length > 1) {
      throw new AmbiguousCapabilityError(
        name,
        preferred.map((candidate) => candidate.providerId),
      );
    }
    const selected = preferred[0];
    return {
      capability: name,
      providerId: selected.providerId,
      definition: selected.definition,
    };
  }

  async execute(
    name: string,
    input: unknown,
    context: CapabilityContext,
    providerId?: string,
  ): Promise<unknown> {
    const route = await this.resolve(name, context, providerId);
    return route.definition.execute(input, context);
  }

  private async isUsable(
    definition: CapabilityDefinition<unknown, unknown>,
    context: CapabilityContext,
  ): Promise<boolean> {
    try {
      return await definition.isUsable(context);
    } catch {
      // Capability discovery is fail-closed.
      return false;
    }
  }
}