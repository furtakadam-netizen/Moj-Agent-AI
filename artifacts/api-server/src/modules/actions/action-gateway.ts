import type {
  AgentMessageResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { handleAgentMessage } from "../agent/service";
import {
  ActionInProgressError,
  runPersistentAction,
} from "../runner/persistent-runner";

export { ActionInProgressError };

export async function executeAgentMessageAction(input: {
  idempotencyKey: string;
  message: string;
  memory: MemoryContext;
}): Promise<AgentMessageResponse> {
  const run = await runPersistentAction(
    input.idempotencyKey,
    "agent.message",
    () => handleAgentMessage(input.message, input.memory),
  );

  return run.result;
}