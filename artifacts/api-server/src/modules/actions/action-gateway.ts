import type {
  AgentMessageResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { handleAgentMessage } from "../agent/service";
import {
  ActionInProgressError,
  CorrectionRequiredError,
  IdempotencyConflictError,
  runPersistentAction,
} from "../runner/persistent-runner";
import {
  isValidPolicyGrant,
  type PolicyGrant,
} from "../policy/policy-engine";
import { agentMessageVerifier } from "../verification/agent-message-verifier";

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