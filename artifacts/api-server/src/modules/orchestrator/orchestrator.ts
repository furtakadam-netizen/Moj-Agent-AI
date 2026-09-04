import {
  agentActions,
  agentPlanSteps,
  agentPlans,
  PLAN_STATUS,
  PLAN_STEP_STATUS,
  PLAN_STEP_TYPE,
  db,
  type PlanStatus,
  type PlanStepStatus,
} from "@workspace/db";
import type {
  AgentMessageResponse,
  AgentTaskResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { asc, eq, inArray } from "drizzle-orm";
import {
  ActionInProgressError,
  CorrectionRequiredError,
  IdempotencyConflictError,
  PolicyBypassError,
  executePlanSynthesisAction,
  executeRegisteredToolAction,
} from "../actions/action-gateway";
import { evaluateActionPolicy } from "../policy/policy-engine";
import {
  createPlanDraft,
  resolvePlanInput,
  validatePlanDraft,
  type PlanInputExpression,
} from "./planner";
import { getRegisteredTool } from "../tools/tool-registry";
import {
  submitHumanDecision,
  type HumanDecision,
} from "../human/human-gateway";

const OWNER_SCOPE = "anonymous";

export class TaskNotFoundError extends Error {
  constructor() {
    super("Agent task not found");
    this.name = "TaskNotFoundError";
  }
}

export class TaskStateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskStateConflictError";
  }
}

type StoredPlan = typeof agentPlans.$inferSelect;
type StoredStep = typeof agentPlanSteps.$inferSelect;

const asMemoryContext = (value: unknown): MemoryContext => {
  if (!value || typeof value !== "object") {
    return {
      recentMessages: [],
      relevantNotes: [],
      preferences: [],
      projects: [],
    };
  }
  return value as MemoryContext;
};

const asObject = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function taskSnapshot(plan: StoredPlan, steps: StoredStep[]): AgentTaskResponse {
  return {
    planId: plan.id,
    status: plan.status as AgentTaskResponse["status"],
    originalRequest: plan.originalRequest,
    planVersion: plan.planVersion,
    currentStep: plan.currentStep,
    steps: steps.map((step) => ({
      id: step.id,
      sequence: step.sequence,
      toolName: step.toolName,
      status: step.status as AgentTaskResponse["steps"][number]["status"],
      attempt: step.attempt,
      result: (asObject(step.result) ?? step.result) as AgentTaskResponse["steps"][number]["result"],
      error: step.error,
      actionId: step.actionId,
      startedAt: step.startedAt,
      completedAt: step.completedAt,
    })),
    finalResult: (plan.finalResult as AgentMessageResponse | null) ?? null,
    failureInfo: (asObject(plan.failureInfo) ?? null) as AgentTaskResponse["failureInfo"],
    cancellationInfo: (asObject(plan.cancellationInfo) ??
      null) as AgentTaskResponse["cancellationInfo"],
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    completedAt: plan.completedAt,
  };
}

async function loadPlan(planId: string): Promise<{
  plan: StoredPlan;
  steps: StoredStep[];
}> {
  const [plan] = await db
    .select()
    .from(agentPlans)
    .where(eq(agentPlans.id, planId))
    .limit(1);
  if (!plan) throw new TaskNotFoundError();
  const steps = await db
    .select()
    .from(agentPlanSteps)
    .where(eq(agentPlanSteps.planId, planId))
    .orderBy(asc(agentPlanSteps.sequence));
  return { plan, steps };
}

export async function getTaskSnapshot(planId: string): Promise<AgentTaskResponse> {
  const { plan, steps } = await loadPlan(planId);
  return taskSnapshot(plan, steps);
}

export async function createTaskPlan(input: {
  message: string;
  memory: MemoryContext;
  idempotencyKey: string;
}): Promise<AgentTaskResponse> {
  const draft = createPlanDraft(input.message, input.memory);
  validatePlanDraft(draft);

  const created = await db.transaction(async (tx) => {
    const [insertedPlan] = await tx
      .insert(agentPlans)
      .values({
        idempotencyKey: input.idempotencyKey,
        ownerScope: OWNER_SCOPE,
        status: PLAN_STATUS.PLANNING,
        originalRequest: input.message,
        memoryContext: input.memory,
        planVersion: draft.version,
      })
      .onConflictDoNothing({ target: agentPlans.idempotencyKey })
      .returning();

    if (!insertedPlan) {
      const [existing] = await tx
        .select()
        .from(agentPlans)
        .where(eq(agentPlans.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (!existing) throw new Error("Could not create or load durable plan");
      const existingSteps = await tx
        .select()
        .from(agentPlanSteps)
        .where(eq(agentPlanSteps.planId, existing.id))
        .orderBy(asc(agentPlanSteps.sequence));
      return { plan: existing, steps: existingSteps, created: false };
    }

    const insertedSteps = await tx
      .insert(agentPlanSteps)
      .values(
        draft.steps.map((step) => ({
          planId: insertedPlan.id,
          sequence: step.sequence,
          stepType: step.stepType,
          toolName: step.toolName,
          input: step.input,
          dependencies: step.dependencies,
          status: PLAN_STEP_STATUS.PENDING,
        })),
      )
      .returning();
    const [readyPlan] = await tx
      .update(agentPlans)
      .set({ status: PLAN_STATUS.READY, updatedAt: new Date() })
      .where(eq(agentPlans.id, insertedPlan.id))
      .returning();
    return {
      plan: readyPlan ?? insertedPlan,
      steps: insertedSteps.sort((a, b) => a.sequence - b.sequence),
      created: true,
    };
  });

  if (created.created) return runTaskPlan(created.plan.id);
  if (
    created.plan.status === PLAN_STATUS.READY ||
    created.plan.status === PLAN_STATUS.EXECUTING ||
    created.plan.status === PLAN_STATUS.WAITING_HUMAN
  ) {
    return runTaskPlan(created.plan.id);
  }
  return taskSnapshot(created.plan, created.steps);
}

async function updatePlan(
  planId: string,
  values: Partial<typeof agentPlans.$inferInsert>,
): Promise<void> {
  await db
    .update(agentPlans)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(agentPlans.id, planId));
}

async function updateStep(
  stepId: string,
  values: Partial<typeof agentPlanSteps.$inferInsert>,
): Promise<void> {
  await db
    .update(agentPlanSteps)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(agentPlanSteps.id, stepId));
}

