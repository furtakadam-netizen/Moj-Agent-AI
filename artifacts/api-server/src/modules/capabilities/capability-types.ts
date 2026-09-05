import type { PolicyGrant } from "../policy/policy-engine";
import type { PersistentRunResult } from "../runner/persistent-runner";
import type { RegisteredTool } from "../tools/tool-registry";

export type CapabilityRisk = "low" | "medium" | "high";

export type CapabilityResult<Output = unknown> =
  | {
      status: "completed";
      output: Output;
      evidence?: unknown;
    }
  | {
      status: "failed";
      error: string;
      retryable: boolean;
    }
  | {
      status: "human_required";
      reason: string;
      requestedAction: string;
    };

export interface CapabilityActionGateway {
  executeRegisteredToolAction(input: {
    policyGrant: PolicyGrant;
    idempotencyKey: string;
    planId: string;
    stepId: string;
    tool: RegisteredTool<unknown, unknown>;
    toolInput: unknown;
  }): Promise<PersistentRunResult<unknown>>;
  executeHumanAction(input: {
    policyGrant: PolicyGrant;
    idempotencyKey: string;
    instruction: string;
    reason: string;
    expectedResult: string;
  }): Promise<never>;
}

export interface CapabilityContext {
  readonly idempotencyKey: string;
  readonly planId: string;
  readonly stepId: string;
  readonly policyGrant: PolicyGrant;
  readonly actionGateway: CapabilityActionGateway;
}

export interface CapabilityProvider<Input = unknown, Output = unknown> {
  readonly providerId?: string;
  readonly priority?: number;
  execute(input: Input, context: CapabilityContext): Promise<Output>;
}

export interface CapabilityDefinition<Input = unknown, Output = unknown>
  extends CapabilityProvider<Input, Output> {
  readonly name: string;
  /**
   * A stable identifier for one implementation of this capability.
   * Definitions without one use the capability name as their provider id.
   */
  readonly providerId?: string;
  readonly priority?: number;
  readonly description: string;
  readonly risk: CapabilityRisk;
  isUsable(context: CapabilityContext): Promise<boolean>;
}

export type CapabilityName =
  | "web.search"
  | "web.fetch"
  | "human.action"
  | "model.consult";

export type HumanActionCapabilityInput = {
  instruction: string;
  reason: string;
  expectedResult: string;
};
