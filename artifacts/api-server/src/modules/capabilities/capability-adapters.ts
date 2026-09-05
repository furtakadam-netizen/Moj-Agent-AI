import {
  getRegisteredTool,
  type RegisteredTool,
} from "../tools/tool-registry";
import { CapabilityRegistry } from "./capability-registry";
import type {
  CapabilityContext,
  CapabilityDefinition,
  CapabilityResult,
  HumanActionCapabilityInput,
} from "./capability-types";

type ToolCapabilityOutput = CapabilityResult<unknown>;

const registeredToolCapability = (
  toolName: "web.search" | "web.fetch",
  description: string,
): CapabilityDefinition<unknown, ToolCapabilityOutput> => ({
  name: toolName,
  description,
  risk: "low",
  async isUsable(context) {
    return (
      getRegisteredTool(toolName) !== undefined &&
      typeof context.actionGateway.executeRegisteredToolAction === "function"
    );
  },
  async execute(input, context) {
    const tool = getRegisteredTool(toolName);
    if (!tool) throw new Error(`Registered tool is unavailable: ${toolName}`);
    const run = await context.actionGateway.executeRegisteredToolAction({
      policyGrant: context.policyGrant,
      idempotencyKey: context.idempotencyKey,
      planId: context.planId,
      stepId: context.stepId,
      tool: tool as RegisteredTool<unknown, unknown>,
      toolInput: input,
    });
    return {
      status: "completed",
      output: run.result,
      evidence: {
        actionId: run.actionId,
        replayed: run.replayed,
      },
    };
  },
});

export const webSearchCapability = registeredToolCapability(
  "web.search",
  "Wyszukuje aktualne informacje przez istniejący web.search.",
);

export const webFetchCapability = registeredToolCapability(
  "web.fetch",
  "Pobiera publiczną stronę przez istniejący web.fetch.",
);

export const humanActionCapability: CapabilityDefinition<
  HumanActionCapabilityInput,
  CapabilityResult<never>
> = {
  name: "human.action",
  description:
    "Przekazuje konkretną barierę do Human Gateway i zwraca wynik po jej obsłudze.",
  risk: "high",
  async isUsable(context) {
    return typeof context.actionGateway.executeHumanAction === "function";
  },
  async execute(input, context) {
    try {
      await context.actionGateway.executeHumanAction({
        policyGrant: context.policyGrant,
        idempotencyKey: context.idempotencyKey,
        instruction: input.instruction,
        reason: input.reason,
        expectedResult: input.expectedResult,
      });
      throw new Error("Human Gateway returned without a result");
    } catch (error) {
      if (error instanceof Error && error.name === "CorrectionRequiredError") {
        return {
          status: "human_required",
          reason: error.message,
          requestedAction: input.instruction,
        };
      }
      throw error;
    }
  },
};

export const createDefaultCapabilityRegistry = () => {
  const registry = new CapabilityRegistry();
  registry.register(webSearchCapability as CapabilityDefinition<unknown, unknown>);
  registry.register(webFetchCapability as CapabilityDefinition<unknown, unknown>);
  registry.register(
    humanActionCapability as CapabilityDefinition<unknown, unknown>,
  );
  return registry;
};