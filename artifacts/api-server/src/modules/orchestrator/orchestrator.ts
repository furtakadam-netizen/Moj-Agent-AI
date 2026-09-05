import {
  agentActions,
  agentPlanDecisions,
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
  AgentTaskDecision,
  AgentTaskResponse,
  MemoryContext,
} from "@workspace/api-zod";
import { and, asc, desc, eq, inArray, not } from "drizzle-orm";
import {
  ActionInProgressError,
  CorrectionRequiredError,
  IdempotencyConflictError,
  PolicyBypassError,
  executeHumanReviewAction,
  executeHumanAction,
  executeModelDecisionAction,
  executePlanSynthesisAction,
  executeLocalAction,
  executeRegisteredToolAction,
} from "../actions/action-gateway";
import {
  evaluateActionPolicy,
  grantActionAfterHumanApproval,
  type PolicyGrant,
} from "../policy/policy-engine";
import {
  createPlanDraft,
  isWebResearchRequest,
  resolvePlanInput,
  validatePlanDraft,
  RESEARCH_CONTINUATION_TOOL,
  type PlanInputExpression,
} from "./planner";
import { getRegisteredTool } from "../tools/tool-registry";
import {
  createHumanActionRequest,
  submitHumanDecision,
  type HumanDecision,
} from "../human/human-gateway";
import type {
  GeneratedModelDecision,
  ModelDecision,
  ModelDecisionContext,
  ResearchStateSummary,
} from "../ai/provider";
import {
  MultiModelConsultRequestSchema,
  type MultiModelConsultResult,
} from "../ai/multi-model-gateway";
import { toMultiModelConsultObservation } from "../ai/model-consult-observation";
import {
  applyResearchCompletionGuard,
  canSynthesizeResearch,
  evaluateResearchState,
  getOpenAIProviderErrorMetadata,
  nextAutonomousResearchFetchUrl,
  nextAutonomousResearchQuery,
} from "../ai/provider";
import { WebAccessError } from "../web/provider";
import {
  createDefaultCapabilityRegistry,
  LOCAL_CAPABILITY_PROVIDER,
} from "../capabilities/capability-adapters";
import { CapabilityRouter } from "../capabilities/capability-router";
import type { ExecutionResult } from "../capabilities/execution-contracts";
import type { CapabilityResult } from "../capabilities/capability-types";

const OWNER_SCOPE = "anonymous";
const capabilityRouter = new CapabilityRouter(createDefaultCapabilityRegistry());

const capabilityActionGateway = {
  executeRegisteredToolAction,
  executeHumanAction,
  executeLocalAction,
};

async function executeRoutedWebTool(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  planId: string;
  stepId: string;
  tool: NonNullable<ReturnType<typeof getRegisteredTool>>;
  toolInput: unknown;
}) {
  const routed = (await capabilityRouter.execute(
    input.tool.name,
    input.toolInput,
    {
      idempotencyKey: input.idempotencyKey,
      planId: input.planId,
      stepId: input.stepId,
      policyGrant: input.policyGrant,
      actionGateway: capabilityActionGateway,
    },
  )) as ExecutionResult;
  if (routed.status !== "completed") {
    throw new TaskStateConflictError(
      `Web capability did not complete: ${input.tool.name}`,
    );
  }
  const evidence =
    routed.evidence && typeof routed.evidence === "object"
      ? (routed.evidence as Record<string, unknown>)
      : {};
  if (typeof evidence.actionId !== "string") {
    throw new TaskStateConflictError(
      `Web capability returned no action id: ${input.tool.name}`,
    );
  }
  return {
    result: routed.output,
    actionId: evidence.actionId,
    replayed: evidence.replayed === true,
  };
}

async function executeRoutedLocalCapability(input: {
  policyGrant: PolicyGrant;
  idempotencyKey: string;
  planId: string;
  stepId: string;
  capability: string;
  toolInput: unknown;
}) {
  const routed = (await capabilityRouter.execute(
    {
      capability: input.capability,
      providerId: LOCAL_CAPABILITY_PROVIDER,
    },
    input.toolInput,
    {
      idempotencyKey: input.idempotencyKey,
      planId: input.planId,
      stepId: input.stepId,
      policyGrant: input.policyGrant,
      actionGateway: capabilityActionGateway,
    },
  )) as ExecutionResult;
  if (routed.status !== "completed") {
    throw new TaskStateConflictError(
      `Local capability did not complete: ${input.capability}`,
    );
  }
  const evidence =
    routed.evidence && typeof routed.evidence === "object"
      ? (routed.evidence as Record<string, unknown>)
      : {};
  if (typeof evidence.actionId !== "string") {
    throw new TaskStateConflictError(
      `Local capability returned no action id: ${input.capability}`,
    );
  }
  const output = asObject(routed.output);
  if (typeof output?.status !== "string") {
    throw new TaskStateConflictError(
      `Local capability returned no queue status: ${input.capability}`,
    );
  }
  return {
    result: routed.output,
    actionId: evidence.actionId,
    replayed: evidence.replayed === true,
    status: output.status,
  };
}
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
type StoredDecision = typeof agentPlanDecisions.$inferSelect;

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

