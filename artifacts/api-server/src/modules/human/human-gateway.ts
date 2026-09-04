import {
  agentActions,
  agentPlanSteps,
  agentPlans,
  db,
  humanActionDecisions,
  humanActionRequests,
} from "@workspace/db";
import { and, asc, eq } from "drizzle-orm";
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

export type HumanActionRequestStatus = "WAITING" | "COMPLETED" | "CANCELLED";

const humanActionText = (value: string, field: string) => {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new HumanDecisionConflictError(`${field} must not be empty`);
  }
  if (normalized.length > 5_000) {
    throw new HumanDecisionConflictError(`${field} is too long`);
  }
  return normalized;
};

export async function createHumanActionRequest(input: {
  policyGrant: PolicyGrant;
  planId: string;
  stepId: string;
  actionId: string;
  instruction: string;
  reason: string;
  expectedResult: string;
}) {
  if (!isValidPolicyGrant(input.policyGrant, "plan.human.action")) {
    throw new HumanGatewayBypassError();
  }
  const instruction = humanActionText(input.instruction, "instruction");
  const reason = humanActionText(input.reason, "reason");
  const expectedResult = humanActionText(input.expectedResult, "expectedResult");

  const existing = await db
    .select()
    .from(humanActionRequests)
    .where(eq(humanActionRequests.actionId, input.actionId))
    .limit(1);
  if (existing[0]) return { request: existing[0], replayed: true as const };

  const [request] = await db
    .insert(humanActionRequests)
    .values({
      planId: input.planId,
      stepId: input.stepId,
      actionId: input.actionId,
      kind: "HUMAN_ACTION",
      status: "WAITING",
      instruction,
      reason,
      expectedResult,
    })
    .onConflictDoNothing({ target: humanActionRequests.actionId })
    .returning();
  if (request) return { request, replayed: false as const };

  const [winner] = await db
    .select()
    .from(humanActionRequests)
    .where(eq(humanActionRequests.actionId, input.actionId))
    .limit(1);
  if (!winner) {
    throw new HumanDecisionConflictError("Human action request was not stored");
  }
  return { request: winner, replayed: true as const };
}

export async function listPendingHumanActions() {
  return db
    .select()
    .from(humanActionRequests)
    .where(eq(humanActionRequests.status, "WAITING"))
    .orderBy(asc(humanActionRequests.createdAt));
}

export async function completeHumanAction(input: {
  policyGrant: PolicyGrant;
  requestId: string;
  idempotencyKey: string;
  result: string;
}) {
  if (!isValidPolicyGrant(input.policyGrant, "human.action.result")) {
    throw new HumanGatewayBypassError();
  }
  const result = humanActionText(input.result, "result");
  const existingCompletion = await db
    .select()
    .from(humanActionRequests)
    .where(eq(humanActionRequests.completionIdempotencyKey, input.idempotencyKey))
    .limit(1);
  if (existingCompletion[0]) {
    if (existingCompletion[0].requestId !== input.requestId) {
      throw new HumanDecisionConflictError(
        "Human action completion idempotency key is already bound to another request",
      );
    }
    return { request: existingCompletion[0], replayed: true as const };
  }

  return db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(humanActionRequests)
      .where(eq(humanActionRequests.requestId, input.requestId))
      .limit(1);
    if (!request) {
      throw new HumanDecisionConflictError("Human action request does not exist");
    }
    if (request.status === "COMPLETED") {
      throw new HumanDecisionConflictError("Human action request is already completed");
    }
    if (request.status !== "WAITING") {
      throw new HumanDecisionConflictError("Human action request is not waiting");
    }

    const completedAt = new Date();
    const [updatedRequest] = await tx
      .update(humanActionRequests)
      .set({
        status: "COMPLETED",
        result,
        completionIdempotencyKey: input.idempotencyKey,
        completedAt,
      })
      .where(
        and(
          eq(humanActionRequests.requestId, input.requestId),
          eq(humanActionRequests.status, "WAITING"),
        ),
      )
      .returning();
    if (!updatedRequest) {
      throw new HumanDecisionConflictError("Human action request changed before completion");
    }

    await tx
      .update(agentPlanSteps)
      .set({
        status: "COMPLETED",
        result: {
          kind: "human_action_result",
          requestId: input.requestId,
          result,
        },
        error: null,
        completedAt,
        updatedAt: completedAt,
      })
      .where(
        and(
          eq(agentPlanSteps.id, request.stepId),
          eq(agentPlanSteps.planId, request.planId),
          eq(agentPlanSteps.status, "WAITING_HUMAN"),
        ),
      );
    await tx
      .update(agentPlans)
      .set({
        status: "READY",
        failureInfo: null,
        updatedAt: completedAt,
      })
      .where(
        and(
          eq(agentPlans.id, request.planId),
          eq(agentPlans.status, "WAITING_HUMAN"),
        ),
      );

    return { request: updatedRequest, replayed: false as const };
  });
}