import {
  agentActions,
  db,
  humanActionDecisions,
} from "@workspace/db";
import { and, eq } from "drizzle-orm";
import {
  isValidPolicyGrant,
  type PolicyGrant,
} from "../policy/policy-engine";

const MIN_TTL_MS = 1;
const MAX_TTL_MS = 24 * 60 * 60_000;

export type HumanDecision =
  | "APPROVE"
  | "REJECT"
  | "APPROVE_ONCE"
  | "APPROVE_FOR_TASK"
  | "DEFER"
  | "CANCEL";

export class HumanGatewayBypassError extends Error {
  constructor() {
    super("Human Gateway requires an allow grant from Policy Engine");
    this.name = "HumanGatewayBypassError";
  }
}

export class HumanDecisionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HumanDecisionConflictError";
  }
}

const isApproval = (decision: HumanDecision) =>
  decision === "APPROVE" ||
  decision === "APPROVE_ONCE" ||
  decision === "APPROVE_FOR_TASK";

const decisionScope = (decision: HumanDecision) =>
  decision === "APPROVE_ONCE"
    ? "action_once"
    : decision === "APPROVE_FOR_TASK"
      ? "task_action"
      : "action";

const replayDecision = (
  existing: typeof humanActionDecisions.$inferSelect,
  input: {
    actionId: string;
    decision: HumanDecision;
  },
) => {
  if (
    existing.actionId !== input.actionId ||
    existing.decision !== input.decision
  ) {
    throw new HumanDecisionConflictError(
      "Human decision idempotency key is already bound to another decision",
    );
  }
  return { decision: existing, replayed: true as const };
};

export async function submitHumanDecision(input: {
  policyGrant: PolicyGrant;
  actionId: string;
  idempotencyKey: string;
  decision: HumanDecision;
  ttlMs: number;
}) {
  if (!isValidPolicyGrant(input.policyGrant, "human.decision")) {
    throw new HumanGatewayBypassError();
  }
  if (
    !Number.isInteger(input.ttlMs) ||
    input.ttlMs < MIN_TTL_MS ||
    input.ttlMs > MAX_TTL_MS
  ) {
    throw new HumanDecisionConflictError(
      `ttlMs must be between ${MIN_TTL_MS} and ${MAX_TTL_MS}`,
    );
  }

  const existing = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, input.idempotencyKey))
    .limit(1);
  if (existing[0]) {
    return replayDecision(existing[0], input);
  }

  return db.transaction(async (tx) => {
    const [action] = await tx
      .select()
      .from(agentActions)
      .where(eq(agentActions.id, input.actionId))
      .limit(1);
    if (
      !action ||
      action.status !== "failed" ||
      action.correctionStrategy !== "REQUEST_HUMAN"
    ) {
      throw new HumanDecisionConflictError(
        "Action is not awaiting a human decision",
      );
    }

    const expiresAt = new Date(Date.now() + input.ttlMs);
    const [decision] = await tx
      .insert(humanActionDecisions)
      .values({
        actionId: action.id,
        taskId: action.taskId,
        idempotencyKey: input.idempotencyKey,
        decision: input.decision,
        scope: decisionScope(input.decision),
        expiresAt,
      })
      .onConflictDoNothing({
        target: humanActionDecisions.idempotencyKey,
      })
      .returning();
    if (!decision) {
      const [winner] = await tx
        .select()
        .from(humanActionDecisions)
        .where(eq(humanActionDecisions.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (!winner) {
        throw new HumanDecisionConflictError("Decision was not stored");
      }
      return replayDecision(winner, input);
    }

    const correctionStrategy = isApproval(input.decision)
      ? "RETRY_SAME"
      : input.decision === "DEFER"
        ? "REQUEST_HUMAN"
        : "ABORT";
    const [updated] = await tx
      .update(agentActions)
      .set({
        correctionStrategy,
        humanDecision: input.decision,
        humanDecisionExpiresAt: expiresAt,
        humanDecisionConsumedAt: null,
        error:
          input.decision === "DEFER"
            ? "Human decision deferred"
            : input.decision === "REJECT"
              ? "Human rejected the action"
              : input.decision === "CANCEL"
                ? "Human cancelled the action"
                : null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentActions.id, action.id),
          eq(agentActions.taskId, action.taskId),
          eq(agentActions.status, "failed"),
          eq(agentActions.correctionStrategy, "REQUEST_HUMAN"),
        ),
      )
      .returning();
    if (!updated) {
      throw new HumanDecisionConflictError("Action changed before decision was applied");
    }

    return { decision, replayed: false };
  });
}