import type {
  AgentMessageResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { handleAgentMessage } from "../agent/service";
import {
  ActionInProgressError,
  runPersistentAction,
} from "../runner/persistent-runner";
import {
  isValidPolicyGrant,
  type PolicyGrant,
} from "../policy/policy-engine";
import { agentMessageVerifier } from "../verification/agent-message-verifier";

export { ActionInProgressError };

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
    () => handleAgentMessage(input.message, input.memory),
    agentMessageVerifier,
  );

  return run.result;
}