function dependenciesCompleted(
  step: StoredStep,
  completedSequences: Set<number>,
): boolean {
  const dependencies = Array.isArray(step.dependencies)
    ? step.dependencies.filter((value): value is number => typeof value === "number")
    : [];
  return dependencies.every((sequence) => completedSequences.has(sequence));
}

function stepInput(step: StoredStep): PlanInputExpression {
  return (step.input ?? { kind: "literal", value: null }) as PlanInputExpression;
}

async function currentActionId(idempotencyKey: string): Promise<string | null> {
  const [action] = await db
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, idempotencyKey))
    .limit(1);
  return action?.id ?? null;
}

async function persistStepFailure(
  planId: string,
  step: StoredStep,
  error: unknown,
  waitingHuman: boolean,
): Promise<void> {
  const message = error instanceof Error ? error.message : "Unknown step failure";
  const actionId = await currentActionId(`plan:${planId}:step:${step.id}`);
  await updateStep(step.id, {
    status: waitingHuman
      ? PLAN_STEP_STATUS.WAITING_HUMAN
      : PLAN_STEP_STATUS.FAILED,
    error: message,
    actionId,
  });
  await updatePlan(planId, {
    status: waitingHuman ? PLAN_STATUS.WAITING_HUMAN : PLAN_STATUS.FAILED,
    failureInfo: {
      stepId: step.id,
      sequence: step.sequence,
      toolName: step.toolName,
      message,
      correction: error instanceof CorrectionRequiredError ? error.strategy : null,
    },
  });
}

