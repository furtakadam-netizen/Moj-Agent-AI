import type {
  AgentMessageResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { handleAgentMessage } from "../agent/service";
import {
  generateModelDecision,
  generateTaskSynthesis,
  type ModelDecisionContext,
  type GeneratedModelDecision,
  type TaskSynthesisContext,
} from "../ai/provider";
import { enrichModelDecisionContext } from "../ai/semantic-evidence";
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
import { WebAccessError } from "../web/provider";
import { queueLocalAction } from "../local/local-gateway";

export {
  ActionInProgressError,
  CorrectionRequiredError,
  IdempotencyConflictError,
};

export async function executeLocalAction(input: {
  policyGrant: PolicyGrant;
  planId: string;
  stepId: string;
  deviceId: string;
  capability: string;
  actionInput: unknown;
  idempotencyKey: string;
}) {
  if (!isValidPolicyGrant(input.policyGrant, input.capability)) {
    throw new PolicyBypassError();
  }
  return queueLocalAction(input);
}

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

  try {
    return await runPersistentAction(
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
  } catch (error) {
    if (error instanceof WebAccessError && error.code === "HUMAN_BARRIER") {
      const toolInput =
        input.toolInput && typeof input.toolInput === "object" && !Array.isArray(input.toolInput)
          ? (input.toolInput as Record<string, unknown>)
          : {};
      const url = typeof toolInput.url === "string" ? toolInput.url : "zablokowane źródło";
      throw new CorrectionRequiredError(
        "REQUEST_HUMAN",
        `Web access needs a human action: ${error.message}`,
        {
          instruction:
            `Otwórz ${url} w zwykłej przeglądarce i wykonaj wymaganą czynność ` +
            `(np. CAPTCHA, logowanie lub MFA). Nie zmieniaj celu researchu.`,
          reason: error.message,
          expectedResult:
            "Potwierdź, że strona jest odblokowana i można ją ponownie pobrać bez tej bariery.",
        },
      );
    }
    throw error;
  }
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

export async function executeModelDecisionAction(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  context: ModelDecisionContext;
}): Promise<PersistentRunResult<GeneratedModelDecision>> {
  if (!isValidPolicyGrant(input.policyGrant, "plan.decision")) {
    throw new PolicyBypassError();
  }
  const verifier: EvidenceVerifier<GeneratedModelDecision, { digest: string }> = {
    capture(result) {
      return { digest: canonicalDigest(result) };
    },
    verify(result, evidence) {
      return {
        valid: evidence.digest === canonicalDigest(result),
        reason: "Model decision digest mismatch",
      };
    },
  };
  return runPersistentAction(
    input.idempotencyKey,
    "plan.decision",
      async (context: ModelDecisionContext) =>
        generateModelDecision(await enrichModelDecisionContext(context)),
    verifier,
    {
      maxAttempts: 1,
      initialInput: input.context,
    },
  );
}

export async function executeHumanReviewAction(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  request: string;
  reason: string;
}): Promise<never> {
  if (!isValidPolicyGrant(input.policyGrant, "plan.human.review")) {
    throw new PolicyBypassError();
  }
  const verifier: EvidenceVerifier<
    { __gateway: "human_required"; request: string; reason: string },
    { request: string; reason: string }
  > = {
    capture(result) {
      return { request: result.request, reason: result.reason };
    },
    verify() {
      return {
        valid: false,
        reason: "Human Gateway approval is required",
      };
    },
  };
  await runPersistentAction(
    input.idempotencyKey,
    "plan.human.review",
    async () => ({
      __gateway: "human_required" as const,
      request: input.request,
      reason: input.reason,
    }),
    verifier,
    {
      maxAttempts: 1,
      initialInput: {
        request: input.request,
        reason: input.reason,
      },
      correctionPolicy: {
        decide: () => ({
          strategy: "REQUEST_HUMAN" as const,
          reason: "Human Gateway approval is required",
        }),
      },
    },
  );
  throw new CorrectionRequiredError(
    "REQUEST_HUMAN",
    "Human Gateway approval is required",
  );
}

export async function executeHumanAction(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  instruction: string;
  reason: string;
  expectedResult: string;
}): Promise<never> {
  if (!isValidPolicyGrant(input.policyGrant, "plan.human.action")) {
    throw new PolicyBypassError();
  }
  const verifier: EvidenceVerifier<
    { __gateway: "human_action"; instruction: string; reason: string; expectedResult: string },
    { instruction: string; reason: string; expectedResult: string }
  > = {
    capture(result) {
      return {
        instruction: result.instruction,
        reason: result.reason,
        expectedResult: result.expectedResult,
      };
    },
    verify() {
      return {
        valid: false,
        reason: "Human Action must be completed by the user",
      };
    },
  };
  await runPersistentAction(
    input.idempotencyKey,
    "plan.human.action",
    async () => ({
      __gateway: "human_action" as const,
      instruction: input.instruction,
      reason: input.reason,
      expectedResult: input.expectedResult,
    }),
    verifier,
    {
      maxAttempts: 1,
      initialInput: {
        instruction: input.instruction,
        reason: input.reason,
        expectedResult: input.expectedResult,
      },
      correctionPolicy: {
        decide: () => ({
          strategy: "REQUEST_HUMAN" as const,
          reason: "Human Action must be completed by the user",
        }),
      },
    },
  );
  throw new CorrectionRequiredError(
    "REQUEST_HUMAN",
    "Human Action must be completed by the user",
  );
}