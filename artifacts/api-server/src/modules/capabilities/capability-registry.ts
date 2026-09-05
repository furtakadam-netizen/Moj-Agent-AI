import type {
  CapabilityContext,
  CapabilityDefinition,
} from "./capability-types";

export class CapabilityRegistry {
  private readonly definitions = new Map<
    string,
    CapabilityDefinition<unknown, unknown>
  >();

  register(
    definition: CapabilityDefinition<unknown, unknown>,
  ): void {
    if (this.definitions.has(definition.name)) {
      throw new Error(`Capability already registered: ${definition.name}`);
    }
    this.definitions.set(definition.name, definition);
  }

  get(name: string): CapabilityDefinition<unknown, unknown> | undefined {
    return this.definitions.get(name);
  }

  list(): CapabilityDefinition<unknown, unknown>[] {
    return [...this.definitions.values()];
  }

  async listAvailable(
    context: CapabilityContext,
  ): Promise<CapabilityDefinition<unknown, unknown>[]> {
    const available: CapabilityDefinition<unknown, unknown>[] = [];
    for (const definition of this.definitions.values()) {
      try {
        if (await definition.isUsable(context)) available.push(definition);
      } catch {
        // Capability discovery is fail-closed.
      }
    }
    return available;
  }

  async execute(
    name: string,
    input: unknown,
    context: CapabilityContext,
  ): Promise<unknown> {
    const definition = this.get(name);
    if (!definition) throw new Error(`Capability is not registered: ${name}`);

    let usable = false;
    try {
      usable = await definition.isUsable(context);
    } catch {
      usable = false;
    }
    if (!usable) throw new Error(`Capability is unavailable: ${name}`);

    return definition.execute(input, context);
  }
}