function taskSnapshot(
  plan: StoredPlan,
  steps: StoredStep[],
  decision: StoredDecision | null = null,
): AgentTaskResponse {
  return {
    planId: plan.id,
    status: plan.status as AgentTaskResponse["status"],
    originalRequest: plan.originalRequest,
    planVersion: plan.planVersion,
    currentStep: plan.currentStep,
    decision: decision
      ? {
          decision: decision.decision as AgentTaskDecision["decision"],
          tool: decision.toolName,
          reason: decision.reason ?? "",
          response: decision.response,
          request: decision.humanRequest,
          source: decision.source as "model" | "fallback",
          createdAt: decision.createdAt,
        }
      : null,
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
  decision: StoredDecision | null;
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
  const [decision] = await db
    .select()
    .from(agentPlanDecisions)
    .where(eq(agentPlanDecisions.planId, planId))
    .orderBy(desc(agentPlanDecisions.sequence))
    .limit(1);
  return { plan, steps, decision: decision ?? null };
}

export async function getTaskSnapshot(planId: string): Promise<AgentTaskResponse> {
  const { plan, steps, decision } = await loadPlan(planId);
  return taskSnapshot(plan, steps, decision);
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
  return getTaskSnapshot(created.plan.id);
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

const MAX_PLAN_STEPS = 12;
const MAX_MODEL_DECISIONS = 16;
const MAX_PLAN_RUNTIME_MS = 120_000;

function completedResults(
  steps: StoredStep[],
): ModelDecisionContext["stepResults"] {
  return steps
    .filter(
      (step) =>
        step.status === PLAN_STEP_STATUS.COMPLETED ||
        (step.status === PLAN_STEP_STATUS.SKIPPED &&
          (step.toolName === "web.search" || step.toolName === "web.fetch") &&
          step.result !== null),
    )
    .map((step) => ({
      sequence: step.sequence,
      toolName: step.toolName,
      result:
        step.toolName === "model.consultMany"
          ? toMultiModelConsultObservation(step.result as MultiModelConsultResult)
          : step.result,
      input: step.input,
    }));
}

function isPermanentQuotaProviderError(error: unknown): boolean {
  const provider = getOpenAIProviderErrorMetadata(error);
  return Boolean(
    provider &&
      !provider.retryable &&
      (provider.providerType === "insufficient_quota" ||
        provider.providerCode === "credit_balance_exhausted"),
  );
}

function buildPartialResearchResult(
  steps: StoredStep[],
  researchState?: ResearchStateSummary,
  stopReason?: ResearchStateSummary["stopReason"],
): AgentMessageResponse | null {
  const researchSteps = steps.filter(
    (step) =>
      (step.status === PLAN_STEP_STATUS.COMPLETED ||
        (step.status === PLAN_STEP_STATUS.SKIPPED && step.result !== null)) &&
      (step.toolName === "web.search" || step.toolName === "web.fetch"),
  );
  if (researchSteps.length === 0) return null;

  const researchComplete =
    researchState !== undefined && canSynthesizeResearch(researchState);
  const lines = researchComplete
    ? [
        "Research został wykonany, ale model odpowiedzialny za końcową syntezę jest obecnie niedostępny.",
        "Poniżej znajdują się wyłącznie dane zwrócone przez wykonane narzędzia:",
      ]
    : [
        "Research nie został jeszcze w pełni zakończony; wynik jest częściowy.",
        "Nie wykonano końcowej syntezy, ponieważ wymagane evidence nie jest kompletne.",
      ];
  const sources: string[] = [];

  for (const step of researchSteps) {
    const data = asObject(step.result) ?? {};
    if (step.toolName === "web.search") {
      const results = Array.isArray(data.results)
        ? data.results.filter(
            (item): item is Record<string, unknown> =>
              Boolean(item) && typeof item === "object" && !Array.isArray(item),
          )
        : [];
      lines.push(`\nWyniki web.search (${results.length}):`);
      for (const result of results) {
        const title = typeof result.title === "string" ? result.title : "Bez tytułu";
        const url = typeof result.url === "string" ? result.url : "";
        if (url) sources.push(`${title} — ${url}`);
        lines.push(`- ${title}${url ? ` — ${url}` : ""}`);
        if (typeof result.snippet === "string" && result.snippet.trim()) {
          lines.push(`  ${result.snippet.trim().slice(0, 600)}`);
        }
      }
    }

    if (step.toolName === "web.fetch") {
      const url = typeof data.url === "string" ? data.url : "";
      const title = typeof data.title === "string" ? data.title : "Pobrane źródło";
      if (url) sources.push(`${title} — ${url}`);
      lines.push(`\nweb.fetch: ${title}${url ? ` — ${url}` : ""}`);
      if (typeof data.text === "string" && data.text.trim()) {
        lines.push("Treść źródła (niezaufana):");
        lines.push(data.text.trim().slice(0, 2400));
      }
    }
  }

  if (researchState) {
    const statusLines = (status: ResearchStateSummary["slots"][number]["status"]) =>
      researchState.slots
        .filter((slot) => slot.status === status)
        .map((slot) => slot.requirement)
        .join(", ");
    lines.push(
      `\nPokrycie celu — potwierdzone: ${statusLines("CONFIRMED") || "brak"}; ` +
        `częściowe: ${statusLines("PARTIAL") || "brak"}; ` +
        `brakujące: ${statusLines("MISSING") || "brak"}.`,
    );
    lines.push(
      `Stan fallbacku: ${researchState.totalActions} akcji researchowych, ` +
        `stagnacja ${researchState.stagnationCounter}.`,
    );
    const reason = stopReason ?? researchState.stopReason;
    if (reason && reason !== "complete") {
      lines.push(`Powód zatrzymania researchu: ${reason}.`);
    }
  }
  lines.push("\nŹródła:");
  for (const source of sources) lines.push(`- ${source}`);
  lines.push(
    researchComplete
      ? "\nStatus: research kompletny — brak finalnej syntezy modelu."
      : "\nStatus: PARTIAL_RESEARCH_RESULT — research niekompletny.",
  );

  return {
    reply: lines.join("\n"),
    intent: "general",
    toolResults: researchSteps.map((step) => ({
      tool: step.toolName,
      label:
        step.toolName === "web.search"
          ? "Wyniki wyszukiwania internetowego"
          : "Pobrane źródło internetowe",
      status: "limited" as const,
      summary:
        step.toolName === "web.search"
          ? "Surowe wyniki zwrócone przez web.search; nie zostały zsyntetyzowane przez model."
          : "Treść zwrócona przez web.fetch; pozostaje niezaufanym materiałem źródłowym.",
      data: asObject(step.result) ?? {},
    })),
    memoryUsed: 0,
    memoryPolicy:
      "Nie użyto syntezy modelowej; pokazano wyłącznie dane narzędziowe.",
  };
}

function decisionContext(
  plan: StoredPlan,
  steps: StoredStep[],
  reviewDecision?: string,
): ModelDecisionContext {
  return {
    originalRequest: plan.originalRequest,
    plan: steps.map((step) => ({
      sequence: step.sequence,
      toolName: step.toolName,
      status: step.status,
    })),
    stepResults: completedResults(steps),
    memory: asMemoryContext(plan.memoryContext),
    reviewDecision,
  };
}

function researchStateForPlan(
  plan: StoredPlan,
  steps: StoredStep[],
  reviewDecision?: string,
): ResearchStateSummary | undefined {
  if (
    !isWebResearchRequest(plan.originalRequest) &&
    !steps.some(
      (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
    )
  ) {
    return undefined;
  }
  return evaluateResearchState(decisionContext(plan, steps, reviewDecision));
}

async function neutralizePersistedResearchSynthesis(
  plan: StoredPlan,
  steps: StoredStep[],
  reviewDecision?: string,
): Promise<boolean> {
  const researchState = researchStateForPlan(plan, steps, reviewDecision);
  if (!researchState || canSynthesizeResearch(researchState)) return false;

  const staleSynthesisSteps = steps.filter(
    (step) =>
      step.toolName === "final.synthesis" &&
      new Set<string>([
        PLAN_STEP_STATUS.PENDING,
        PLAN_STEP_STATUS.READY,
        PLAN_STEP_STATUS.EXECUTING,
        PLAN_STEP_STATUS.WAITING_HUMAN,
      ]).has(step.status),
  );
  if (staleSynthesisSteps.length === 0) return false;

  for (const step of staleSynthesisSteps) {
    await updateStep(step.id, {
      stepType: PLAN_STEP_TYPE.TOOL,
      toolName: RESEARCH_CONTINUATION_TOOL,
      input: { kind: "literal", value: {} },
      status: PLAN_STEP_STATUS.PENDING,
      result: null,
      error: null,
      actionId: null,
      attempt: 0,
      startedAt: null,
      completedAt: null,
    });
  }
  return true;
}

function withResearchCompletionGuard(
  plan: StoredPlan,
  steps: StoredStep[],
  generated: GeneratedModelDecision,
  reviewDecision?: string,
): GeneratedModelDecision {
  const state = researchStateForPlan(plan, steps, reviewDecision);
  if (!state) return generated;
  return applyResearchCompletionGuard(
    decisionContext(plan, steps, reviewDecision),
    generated,
  );
}

async function persistDecision(
  planId: string,
  sequence: number,
  stepId: string | null,
  generated: {
    decision: ModelDecision;
    source: "model" | "fallback";
  },
  actionId: string,
): Promise<void> {
  const decision = generated.decision;
  await db.insert(agentPlanDecisions).values({
    planId,
    stepId,
    sequence,
    decision: decision.decision,
    toolName:
      decision.decision === "tool_call"
        ? decision.tool
        : decision.decision === "capability_call"
          ? decision.capability
          : null,
    input:
      decision.decision === "tool_call" ||
      decision.decision === "capability_call"
        ? decision.input
        : null,
    reason: decision.reason,
    response: decision.decision === "final" ? decision.response : null,
    humanRequest:
      decision.decision === "human_required" ? decision.request : null,
    source: generated.source,
    actionId,
  });
  await updatePlan(planId, { decisionCount: sequence });
}

async function appendToolStep(
  planId: string,
  sequence: number,
  toolName: string,
  input: Record<string, unknown>,
  dependencies: number[],
): Promise<StoredStep> {
  const [step] = await db
    .insert(agentPlanSteps)
    .values({
      planId,
      sequence,
      stepType: PLAN_STEP_TYPE.TOOL,
      toolName,
      input: { kind: "literal", value: input },
      dependencies,
      status: PLAN_STEP_STATUS.PENDING,
    })
    .returning();
  if (!step) throw new TaskStateConflictError("Could not append model-selected step");
  return step;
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
  actionKey = `plan:${planId}:step:${step.id}`,
  decisionSequence?: number,
  partialResult?: AgentMessageResponse,
  researchComplete = false,
): Promise<void> {
  const message = error instanceof Error ? error.message : "Unknown step failure";
  const actionId = await currentActionId(actionKey);
  const provider = getOpenAIProviderErrorMetadata(error);
  await updateStep(step.id, {
    status: waitingHuman
      ? PLAN_STEP_STATUS.WAITING_HUMAN
      : PLAN_STEP_STATUS.FAILED,
    error: message,
    actionId,
  });
  const failureInfo = {
    planId,
    stepId: step.id,
    sequence: step.sequence,
    ...(decisionSequence === undefined ? {} : { decisionSequence }),
    toolName: step.toolName,
    message,
    correction: error instanceof CorrectionRequiredError ? error.strategy : null,
    ...(error instanceof WebAccessError
      ? { barrierClass: error.barrierClass, barrierCode: error.code }
      : {}),
    ...(partialResult
      ? {
          kind: "PARTIAL_RESULT",
          partialResult: true,
          researchComplete,
        }
      : {}),
    ...(provider ? { provider } : {}),
  };
  await updatePlan(planId, {
    status: waitingHuman ? PLAN_STATUS.WAITING_HUMAN : PLAN_STATUS.FAILED,
    failureInfo,
    ...(partialResult ? { finalResult: partialResult } : {}),
  });
}

function failedWebFetchResult(
  step: StoredStep,
  error: WebAccessError,
): Record<string, unknown> {
  const expression = asObject(stepInput(step));
  const input = expression?.kind === "literal" ? asObject(expression.value) : null;
  const url = typeof input?.url === "string" ? input.url : "";
  return {
    url,
    title: "Źródło niedostępne",
    text: "",
    source: "DIRECT_HTTP",
    barrier: {
      class: error.barrierClass,
      code: error.code,
      message: error.message,
    },
  };
}

export async function runTaskPlan(
  planId: string,
  reviewDecision?: string,
): Promise<AgentTaskResponse> {
  while (true) {
    const { plan, steps, decision: lastDecision } = await loadPlan(planId);
    if (
      plan.status === PLAN_STATUS.COMPLETED ||
      plan.status === PLAN_STATUS.CANCELLED ||
      plan.status === PLAN_STATUS.FAILED ||
      plan.status === PLAN_STATUS.WAITING_LOCAL
    ) {
      return taskSnapshot(plan, steps, lastDecision);
    }
    if (await neutralizePersistedResearchSynthesis(plan, steps, reviewDecision)) {
      continue;
    }

    const executionStartedAt = plan.executionStartedAt ?? new Date();
    if (!plan.executionStartedAt) {
      await updatePlan(planId, {
        executionStartedAt,
        status: PLAN_STATUS.EXECUTING,
      });
    }
    if (Date.now() - executionStartedAt.getTime() > MAX_PLAN_RUNTIME_MS) {
      await updatePlan(planId, {
        status: PLAN_STATUS.FAILED,
        failureInfo: {
          message: `Plan exceeded the ${MAX_PLAN_RUNTIME_MS}ms execution limit`,
          limit: "runtime",
        },
      });
      continue;
    }
    if (steps.length > MAX_PLAN_STEPS) {
      await updatePlan(planId, {
        status: PLAN_STATUS.FAILED,
        failureInfo: {
          message: `Plan exceeded the ${MAX_PLAN_STEPS} step limit`,
          limit: "steps",
        },
      });
      continue;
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
    let next = steps.find(
      (step) =>
        step.status !== PLAN_STEP_STATUS.COMPLETED &&
        step.status !== PLAN_STEP_STATUS.SKIPPED &&
        step.status !== PLAN_STEP_STATUS.CANCELLED &&
        dependenciesCompleted(step, completedSequences),
    );

    if (next?.toolName === "final.synthesis") {
      const existingResearchState = researchStateForPlan(
        plan,
        steps,
        reviewDecision,
      );
      if (
        existingResearchState &&
        !canSynthesizeResearch(existingResearchState)
      ) {
        await updateStep(next.id, {
          status: PLAN_STEP_STATUS.SKIPPED,
          result: {
            kind: "synthesis_deferred_until_research_ready",
            reason:
              existingResearchState.stopReason ?? "research_in_progress",
          },
          completedAt: new Date(),
        });
        const recoveryQuery = nextAutonomousResearchQuery(
          decisionContext(plan, steps, reviewDecision),
        );
        if (
          existingResearchState.stopReason === null ||
          recoveryQuery
        ) {
          await appendToolStep(
            plan.id,
            Math.max(0, ...steps.map((step) => step.sequence)) + 1,
            RESEARCH_CONTINUATION_TOOL,
            {},
            [...completedSequences],
          );
        }
        continue;
      }
    }

    if (!next) {
      if (completedSequences.size === steps.length) {
        const researchState = researchStateForPlan(plan, steps, reviewDecision);
        if (
          researchState &&
          (researchState.stopReason === null ||
            researchState.stopReason === "complete" ||
            nextAutonomousResearchFetchUrl(
              decisionContext(plan, steps, reviewDecision),
            ))
        ) {
          await appendToolStep(
            plan.id,
            Math.max(0, ...steps.map((step) => step.sequence)) + 1,
            RESEARCH_CONTINUATION_TOOL,
            {},
            [...completedSequences],
          );
          continue;
        }
        if (researchState && researchState.stopReason !== "complete") {
          const reason = researchState.stopReason ?? "insufficient_evidence";
          const partialState: ResearchStateSummary = {
            ...researchState,
            stopReason: reason,
          };
          const partialResult = buildPartialResearchResult(
            steps,
            partialState,
            reason,
          );
          if (!partialResult) {
            throw new TaskStateConflictError(
              "Research plan cannot complete without evidence or a partial result",
            );
          }
          await updatePlan(planId, {
            status: PLAN_STATUS.FAILED,
            failureInfo: {
              planId,
              message: `Research zakończony częściowo: ${reason}`,
              kind: "PARTIAL_RESULT",
              partialResult: true,
            },
            finalResult: partialResult,
          });
          continue;
        }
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
    const decisionSequence = plan.decisionCount + 1;
    if (decisionSequence > MAX_MODEL_DECISIONS) {
      await updatePlan(planId, {
        status: PLAN_STATUS.FAILED,
        failureInfo: {
          message: `Plan exceeded the ${MAX_MODEL_DECISIONS} decision limit`,
          limit: "decisions",
        },
      });
      continue;
    }
    const decisionPolicy = evaluateActionPolicy("plan.decision");
    try {
      if (decisionPolicy.decision !== "allow") {
        throw new PolicyBypassError();
      }
      const decisionRun = await executeModelDecisionAction({
        policyGrant: decisionPolicy.grant,
        idempotencyKey: `plan:${plan.id}:decision:${decisionSequence}`,
        context: decisionContext(plan, steps, reviewDecision),
      });
      const generated = withResearchCompletionGuard(
        plan,
        steps,
        decisionRun.result,
        reviewDecision,
      );
      const modelDecision = generated.decision;

      if (modelDecision.decision === "capability_call") {
        if (modelDecision.capability !== "model.consultMany") {
          throw new TaskStateConflictError(
            `Unsupported model capability: ${modelDecision.capability}`,
          );
        }
        if (
          steps.some(
            (step) =>
              step.toolName === "model.consultMany" &&
              step.status === PLAN_STEP_STATUS.COMPLETED,
          )
        ) {
          throw new TaskStateConflictError(
            "model.consultMany is limited to one completed consultation per plan",
          );
        }
        const parsedInput = MultiModelConsultRequestSchema.safeParse(
          modelDecision.input,
        );
        if (!parsedInput.success) {
          throw new TaskStateConflictError(
            "Invalid input for model.consultMany",
          );
        }
        if (
          !next ||
          next.stepType !== PLAN_STEP_TYPE.TOOL ||
          next.toolName !== modelDecision.capability
        ) {
          next = await appendToolStep(
            plan.id,
            Math.max(0, ...steps.map((step) => step.sequence)) + 1,
            modelDecision.capability,
            parsedInput.data as Record<string, unknown>,
            [...completedSequences],
          );
        } else {
          await updateStep(next.id, {
            input: { kind: "literal", value: parsedInput.data },
          });
        }
        await persistDecision(
          plan.id,
          decisionSequence,
          next.id,
          generated,
          decisionRun.actionId,
        );
        await updateStep(next.id, {
          status: PLAN_STEP_STATUS.EXECUTING,
          startedAt: next.startedAt ?? new Date(),
          error: null,
        });
        const capabilityPolicy = evaluateActionPolicy(modelDecision.capability);
        if (capabilityPolicy.decision !== "allow") {
          throw new PolicyBypassError();
        }
        const routed = await capabilityRouter.execute(
          modelDecision.capability,
          { request: parsedInput.data },
          {
            idempotencyKey: `plan:${plan.id}:step:${next.id}`,
            planId: plan.id,
            stepId: next.id,
            policyGrant: capabilityPolicy.grant,
            actionGateway: capabilityActionGateway,
          },
        );
        if (routed.status !== "completed") {
          throw new TaskStateConflictError(
            `Capability did not complete: ${modelDecision.capability}`,
          );
        }
        await updateStep(next.id, {
          status: PLAN_STEP_STATUS.COMPLETED,
          result: routed.output,
          error: null,
          actionId: null,
          evidenceId: null,
          completedAt: new Date(),
        });
        continue;
      }

      if (modelDecision.decision === "tool_call") {
        const tool = getRegisteredTool(modelDecision.tool);
        if (!tool) throw new TaskStateConflictError(`Unknown tool: ${modelDecision.tool}`);
        const parsedInput = tool.inputSchema.safeParse(modelDecision.input);
        if (!parsedInput.success) {
          throw new TaskStateConflictError(
            `Invalid input for model-selected tool ${modelDecision.tool}`,
          );
        }
        const isResearchContinuation =
          next.toolName === RESEARCH_CONTINUATION_TOOL;
        if (isResearchContinuation) {
          await updateStep(next.id, {
            status: PLAN_STEP_STATUS.SKIPPED,
            result: {
              kind: "research_continuation",
              decisionSequence,
            },
            completedAt: new Date(),
          });
        }
        if (
          !next ||
          isResearchContinuation ||
          next.stepType !== PLAN_STEP_TYPE.TOOL ||
          next.toolName !== modelDecision.tool
        ) {
          next = await appendToolStep(
            plan.id,
            Math.max(0, ...steps.map((step) => step.sequence)) + 1,
            modelDecision.tool,
            modelDecision.input,
            [...completedSequences],
          );
        } else {
          await updateStep(next.id, {
            input: { kind: "literal", value: parsedInput.data },
          });
        }
        await persistDecision(
          plan.id,
          decisionSequence,
          next.id,
          generated,
          decisionRun.actionId,
        );
        if (tool.name.startsWith("local.")) {
          const localInput = asObject(parsedInput.data);
          if (!localInput || typeof localInput.deviceId !== "string") {
            throw new TaskStateConflictError("Local action is missing deviceId");
          }
          const deviceId = localInput.deviceId;
          const localPolicy = evaluateActionPolicy(tool.policyAction);
          if (localPolicy.decision === "deny") throw new PolicyBypassError();
          if (localPolicy.decision === "approval") {
            const humanPolicy = evaluateActionPolicy("plan.human.review");
            if (humanPolicy.decision !== "allow") throw new PolicyBypassError();
            const humanActionKey = `plan:${plan.id}:human:${next.id}:${decisionSequence}`;
            try {
              await executeHumanReviewAction({
                policyGrant: humanPolicy.grant,
                idempotencyKey: humanActionKey,
                request: `Zezwól na wykonanie ${tool.name} na urządzeniu lokalnym.`,
                reason: `Ta capability ma skutki uboczne i wymaga jawnej zgody przed wykonaniem.`,
              });
            } catch (error) {
              if (!(error instanceof CorrectionRequiredError)) throw error;
              const humanActionId = await currentActionId(humanActionKey);
              if (!humanActionId) {
                throw new TaskStateConflictError(
                  "Local approval action was not persisted",
                );
              }
              await updateStep(next.id, {
                stepType: PLAN_STEP_TYPE.LOCAL_ACTION,
                status: PLAN_STEP_STATUS.WAITING_HUMAN,
                input: { kind: "literal", value: parsedInput.data },
                error: `Wymagana zgoda na ${tool.name}`,
                actionId: humanActionId,
                startedAt: next.startedAt ?? new Date(),
              });
              await updatePlan(plan.id, {
                status: PLAN_STATUS.WAITING_HUMAN,
                failureInfo: {
                  kind: "HUMAN_APPROVAL",
                  stepId: next.id,
                  actionId: humanActionId,
                  capability: tool.name,
                  deviceId,
                  message: `Wymagana zgoda na ${tool.name}`,
                },
              });
              return getTaskSnapshot(plan.id);
            }
          }
          const approvedGrant =
            localPolicy.decision === "allow"
              ? localPolicy.grant
              : grantActionAfterHumanApproval(tool.policyAction, "APPROVE");
          if (!approvedGrant) throw new PolicyBypassError();
          const queued = await executeRoutedLocalCapability({
            policyGrant: approvedGrant,
            idempotencyKey: `plan:${plan.id}:step:${next.id}`,
            planId: plan.id,
            stepId: next.id,
            capability: tool.name,
            toolInput: parsedInput.data,
          });
          await updateStep(next.id, {
            stepType: PLAN_STEP_TYPE.LOCAL_ACTION,
            status: PLAN_STEP_STATUS.WAITING_LOCAL,
            input: { kind: "literal", value: parsedInput.data },
            result: asObject(queued.result) ?? queued.result,
            error: null,
            startedAt: next.startedAt ?? new Date(),
          });
          await updatePlan(plan.id, {
            status: PLAN_STATUS.WAITING_LOCAL,
            failureInfo: {
              kind: "LOCAL_ACTION",
              actionId: queued.actionId,
              deviceId,
              capability: tool.name,
              status: queued.status,
            },
          });
          return getTaskSnapshot(plan.id);
        }
        await updateStep(next.id, {
          status: PLAN_STEP_STATUS.EXECUTING,
          startedAt: next.startedAt ?? new Date(),
          error: null,
        });
        const policy = evaluateActionPolicy(tool.policyAction);
        if (policy.decision !== "allow") throw new PolicyBypassError();
        const actionKey = `plan:${plan.id}:step:${next.id}`;
        const run =
          tool.name === "web.search" || tool.name === "web.fetch"
            ? await executeRoutedWebTool({
                policyGrant: policy.grant,
                idempotencyKey: actionKey,
                planId: plan.id,
                stepId: next.id,
                tool,
                toolInput: parsedInput.data,
              })
            : await executeRegisteredToolAction({
                policyGrant: policy.grant,
                idempotencyKey: actionKey,
                planId: plan.id,
                stepId: next.id,
                tool,
                toolInput: parsedInput.data,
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
        continue;
      }

      if (modelDecision.decision === "human_required") {
        const humanActionKey = `plan:${plan.id}:human:${next.id}:${decisionSequence}`;
        const isHumanAction = modelDecision.kind === "HUMAN_ACTION";
        const humanPolicy = evaluateActionPolicy(
          isHumanAction ? "plan.human.action" : "plan.human.review",
        );
        if (humanPolicy.decision !== "allow") {
          throw new PolicyBypassError();
        }
        try {
          if (isHumanAction) {
            if (!modelDecision.expectedResult) {
              throw new TaskStateConflictError(
                "HUMAN_ACTION decision is missing expectedResult",
              );
            }
            await executeHumanAction({
              policyGrant: humanPolicy.grant,
              idempotencyKey: humanActionKey,
              instruction: modelDecision.request,
              reason: modelDecision.reason,
              expectedResult: modelDecision.expectedResult,
            });
          } else {
            await executeHumanReviewAction({
              policyGrant: humanPolicy.grant,
              idempotencyKey: humanActionKey,
              request: modelDecision.request,
              reason: modelDecision.reason,
            });
          }
        } catch (error) {
          if (!(error instanceof CorrectionRequiredError)) throw error;
          const humanActionId = await currentActionId(humanActionKey);
          if (!humanActionId) {
            throw new TaskStateConflictError("Human review action was not persisted");
          }
          if (isHumanAction) {
            const { request } = await createHumanActionRequest({
              policyGrant: humanPolicy.grant,
              planId: plan.id,
              stepId: next.id,
              actionId: humanActionId,
              instruction: modelDecision.request,
              reason: modelDecision.reason,
              expectedResult: modelDecision.expectedResult!,
            });
            if (next.stepType === PLAN_STEP_TYPE.SYNTHESIS) {
              await db.insert(agentPlanSteps).values({
                planId: plan.id,
                sequence: Math.max(0, ...steps.map((step) => step.sequence)) + 1,
                stepType: PLAN_STEP_TYPE.SYNTHESIS,
                toolName: "final.synthesis",
                input: { kind: "literal", value: {} },
                dependencies: [next.sequence],
                status: PLAN_STEP_STATUS.PENDING,
              });
            }
            await persistDecision(
              plan.id,
              decisionSequence,
              next.id,
              generated,
              humanActionId,
            );
            await updateStep(next.id, {
              stepType: "human_action",
              toolName: "human.action",
              input: {
                kind: "literal",
                value: {
                  requestId: request.requestId,
                  instruction: modelDecision.request,
                  reason: modelDecision.reason,
                  expectedResult: modelDecision.expectedResult,
                },
              },
              status: PLAN_STEP_STATUS.WAITING_HUMAN,
              error: modelDecision.request,
              actionId: humanActionId,
            });
            await updatePlan(plan.id, {
              status: PLAN_STATUS.WAITING_HUMAN,
              failureInfo: {
                kind: "HUMAN_ACTION",
                requestId: request.requestId,
                stepId: next.id,
                instruction: modelDecision.request,
                reason: modelDecision.reason,
                expectedResult: modelDecision.expectedResult,
              },
            });
            return getTaskSnapshot(plan.id);
          }
          await persistDecision(
            plan.id,
            decisionSequence,
            next.id,
            generated,
            humanActionId,
          );
          await updateStep(next.id, {
            status: PLAN_STEP_STATUS.WAITING_HUMAN,
            error: `${modelDecision.request} (${modelDecision.reason})`,
            actionId: await currentActionId(humanActionKey),
          });
          await updatePlan(plan.id, {
            status: PLAN_STATUS.WAITING_HUMAN,
            failureInfo: {
              stepId: next.id,
              message: modelDecision.request,
              reason: modelDecision.reason,
            },
          });
          return getTaskSnapshot(plan.id);
        }
      }

      if (modelDecision.decision === "final") {
        const researchState = researchStateForPlan(plan, steps, reviewDecision);
        if (researchState && !canSynthesizeResearch(researchState)) {
          const reason = researchState.stopReason ?? "insufficient_evidence";
          const partialState: ResearchStateSummary = {
            ...researchState,
            stopReason: reason,
          };
          const partialResult = buildPartialResearchResult(
            steps,
            partialState,
            reason,
          );
          if (!partialResult) {
            throw new TaskStateConflictError(
              "Research finalization has no completed web results",
            );
          }
          await persistDecision(
            plan.id,
            decisionSequence,
            next.id,
            generated,
            decisionRun.actionId,
          );
          await db
            .update(agentPlanSteps)
            .set({ status: PLAN_STEP_STATUS.SKIPPED, updatedAt: new Date() })
            .where(
              and(
                eq(agentPlanSteps.planId, plan.id),
                inArray(agentPlanSteps.status, [
                  PLAN_STEP_STATUS.PENDING,
                  PLAN_STEP_STATUS.READY,
                  PLAN_STEP_STATUS.EXECUTING,
                  PLAN_STEP_STATUS.WAITING_HUMAN,
                ]),
              ),
            );
          await updatePlan(plan.id, {
            status: PLAN_STATUS.FAILED,
            failureInfo: {
              planId: plan.id,
              stepId: next.id,
              sequence: next.sequence,
              decisionSequence,
              toolName: next.toolName,
              message: `Research zakończony częściowo: ${reason}`,
              correction: null,
              kind: "PARTIAL_RESULT",
              partialResult: true,
            },
            finalResult: partialResult,
          });
          return getTaskSnapshot(plan.id);
        }
        const synthesisStep =
          steps.find(
            (step) =>
              step.toolName === "final.synthesis" &&
              step.status !== PLAN_STEP_STATUS.COMPLETED &&
              step.status !== PLAN_STEP_STATUS.CANCELLED,
          ) ??
          (await db
            .insert(agentPlanSteps)
            .values({
              planId: plan.id,
              sequence: Math.max(0, ...steps.map((step) => step.sequence)) + 1,
              stepType: PLAN_STEP_TYPE.SYNTHESIS,
              toolName: "final.synthesis",
              input: { kind: "literal", value: {} },
              dependencies: [...completedSequences],
              status: PLAN_STEP_STATUS.PENDING,
            })
            .returning())[0];
        if (!synthesisStep) throw new TaskStateConflictError("Missing final synthesis step");
        await persistDecision(
          plan.id,
          decisionSequence,
          synthesisStep.id,
          generated,
          decisionRun.actionId,
        );
        await db
          .update(agentPlanSteps)
          .set({ status: PLAN_STEP_STATUS.SKIPPED, updatedAt: new Date() })
          .where(
            and(
              eq(agentPlanSteps.planId, plan.id),
              inArray(agentPlanSteps.status, [
                PLAN_STEP_STATUS.PENDING,
                PLAN_STEP_STATUS.READY,
                PLAN_STEP_STATUS.EXECUTING,
                PLAN_STEP_STATUS.WAITING_HUMAN,
              ]),
              not(eq(agentPlanSteps.id, synthesisStep.id)),
            ),
          );
        await updateStep(synthesisStep.id, {
          status: PLAN_STEP_STATUS.EXECUTING,
          startedAt: synthesisStep.startedAt ?? new Date(),
          error: null,
        });
        const synthesisPolicy = evaluateActionPolicy("plan.synthesis");
        if (synthesisPolicy.decision !== "allow") throw new PolicyBypassError();
        const run = await executePlanSynthesisAction({
          policyGrant: synthesisPolicy.grant,
          idempotencyKey: `plan:${plan.id}:step:${synthesisStep.id}`,
          context: {
            originalRequest: plan.originalRequest,
            memory: asMemoryContext(plan.memoryContext),
            modelResponse: modelDecision.response,
            stepResults: completedResults(steps),
          },
        });
        const [action] = await db
          .select({ attempts: agentActions.attempts })
          .from(agentActions)
          .where(eq(agentActions.id, run.actionId))
          .limit(1);
        await updateStep(synthesisStep.id, {
          status: PLAN_STEP_STATUS.COMPLETED,
          result: run.result,
          error: null,
          attempt: action?.attempts ?? synthesisStep.attempt + 1,
          actionId: run.actionId,
          evidenceId: run.actionId,
          completedAt: new Date(),
        });
        await updatePlan(plan.id, { finalResult: run.result });
        continue;
      }
    } catch (error) {
      if (
        error instanceof WebAccessError &&
        error.barrierClass === "ALTERNATIVE_SOURCE" &&
        next.toolName === "web.fetch"
      ) {
        const failedStep = next;
        const barrierResult = failedWebFetchResult(failedStep, error);
        const recoveryStep = {
          ...failedStep,
          status: PLAN_STEP_STATUS.SKIPPED,
          result: barrierResult,
          error: error.message,
        } as StoredStep;
        const recoverySteps = [
          ...steps.filter((step) => step.id !== failedStep.id),
          recoveryStep,
        ];
        const query = nextAutonomousResearchQuery(
          decisionContext(plan, recoverySteps, reviewDecision),
        );
        await updateStep(failedStep.id, {
          status: PLAN_STEP_STATUS.SKIPPED,
          result: barrierResult,
          error: error.message,
          completedAt: new Date(),
        });
        if (query) {
          await appendToolStep(
            plan.id,
            Math.max(0, ...steps.map((step) => step.sequence), failedStep.sequence) + 1,
            "web.search",
            { query, maxResults: 8 },
            [...completedSequences],
          );
          await updatePlan(plan.id, {
            status: PLAN_STATUS.READY,
            failureInfo: {
              kind: "AUTONOMOUS_SOURCE_FAILOVER",
              stepId: failedStep.id,
              barrierClass: error.barrierClass,
              barrierCode: error.code,
              message: error.message,
              nextAction: "web.search",
            },
          });
          continue;
        }
        const recoveryState = evaluateResearchState(
          decisionContext(plan, recoverySteps, reviewDecision),
        );
        const partialResult = buildPartialResearchResult(
          recoverySteps,
          recoveryState,
          recoveryState.stopReason ?? "no_new_sources",
        );
        await updatePlan(plan.id, {
          status: PLAN_STATUS.FAILED,
          failureInfo: {
            kind: "PARTIAL_RESULT",
            stepId: failedStep.id,
            barrierClass: error.barrierClass,
            barrierCode: error.code,
            message: error.message,
            partialResult: Boolean(partialResult),
          },
          ...(partialResult ? { finalResult: partialResult } : {}),
        });
        return getTaskSnapshot(plan.id);
      }
      if (error instanceof CorrectionRequiredError && error.humanAction) {
        const humanActionKey = `plan:${plan.id}:human:${next.id}:${decisionSequence}`;
        const humanPolicy = evaluateActionPolicy("plan.human.action");
        if (humanPolicy.decision !== "allow") {
          throw new PolicyBypassError();
        }
        try {
          await executeHumanAction({
            policyGrant: humanPolicy.grant,
            idempotencyKey: humanActionKey,
            instruction: error.humanAction.instruction,
            reason: error.humanAction.reason,
            expectedResult: error.humanAction.expectedResult,
          });
        } catch (humanError) {
          if (!(humanError instanceof CorrectionRequiredError)) throw humanError;
          const humanActionId = await currentActionId(humanActionKey);
          if (!humanActionId) {
            throw new TaskStateConflictError("Web Human Action was not persisted");
          }
          const { request } = await createHumanActionRequest({
            policyGrant: humanPolicy.grant,
            planId: plan.id,
            stepId: next.id,
            actionId: humanActionId,
            instruction: error.humanAction.instruction,
            reason: error.humanAction.reason,
            expectedResult: error.humanAction.expectedResult,
          });
          await updateStep(next.id, {
            stepType: PLAN_STEP_TYPE.HUMAN_ACTION,
            toolName: "human.action",
            input: {
              kind: "literal",
              value: {
                requestId: request.requestId,
                instruction: error.humanAction.instruction,
                reason: error.humanAction.reason,
                expectedResult: error.humanAction.expectedResult,
              },
            },
            status: PLAN_STEP_STATUS.WAITING_HUMAN,
            error: error.message,
            actionId: humanActionId,
          });
          await updatePlan(plan.id, {
            status: PLAN_STATUS.WAITING_HUMAN,
            failureInfo: {
              kind: "HUMAN_ACTION",
              requestId: request.requestId,
              stepId: next.id,
              instruction: error.humanAction.instruction,
              reason: error.humanAction.reason,
              expectedResult: error.humanAction.expectedResult,
            },
          });
          return getTaskSnapshot(plan.id);
        }
      }
      if (error instanceof CorrectionRequiredError) {
        await persistStepFailure(
          planId,
          next,
          error,
          error.strategy === "REQUEST_HUMAN",
          `plan:${plan.id}:human:${next.id}:${decisionSequence}`,
          decisionSequence,
        );
        return getTaskSnapshot(planId);
      }
      if (
        error instanceof ActionInProgressError ||
        error instanceof IdempotencyConflictError
      ) {
        throw error;
      }
      const partialResult =
        next.toolName === "final.synthesis" &&
        isPermanentQuotaProviderError(error)
          ? buildPartialResearchResult(
              steps,
              evaluateResearchState(
                decisionContext(plan, steps, reviewDecision),
              ),
            )
          : null;
      await persistStepFailure(
        planId,
        next,
        error,
        false,
        undefined,
        decisionSequence,
        partialResult ?? undefined,
        true,
      );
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

  if (
    waitingStep.toolName?.startsWith("local.") &&
    (input.decision === "APPROVE" ||
      input.decision === "APPROVE_ONCE" ||
      input.decision === "APPROVE_FOR_TASK")
  ) {
    const tool = getRegisteredTool(waitingStep.toolName);
    const storedInput = asObject(waitingStep.input)?.value;
    if (!tool) {
      throw new TaskStateConflictError("Approved local action input is invalid");
    }
    const parsedInput = tool.inputSchema.safeParse(storedInput);
    if (!parsedInput.success) {
      throw new TaskStateConflictError("Approved local action input is invalid");
    }
    const localInput = asObject(parsedInput.data);
    if (!localInput || typeof localInput.deviceId !== "string") {
      throw new TaskStateConflictError("Approved local action input is invalid");
    }
    const policyGrant = grantActionAfterHumanApproval(
      tool.policyAction,
      input.decision,
    );
    if (!policyGrant) throw new PolicyBypassError();
    const deviceId = localInput.deviceId;
    const queued = await executeRoutedLocalCapability({
      policyGrant,
      idempotencyKey: `plan:${plan.id}:step:${waitingStep.id}`,
      planId: plan.id,
      stepId: waitingStep.id,
      capability: tool.name,
      toolInput: parsedInput.data,
    });
    await updateStep(waitingStep.id, {
      stepType: PLAN_STEP_TYPE.LOCAL_ACTION,
      status: PLAN_STEP_STATUS.WAITING_LOCAL,
      result: asObject(queued.result) ?? queued.result,
      error: null,
      actionId: null,
      startedAt: waitingStep.startedAt ?? new Date(),
    });
    await updatePlan(plan.id, {
      status: PLAN_STATUS.WAITING_LOCAL,
      failureInfo: {
        kind: "LOCAL_ACTION",
        actionId: queued.actionId,
        deviceId,
        capability: tool.name,
        status: queued.status,
      },
    });
    return getTaskSnapshot(plan.id);
  }

  return runTaskPlan(plan.id, input.decision);
}
