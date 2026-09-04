import { createHash } from "node:crypto";
import {
  SendAgentMessageResponse,
  type AgentMessageResponse,
} from "@workspace/api-zod";
import type { EvidenceVerifier } from "../runner/persistent-runner";

export interface AgentMessageEvidence {
  kind: "result_sha256";
  algorithm: "sha256";
  outputHash: string;
}

const digestResult = (result: AgentMessageResponse) =>
  createHash("sha256").update(JSON.stringify(result)).digest("hex");

export const agentMessageVerifier: EvidenceVerifier<
  AgentMessageResponse,
  AgentMessageEvidence
> = {
  capture(result) {
    return {
      kind: "result_sha256",
      algorithm: "sha256",
      outputHash: digestResult(result),
    };
  },
  verify(result, evidence) {
    const schemaValid = SendAgentMessageResponse.safeParse(result).success;
    const digestValid =
      evidence.kind === "result_sha256" &&
      evidence.algorithm === "sha256" &&
      evidence.outputHash === digestResult(result);

    return schemaValid && digestValid
      ? { valid: true }
      : { valid: false, reason: "Result schema or evidence digest is invalid" };
  },
};