export async function runTaskPlan(planId: string): Promise<AgentTaskResponse> {
  while (true) {
    const { plan, steps } = await loadPlan(planId);
    if (
      plan.status === PLAN_STATUS.COMPLETED ||
      plan.status === PLAN_STATUS.CANCELLED ||
      plan.status === PLAN_STATUS.FAILED
    ) {
      return taskSnapshot(plan, steps);
    }

    const completedSequences = new Set(
      steps
        .filter(
          (step) =>
            step.status === PLAN_STEP_STATUS.COMPLETED ||
            step.status === PLAN_STEP_STATUS.SKIPPED,
        )
        .map((step) => step.sequence),
    );
    const next = steps.find(
      (step) =>
        step.status !== PLAN_STEP_STATUS.COMPLETED &&
        step.status !== PLAN_STEP_STATUS.SKIPPED &&
        step.status !== PLAN_STEP_STATUS.CANCELLED &&
        dependenciesCompleted(step, completedSequences),
    );

    if (!next) {
      if (completedSequences.size === steps.length) {
        await updatePlan(planId, {
          status: PLAN_STATUS.COMPLETED,
          completedAt: new Date(),
        });
        continue;
      }
      throw new TaskStateConflictError("Plan has unresolved step dependencies");
    }

    await updatePlan(planId, {
      status: PLAN_STATUS.EXECUTING,
      currentStep: next.sequence,
      failureInfo: null,
    });
    await updateStep(next.id, {
      status: PLAN_STEP_STATUS.EXECUTING,
      startedAt: next.startedAt ?? new Date(),
      error: null,
    });

    const results = new Map<number, unknown>(
      steps
        .filter((step) => step.status === PLAN_STEP_STATUS.COMPLETED)
        .map((step) => [step.sequence, step.result]),
    );
    const resolvedInput = resolvePlanInput(stepInput(next), {
      originalRequest: plan.originalRequest,
      memory: asMemoryContext(plan.memoryContext),
      results,
    });
    const actionKey = `plan:${plan.id}:step:${next.id}`;

    try {
      if (next.stepType === PLAN_STEP_TYPE.TOOL) {
        const tool = getRegisteredTool(next.toolName);
        if (!tool) throw new TaskStateConflictError(`Unknown tool: ${next.toolName}`);
        const policy = evaluateActionPolicy(tool.policyAction);
        if (policy.decision === "deny") {
          throw new PolicyBypassError();
        }
        if (policy.decision === "approval") {
          await updateStep(next.id, {
            status: PLAN_STEP_STATUS.WAITING_HUMAN,
            error: policy.reason,
          });
          await updatePlan(planId, {
            status: PLAN_STATUS.WAITING_HUMAN,
            failureInfo: { stepId: next.id, message: policy.reason },
          });
          return getTaskSnapshot(planId);
        }
        const run = await executeRegisteredToolAction({
          policyGrant: policy.grant,
          idempotencyKey: actionKey,
          planId: plan.id,
          stepId: next.id,
          tool,
          toolInput: resolvedInput,
        });
        const [action] = await db
          .select({ attempts: agentActions.attempts })
          .from(agentActions)
          .where(eq(agentActions.id, run.actionId))
          .limit(1);
        await updateStep(next.id, {
          status: PLAN_STEP_STATUS.COMPLETED,
          result: run.result,
          error: null,
          attempt: action?.attempts ?? next.attempt + 1,
          actionId: run.actionId,
          evidenceId: run.actionId,
          completedAt: new Date(),
        });
      } else {
        const policy = evaluateActionPolicy("plan.synthesis");
        if (policy.decision !== "allow") {
          throw new PolicyBypassError();
        }
        const run = await executePlanSynthesisAction({
          policyGrant: policy.grant,
          idempotencyKey: actionKey,
          context: {
            originalRequest: plan.originalRequest,
            memory: asMemoryContext(plan.memoryContext),
            stepResults: [...results.entries()].map(([sequence, result]) => ({
              sequence,
              toolName:
                steps.find((item) => item.sequence === sequence)?.toolName ??
                "unknown",
              result,
            })),
          },
        });
        const [action] = await db
          .select({ attempts: agentActions.attempts })
          .from(agentActions)
          .where(eq(agentActions.id, run.actionId))
          .limit(1);
        await updateStep(next.id, {
          status: PLAN_STEP_STATUS.COMPLETED,
          result: run.result,
          error: null,
          attempt: action?.attempts ?? next.attempt + 1,
          actionId: run.actionId,
          evidenceId: run.actionId,
          completedAt: new Date(),
        });
        await updatePlan(planId, { finalResult: run.result });
      }
    } catch (error) {
      if (error instanceof CorrectionRequiredError) {
        await persistStepFailure(
          planId,
          next,
          error,
          error.strategy === "REQUEST_HUMAN",
        );
        return getTaskSnapshot(planId);
      }
      if (
        error instanceof ActionInProgressError ||
        error instanceof IdempotencyConflictError
      ) {
        throw error;
      }
      await persistStepFailure(planId, next, error, false);
      return getTaskSnapshot(planId);
    }
  }
}

export async function recoverInFlightPlans(): Promise<{
  recovered: number;
  failed: number;
}> {
  const candidates = await db
    .select({ id: agentPlans.id })
    .from(agentPlans)
    .where(
      inArray(agentPlans.status, [
        PLAN_STATUS.READY,
        PLAN_STATUS.EXECUTING,
      ]),
    );
  let recovered = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      await runTaskPlan(candidate.id);
      recovered += 1;
    } catch (error) {
      failed += 1;
    }
  }
  return { recovered, failed };
}

export async function decideTask(input: {
  planId: string;
  decision: HumanDecision;
  idempotencyKey: string;
  ttlMs: number;
}): Promise<AgentTaskResponse> {
  const { plan, steps } = await loadPlan(input.planId);
  const waitingStep = steps.find(
    (step) => step.status === PLAN_STEP_STATUS.WAITING_HUMAN && step.actionId,
  );
  if (!waitingStep?.actionId) {
    throw new TaskStateConflictError("Task is not waiting for a Human Gateway decision");
  }

  const policy = evaluateActionPolicy("human.decision");
  if (policy.decision !== "allow") throw new PolicyBypassError();
  await submitHumanDecision({
    policyGrant: policy.grant,
    actionId: waitingStep.actionId,
    idempotencyKey: input.idempotencyKey,
    decision: input.decision,
    ttlMs: input.ttlMs,
  });

  if (input.decision === "CANCEL") {
    await updateStep(waitingStep.id, {
      status: PLAN_STEP_STATUS.CANCELLED,
      error: "Human cancelled the step",
    });
    await updatePlan(input.planId, {
      status: PLAN_STATUS.CANCELLED,
      cancellationInfo: { stepId: waitingStep.id, decision: input.decision },
    });
    return getTaskSnapshot(input.planId);
  }
  if (
    input.decision === "REJECT" ||
    input.decision === "DEFER"
  ) {
    if (input.decision === "REJECT") {
      await updateStep(waitingStep.id, {
        status: PLAN_STEP_STATUS.FAILED,
        error: "Human rejected the step",
      });
      await updatePlan(input.planId, {
        status: PLAN_STATUS.FAILED,
        failureInfo: { stepId: waitingStep.id, message: "Human rejected the step" },
      });
    }
    return getTaskSnapshot(input.planId);
  }
  return runTaskPlan(plan.id);
}