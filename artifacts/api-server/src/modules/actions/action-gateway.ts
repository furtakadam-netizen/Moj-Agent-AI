import type {
  AgentMessageResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { handleAgentMessage } from "../agent/service";
import { generateTaskSynthesis, type TaskSynthesisContext } from "../ai/provider";
import type { RegisteredTool } from "../tools/tool-registry";
import {
  ActionInProgressError,
  CorrectionRequiredError,
  IdempotencyConflictError,
  type EvidenceVerifier,
  type PersistentRunResult,
  runPersistentAction,
} from "../runner/persistent-runner";
import {
  isValidPolicyGrant,
  type PolicyGrant,
} from "../policy/policy-engine";
import { agentMessageVerifier } from "../verification/agent-message-verifier";
import { canonicalDigest } from "../../lib/canonical-json";

export {
  ActionInProgressError,
  CorrectionRequiredError,
  IdempotencyConflictError,
};

export class PolicyBypassError extends Error {
  constructor() {
    super("Action Gateway requires an allow grant from Policy Engine");
    this.name = "PolicyBypassError";
  }
}

export async function executeAgentMessageAction(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  message: string;
  memory: MemoryContext;
}): Promise<AgentMessageResponse> {
  if (!isValidPolicyGrant(input.policyGrant, "agent.message")) {
    throw new PolicyBypassError();
  }

  const run = await runPersistentAction(
    input.idempotencyKey,
    "agent.message",
    (executionInput: { message: string; memory: MemoryContext }) =>
      handleAgentMessage(executionInput.message, executionInput.memory),
    agentMessageVerifier,
    {
      maxAttempts: 2,
      initialInput: {
        message: input.message,
        memory: input.memory,
      },
      correctionPolicy: {
        decide: ({ verification }) =>
          verification.retrySameAllowed === true
            ? {
                strategy: "RETRY_SAME",
                reason: "Verification failure is explicitly retryable",
              }
            : {
                strategy: "REQUEST_HUMAN",
                reason:
                  verification.reason ??
                  "Agent result requires human review after failed verification",
              },
      },
    },
  );

  return run.result;
}

class ToolOutputVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolOutputVerificationError";
  }
}

type ToolProof = {
  kind: "registered_tool_result";
  toolName: string;
  outputHash: string;
};

type HumanGateResult = {
  __gateway: "human_required";
};

const isHumanGateResult = (value: unknown): value is HumanGateResult =>
  typeof value === "object" &&
  value !== null &&
  (value as HumanGateResult).__gateway === "human_required";

export async function executeRegisteredToolAction(
  input: {
    policyGrant: PolicyGrant;
    idempotencyKey: string;
    planId: string;
    stepId: string;
    tool: RegisteredTool<unknown, unknown>;
    toolInput: unknown;
  },
): Promise<PersistentRunResult<unknown>> {
  if (!isValidPolicyGrant(input.policyGrant, input.tool.policyAction)) {
    throw new PolicyBypassError();
  }

  const parsedInput = input.tool.inputSchema.safeParse(input.toolInput);
  if (!parsedInput.success) {
    throw new ToolOutputVerificationError(
      `Invalid input for registered tool ${input.tool.name}`,
    );
  }

  const verifier: EvidenceVerifier<unknown, ToolProof> = {
    capture(result) {
      return {
        kind: "registered_tool_result",
        toolName: input.tool.name,
        outputHash: canonicalDigest(result),
      };
    },
    verify(result, evidence) {
      if (isHumanGateResult(result)) {
        return {
          valid: false,
          reason: "Tool execution requires Human Gateway approval",
        };
      }
      const outputValid = input.tool.outputSchema.safeParse(result).success;
      const digestValid =
        evidence.kind === "registered_tool_result" &&
        evidence.toolName === input.tool.name &&
        evidence.outputHash === canonicalDigest(result);
      return outputValid && digestValid
        ? { valid: true }
        : {
            valid: false,
            retrySameAllowed:
              input.tool.retryableOnVerificationFailure === true &&
              !isHumanGateResult(result),
            reason: `Output schema or evidence digest is invalid for ${input.tool.name}`,
          };
    },
  };

  return runPersistentAction(
    input.idempotencyKey,
    `tool.${input.tool.name}`,
    async (toolInput: unknown, context) => {
      if (input.tool.requiresHumanGateway && context.attempt === 1) {
        return { __gateway: "human_required" } satisfies HumanGateResult;
      }
      return input.tool.execute(toolInput, {
        ...context,
        planId: input.planId,
        stepId: input.stepId,
      });
    },
    verifier,
    {
      maxAttempts: 3,
      initialInput: parsedInput.data,
      expiredLeasePolicy: input.tool.idempotent
        ? "idempotent-takeover"
        : "abort",
      correctionPolicy: {
        decide: ({ verification }) => ({
          strategy: verification.reason?.includes("Human Gateway")
            ? "REQUEST_HUMAN"
            : input.tool.retryableOnVerificationFailure
              ? "RETRY_SAME"
            : "ABORT",
          reason: verification.reason ?? "Registered tool output failed verification",
        }),
      },
    },
  );
}

export async function executePlanSynthesisAction(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  context: TaskSynthesisContext;
}): Promise<PersistentRunResult<AgentMessageResponse>> {
  if (!isValidPolicyGrant(input.policyGrant, "plan.synthesis")) {
    throw new PolicyBypassError();
  }
  const run = await runPersistentAction(
    input.idempotencyKey,
    "plan.synthesis",
    (context: TaskSynthesisContext) => generateTaskSynthesis(context),
    agentMessageVerifier,
    { maxAttempts: 2, initialInput: input.context },
  );
  return run;
}