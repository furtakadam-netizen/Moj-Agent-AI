import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, test as nodeTest, type TestContext } from "node:test";
import {
  agentActions,
  agentPlanDecisions,
  agentPlanSteps,
  agentPlans,
  agentTasks,
  db,
  humanActionRequests,
} from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import type { MemoryContext } from "@workspace/api-zod";
import {
  CorrectionRequiredError,
  executeRegisteredToolAction,
  PolicyBypassError,
} from "../actions/action-gateway";
import {
  completeHumanAction,
  listPendingHumanActions,
  submitHumanDecision,
} from "../human/human-gateway";
import { evaluateActionPolicy } from "../policy/policy-engine";
import {
  createPlanDraft,
  resolvePlanInput,
  validatePlanDraft,
} from "./planner";
import {
  createTaskPlan,
  getTaskSnapshot,
  recoverInFlightPlans,
} from "./orchestrator";
import {
  generateTaskSynthesis,
  parseModelDecision,
  setModelDecisionProviderForTests,
  withModelDecisionProviderForTests,
} from "../ai/provider";
import {
  getRegisteredTool,
  listRegisteredTools,
  registerToolForTests,
  type RegisteredTool,
  type RuntimeSchema,
} from "../tools/tool-registry";

let testQueue = Promise.resolve();
const test = (
  name: string,
  callback: (context: TestContext) => void | Promise<void>,
) =>
  nodeTest(name, async (context) => {
    const previous = testQueue;
    let release!: () => void;
    testQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await withModelDecisionProviderForTests(() => callback(context));
    } finally {
      release();
    }
  });

const memory: MemoryContext = {
  recentMessages: [],
  relevantNotes: ["Preferuję krótkie podsumowania"],
  preferences: ["Język: polski"],
  projects: [],
};
const planKeys: string[] = [];
const actionKeys: string[] = [];
const unregister: Array<() => void> = [];

const textSchema = (
  valid: (value: unknown) => value is { value: string },
): RuntimeSchema<{ value: string }> => ({
  parse(value) {
    if (!valid(value)) throw new Error("invalid value");
    return value;
  },
  safeParse(value) {
    return valid(value)
      ? { success: true, data: value }
      : { success: false, error: new Error("invalid value") };
  },
});

const isTextValue = (value: unknown): value is { value: string } =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { value?: unknown }).value === "string";

function testTool(
  name: string,
  execute: RegisteredTool<unknown, unknown>["execute"],
  options: Pick<RegisteredTool<unknown, unknown>, "requiresHumanGateway" | "retryableOnVerificationFailure"> = {
    requiresHumanGateway: false,
  },
): RegisteredTool<unknown, unknown> {
  return {
    name,
    description: "Test tool",
    inputSchema: textSchema(isTextValue),
    outputSchema: textSchema(isTextValue),
    policyAction: "agent.message",
    ...options,
    execute,
  };
}

after(async () => {
  for (const remove of unregister) remove();
  if (planKeys.length > 0) {
    await db
      .delete(agentPlans)
      .where(inArray(agentPlans.idempotencyKey, planKeys));
  }
  if (actionKeys.length > 0) {
    await db
      .delete(agentActions)
      .where(inArray(agentActions.idempotencyKey, actionKeys));
    await db
      .delete(agentTasks)
      .where(inArray(agentTasks.idempotencyKey, actionKeys));
  }
});

after(() => {
  setModelDecisionProviderForTests(undefined);
});

afterEach(() => {
  setModelDecisionProviderForTests(undefined);
});

test("planner persists and executes a two-step flight workflow", async () => {
  const key = `orchestrator-${randomUUID()}`;
  planKeys.push(key);
  const result = await createTaskPlan({
    message:
      "Znajdź mi najlepszy lot z Warszawy do Barcelony 18 września 2026 dla 2 osób i podsumuj najlepsze opcje.",
    memory,
    idempotencyKey: key,
  });

  assert.equal(result.status, "COMPLETED");
  assert.equal(result.steps.length, 3);
  assert.deepEqual(
    result.steps.map((step) => [step.sequence, step.toolName, step.status]),
    [
      [1, "flights.search", "COMPLETED"],
      [2, "research.continue", "SKIPPED"],
      [3, "final.synthesis", "COMPLETED"],
    ],
  );
  assert.equal(result.steps[0]?.toolName, "flights.search");
  assert.equal(result.steps[2]?.toolName, "final.synthesis");
  assert.ok(result.steps[0]?.result);
  assert.equal(result.finalResult?.toolResults[0]?.tool, "flights.search");

  const [storedPlan] = await db
    .select()
    .from(agentPlans)
    .where(eq(agentPlans.idempotencyKey, key));
  assert.ok(storedPlan);
  for (const step of result.steps) {
    actionKeys.push(`plan:${result.planId}:step:${step.id}`);
  }
  const storedSteps = await db
    .select()
    .from(agentPlanSteps)
    .where(eq(agentPlanSteps.planId, storedPlan.id));
  assert.equal(storedSteps.length, 3);
  assert.ok(
    storedSteps
      .filter((step) => step.status !== "SKIPPED")
      .every((step) => step.actionId),
  );
});

test("idempotent plan replay does not execute completed steps again", async () => {
  const key = `orchestrator-replay-${randomUUID()}`;
  planKeys.push(key);
  const input = {
    message: "Znajdź lot WAW-BCN 18.09.2026 dla 2 osób.",
    memory,
    idempotencyKey: key,
  };
  const first = await createTaskPlan(input);
  for (const step of first.steps) {
    actionKeys.push(`plan:${first.planId}:step:${step.id}`);
  }
  const actionIds = first.steps.flatMap((step) =>
    step.actionId ? [step.actionId] : [],
  );
  const actionsBefore = await db
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(inArray(agentActions.id, actionIds));
  const second = await createTaskPlan(input);
  const actionsAfter = await db
    .select({ id: agentActions.id })
    .from(agentActions)
    .where(inArray(agentActions.id, actionIds));

  assert.equal(second.planId, first.planId);
  assert.equal(second.status, "COMPLETED");
  assert.deepEqual(
    second.steps.map((step) => step.status),
    first.steps.map((step) => step.status),
  );
  assert.equal(actionsAfter.length, actionsBefore.length);
});

test("step references resolve structured previous results instead of strings", () => {
  const resolved = resolvePlanInput(
    {
      request: { kind: "user_request" },
      offers: { kind: "step_result", sequence: 1, path: "offers" },
    },
    {
      originalRequest: "Znajdź lot",
      memory,
      results: new Map([[1, { offers: [{ id: "offer-1" }] }]]),
    },
  );
  assert.deepEqual(resolved, {
    request: "Znajdź lot",
    offers: [{ id: "offer-1" }],
  });
});

test("planner rejects unknown tools and invalid registered tool input", async () => {
  const draft = createPlanDraft("Znajdź lot WAW-BCN 18.09.2026", memory);
  const unknown = {
    ...draft,
    steps: draft.steps.map((step, index) =>
      index === 0 ? { ...step, toolName: "unknown.tool" } : step,
    ),
  };
  assert.throws(() => validatePlanDraft(unknown), /Unknown tool/);

  const key = `orchestrator-invalid-${randomUUID()}`;
  actionKeys.push(key);
  const policy = evaluateActionPolicy("flights.search");
  assert.equal(policy.decision, "allow");
  if (policy.decision !== "allow") throw new Error("flight policy denied");
  await assert.rejects(
    executeRegisteredToolAction({
      policyGrant: policy.grant,
      idempotencyKey: key,
      planId: randomUUID(),
      stepId: randomUUID(),
      tool: (await import("../tools/tool-registry")).getRegisteredTool("flights.search")!,
      toolInput: { origin: "WA", destination: "BCN", departureDate: "2026-09-18", adults: 2 },
    }),
  );
  const actions = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(actions.length, 0);
});

test("registered tool retry uses the persistent runner", async () => {
  let calls = 0;
  const key = `orchestrator-retry-${randomUUID()}`;
  actionKeys.push(key);
  const tool = testTool(
    `test.retry.${randomUUID()}`,
    async () => {
      calls += 1;
      return calls === 1 ? { broken: true } : { value: "ok" };
    },
    { requiresHumanGateway: false, retryableOnVerificationFailure: true },
  );
  unregister.push(registerToolForTests(tool));
  const policy = evaluateActionPolicy("agent.message");
  assert.equal(policy.decision, "allow");
  if (policy.decision !== "allow") throw new Error("test policy denied");
  const run = await executeRegisteredToolAction({
    policyGrant: policy.grant,
    idempotencyKey: key,
    planId: randomUUID(),
    stepId: randomUUID(),
    tool,
    toolInput: { value: "input" },
  });
  assert.deepEqual(run.result, { value: "ok" });
  assert.equal(calls, 2);
});

test("failed tool remains explicit and forged gateway grants cannot execute", async () => {
  const key = `orchestrator-failure-${randomUUID()}`;
  actionKeys.push(key);
  const tool = testTool(`test.failure.${randomUUID()}`, async () => ({ broken: true }));
  unregister.push(registerToolForTests(tool));
  await assert.rejects(
    executeRegisteredToolAction({
      policyGrant: { actionName: "agent.message" },
      idempotencyKey: key,
      planId: randomUUID(),
      stepId: randomUUID(),
      tool,
      toolInput: { value: "input" },
    }),
    PolicyBypassError,
  );
  const policy = evaluateActionPolicy("agent.message");
  assert.equal(policy.decision, "allow");
  if (policy.decision !== "allow") throw new Error("test policy denied");
  await assert.rejects(
    executeRegisteredToolAction({
      policyGrant: policy.grant,
      idempotencyKey: key,
      planId: randomUUID(),
      stepId: randomUUID(),
      tool,
      toolInput: { value: "input" },
    }),
    CorrectionRequiredError,
  );
});

test("WAITING_HUMAN resumes the same registered Action after approval", async () => {
  let executions = 0;
  const key = `orchestrator-human-${randomUUID()}`;
  actionKeys.push(key);
  const tool = testTool(
    `test.human.${randomUUID()}`,
    async () => {
      executions += 1;
      return { value: "approved-result" };
    },
    { requiresHumanGateway: true },
  );
  unregister.push(registerToolForTests(tool));
  const policy = evaluateActionPolicy("agent.message");
  assert.equal(policy.decision, "allow");
  if (policy.decision !== "allow") throw new Error("test policy denied");

  await assert.rejects(
    executeRegisteredToolAction({
      policyGrant: policy.grant,
      idempotencyKey: key,
      planId: randomUUID(),
      stepId: randomUUID(),
      tool,
      toolInput: { value: "input" },
    }),
    (error: unknown) =>
      error instanceof CorrectionRequiredError &&
      error.strategy === "REQUEST_HUMAN",
  );
  assert.equal(executions, 0);
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  const humanPolicy = evaluateActionPolicy("human.decision");
  assert.equal(humanPolicy.decision, "allow");
  if (humanPolicy.decision !== "allow") throw new Error("human policy denied");
  await submitHumanDecision({
    policyGrant: humanPolicy.grant,
    actionId: action.id,
    idempotencyKey: `decision-${randomUUID()}`,
    decision: "APPROVE",
    ttlMs: 60_000,
  });
  const resumed = await executeRegisteredToolAction({
    policyGrant: policy.grant,
    idempotencyKey: key,
    planId: randomUUID(),
    stepId: randomUUID(),
    tool,
    toolInput: { value: "input" },
  });
  assert.deepEqual(resumed.result, { value: "approved-result" });
  assert.equal(executions, 1);
});

test("startup recovery resumes a persisted READY plan", async () => {
  const key = `orchestrator-recovery-${randomUUID()}`;
  planKeys.push(key);
  const [plan] = await db
    .insert(agentPlans)
    .values({
      idempotencyKey: key,
      status: "READY",
      originalRequest: "Podsumuj gotowe dane",
      memoryContext: memory,
      planVersion: 1,
    })
    .returning();
  assert.ok(plan);
  const [step] = await db
    .insert(agentPlanSteps)
    .values({
      planId: plan.id,
      sequence: 1,
      stepType: "synthesis",
      toolName: "final.synthesis",
      input: {
        request: { kind: "user_request" },
        memory: { kind: "memory_context" },
        results: [],
      },
      dependencies: [],
      status: "PENDING",
    })
    .returning();
  assert.ok(step);
  actionKeys.push(`plan:${plan.id}:step:${step.id}`);

  const summary = await recoverInFlightPlans();
  const recovered = await getTaskSnapshot(plan.id);
  assert.ok(summary.recovered >= 1);
  assert.equal(recovered.status, "COMPLETED");
  assert.equal(recovered.steps[0]?.status, "COMPLETED");
});

test("persisted pre-gate synthesis is neutralized during incomplete research", async () => {
  const key = `orchestrator-stale-synthesis-${randomUUID()}`;
  planKeys.push(key);
  const [plan] = await db
    .insert(agentPlans)
    .values({
      idempotencyKey: key,
      status: "READY",
      originalRequest:
        "Znajdź aktualne ceny i dostępność telefonu Samsung w Polsce i Holandii oraz podaj specyfikację.",
      memoryContext: memory,
      planVersion: 1,
    })
    .returning();
  assert.ok(plan);
  await db.insert(agentPlanSteps).values([
    {
      planId: plan.id,
      sequence: 1,
      stepType: "tool",
      toolName: "web.search",
      input: {
        kind: "literal",
        value: { query: "Samsung phone price Poland Netherlands", maxResults: 8 },
      },
      dependencies: [],
      status: "COMPLETED",
      result: {
        query: "Samsung phone price Poland Netherlands",
        results: [
          {
            title: "Samsung Galaxy",
            url: "https://example.test/samsung",
            snippet: "Samsung phone information.",
          },
        ],
        source: "BING_RSS",
      },
    },
    {
      planId: plan.id,
      sequence: 2,
      stepType: "synthesis",
      toolName: "final.synthesis",
      input: {
        request: { kind: "user_request" },
        memory: { kind: "memory_context" },
        results: [{ kind: "step_result", sequence: 1 }],
      },
      dependencies: [1],
      status: "PENDING",
    },
  ]);

  setModelDecisionProviderForTests(() => {
    throw new Error("429 insufficient_quota / credit_balance_exhausted");
  });
  const recovery = await recoverInFlightPlans();
  const recovered = await getTaskSnapshot(plan.id);
  actionKeys.push(`plan:${plan.id}:decision:1`);
  for (const step of recovered.steps) {
    actionKeys.push(`plan:${plan.id}:step:${step.id}`);
  }

  assert.ok(recovery.recovered >= 1);
  assert.equal(recovered.status, "FAILED");
  assert.equal(
    recovered.steps.some((step) => step.toolName === "final.synthesis"),
    false,
  );
  assert.equal(recovered.steps[1]?.toolName, "research.continue");
  assert.equal(recovered.steps[1]?.status, "FAILED");
  assert.notEqual(recovered.failureInfo?.kind, "PARTIAL_RESULT");
  assert.equal(recovered.finalResult, null);

  const partial = await generateTaskSynthesis({
    originalRequest: plan.originalRequest,
    memory,
    stepResults: [
      {
        sequence: 1,
        toolName: "web.search",
        result: {
          query: "Samsung phone price Poland Netherlands",
          results: [],
          source: "BING_RSS",
        },
      },
    ],
  });
  assert.match(partial.reply, /^PARTIAL_RESEARCH_RESULT/);
  assert.doesNotMatch(partial.reply, /Research został wykonany/);
});

test("model decision loop selects a tool, observes its result, then finalizes", async () => {
  const key = `orchestrator-model-${randomUUID()}`;
  planKeys.push(key);
  let calls = 0;
  setModelDecisionProviderForTests((context) => {
    calls += 1;
    if (context.stepResults.length === 0) {
      return parseModelDecision({
        decision: "tool_call",
        tool: "flights.search",
        input: {
          origin: "WAW",
          destination: "BCN",
          departureDate: "2026-09-18",
          adults: 2,
        },
        reason: "Potrzebuję ofert do porównania.",
        next: "continue",
      });
    }
    return parseModelDecision({
      decision: "final",
      response: "Mam wystarczające dane do krótkiego porównania.",
      reason: "Wynik wyszukiwania zawiera oferty.",
      next: "stop",
    });
  });
  const result = await createTaskPlan({
    message: "Lot z Warszawy do Barcelony 18.09.2026 dla 2 osób.",
    memory,
    idempotencyKey: key,
  });
  assert.equal(result.status, "COMPLETED");
  assert.equal(calls, 2);
  assert.equal(result.decision?.source, "fallback");
  const decisions = await db
    .select()
    .from(agentPlanDecisions)
    .where(eq(agentPlanDecisions.planId, result.planId));
  assert.deepEqual(
    decisions.map((item) => item.decision),
    ["tool_call", "final"],
  );
  for (let sequence = 1; sequence <= decisions.length; sequence += 1) {
    actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
  }
  for (const step of result.steps) {
    actionKeys.push(`plan:${result.planId}:step:${step.id}`);
  }
});

test("model can finalize a general request without a deterministic tool plan", async () => {
  const key = `orchestrator-model-final-${randomUUID()}`;
  planKeys.push(key);
  setModelDecisionProviderForTests(() => ({
    decision: "final",
    response: "Zadanie nie wymaga narzędzia.",
    reason: "Brak potrzeby wykonania akcji zewnętrznej.",
    next: "stop",
  }));
  const result = await createTaskPlan({
    message: "Przypomnij mi, żeby zrobić przerwę.",
    memory,
    idempotencyKey: key,
  });
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.decision?.decision, "final");
  assert.equal(result.steps[0]?.toolName, "final.synthesis");
  actionKeys.push(`plan:${result.planId}:decision:1`);
  for (const step of result.steps) {
    actionKeys.push(`plan:${result.planId}:step:${step.id}`);
  }
});

test("model human_required enters Human Gateway and continues after approval", async () => {
  const key = `orchestrator-model-human-${randomUUID()}`;
  planKeys.push(key);
  let approved = false;
  setModelDecisionProviderForTests((context) => {
    if (!approved) {
      return {
        decision: "human_required",
        reason: "Potrzebna jest decyzja użytkownika.",
        request: "Czy mam kontynuować przygotowanie odpowiedzi?",
        next: "wait",
      };
    }
    return {
      decision: "final",
      response: "Kontynuuję po decyzji użytkownika.",
      reason: "Użytkownik zatwierdził kontynuację.",
      next: "stop",
    };
  });
  const waiting = await createTaskPlan({
    message: "Przygotuj krótką notatkę.",
    memory,
    idempotencyKey: key,
  });
  if (waiting.status !== "WAITING_HUMAN") {
    throw new Error(
      JSON.stringify({ failureInfo: waiting.failureInfo, steps: waiting.steps }),
    );
  }
  assert.equal(waiting.decision?.decision, "human_required");
  const waitingStep = waiting.steps.find((step) => step.status === "WAITING_HUMAN");
  assert.ok(waitingStep?.actionId);
  approved = true;
  setModelDecisionProviderForTests(() => ({
    decision: "final",
    response: "Kontynuuję po decyzji użytkownika.",
    reason: "Użytkownik zatwierdził kontynuację.",
    next: "stop",
  }));
  const continued = await (await import("./orchestrator")).decideTask({
    planId: waiting.planId,
    decision: "APPROVE",
    idempotencyKey: `decision-${randomUUID()}`,
    ttlMs: 60_000,
  });
  assert.equal(continued.status, "COMPLETED");
  assert.equal(
    continued.finalResult?.reply,
    "Zadanie nie wymaga dostępnego narzędzia.",
  );
  actionKeys.push(`plan:${waiting.planId}:decision:1`);
  actionKeys.push(`plan:${waiting.planId}:decision:2`);
  actionKeys.push(`plan:${waiting.planId}:human:${waitingStep?.id}:1`);
  for (const step of continued.steps) {
    actionKeys.push(`plan:${continued.planId}:step:${step.id}`);
  }
});

test("HUMAN_ACTION persists, accepts a result, and resumes the same plan", async () => {
  const key = `orchestrator-human-action-${randomUUID()}`;
  planKeys.push(key);
  let resumed = false;
  setModelDecisionProviderForTests((context) => {
    if (!resumed) {
      return {
        decision: "human_required",
        kind: "HUMAN_ACTION",
        reason: "Agent potrzebuje informacji widocznej tylko u użytkownika.",
        request: "Zaloguj się do usługi i odczytaj kod widoczny na ekranie.",
        expectedResult: "Przekaż agentowi odczytany kod.",
        next: "wait",
      };
    }
    assert.ok(
      context.stepResults.some(
        (step) =>
          step.toolName === "human.action" &&
          JSON.stringify(step.result).includes("kod-odczytany-123"),
      ),
    );
    return {
      decision: "final",
      response: "Mam wynik czynności człowieka i mogę zakończyć zadanie.",
      reason: "Wynik został przekazany do kontekstu decyzji.",
      next: "stop",
    };
  });

  const waiting = await createTaskPlan({
    message: "Sprawdź informację wymagającą mojego zalogowania.",
    memory,
    idempotencyKey: key,
  });
  if (waiting.status !== "WAITING_HUMAN") {
    throw new Error(
      JSON.stringify({ failureInfo: waiting.failureInfo, steps: waiting.steps }),
    );
  }
  const waitingStep = waiting.steps.find((step) => step.status === "WAITING_HUMAN");
  assert.ok(waitingStep?.actionId);
  assert.equal(waitingStep?.toolName, "human.action");

  const pending = await listPendingHumanActions();
  const request = pending.find((item) => item.planId === waiting.planId);
  assert.ok(request);
  assert.equal(request?.kind, "HUMAN_ACTION");
  assert.equal(request?.status, "WAITING");
  assert.equal(request?.stepId, waitingStep?.id);
  assert.match(request?.instruction ?? "", /Zaloguj/);
  assert.match(request?.expectedResult ?? "", /kod/);

  const afterRestart = await getTaskSnapshot(waiting.planId);
  assert.equal(afterRestart.status, "WAITING_HUMAN");
  assert.equal(
    afterRestart.steps.find((step) => step.id === waitingStep?.id)?.status,
    "WAITING_HUMAN",
  );

  const humanPolicy = evaluateActionPolicy("human.action.result");
  assert.equal(humanPolicy.decision, "allow");
  if (humanPolicy.decision !== "allow" || !request) {
    throw new Error("human action result policy denied");
  }
  resumed = true;
  await completeHumanAction({
    policyGrant: humanPolicy.grant,
    requestId: request.requestId,
    idempotencyKey: `human-result-${randomUUID()}`,
    result: "kod-odczytany-123",
  });
  const storedRequest = (
    await db
      .select()
      .from(humanActionRequests)
      .where(eq(humanActionRequests.requestId, request.requestId))
  )[0];
  assert.equal(storedRequest?.status, "COMPLETED");
  assert.equal(storedRequest?.result, "kod-odczytany-123");
  assert.ok(storedRequest?.completedAt);

  const continued = await (await import("./orchestrator")).runTaskPlan(waiting.planId);
  assert.equal(continued.status, "COMPLETED");
  assert.equal(
    continued.steps.find((step) => step.id === waitingStep?.id)?.status,
    "COMPLETED",
  );
  assert.equal(continued.steps.some((step) => step.toolName === "final.synthesis"), true);

  actionKeys.push(`plan:${waiting.planId}:decision:1`);
  actionKeys.push(`plan:${waiting.planId}:decision:2`);
  actionKeys.push(`plan:${waiting.planId}:human:${waitingStep?.id}:1`);
  for (const step of continued.steps) {
    actionKeys.push(`plan:${continued.planId}:step:${step.id}`);
  }
});

test("strict model decision validation rejects unknown tools and malformed input", () => {
  assert.throws(
    () =>
      parseModelDecision({
        decision: "tool_call",
        tool: "unknown.tool",
        input: {},
        reason: "bad",
        next: "continue",
        extra: true,
      }),
    /Unexpected model decision fields/,
  );
});

test("Tool Registry exposes the complete first travel tool family", () => {
  const tools = listRegisteredTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "flights.search",
      "hotels.search",
      "transport.search",
      "web.search",
      "web.fetch",
      "local.echo",
      "local.system_info",
      "local.files.list",
      "local.files.read",
      "local.files.write",
      "local.clipboard.read",
      "local.clipboard.write",
      "local.notification",
    ],
  );
  for (const name of ["flights.search", "hotels.search", "transport.search"]) {
    const tool = getRegisteredTool(name);
    assert.ok(tool);
    assert.equal(typeof tool.inputSchema.safeParse, "function");
    assert.equal(typeof tool.outputSchema.safeParse, "function");
    assert.equal(tool.idempotent, true);
    assert.equal(tool.requiresHumanGateway, false);
    assert.ok(tool.inputDescription);
    assert.ok(tool.outputDescription);
  }
});

test("model can select hotels.search and transport.search as dynamic steps", async () => {
  const key = `orchestrator-model-travel-tools-${randomUUID()}`;
  planKeys.push(key);
  setModelDecisionProviderForTests((context) => {
    const completed = new Set(context.stepResults.map((step) => step.toolName));
    if (!completed.has("hotels.search")) {
      return {
        decision: "tool_call",
        tool: "hotels.search",
        input: {
          destination: "BCN",
          checkIn: "2026-09-18",
          checkOut: "2026-09-21",
          adults: 2,
          rooms: 1,
        },
        reason: "Potrzebuję sprawdzić noclegi.",
        next: "continue",
      };
    }
    if (!completed.has("transport.search")) {
      return {
        decision: "tool_call",
        tool: "transport.search",
        input: {
          origin: "BCN airport",
          destination: "BCN city center",
          date: "2026-09-18",
          passengers: 2,
          mode: "any",
        },
        reason: "Potrzebuję sprawdzić transfer.",
        next: "continue",
      };
    }
    return {
      decision: "final",
      response: "Mam dane o noclegu i transporcie.",
      reason: "Oba potrzebne narzędzia zakończyły pracę.",
      next: "stop",
    };
  });
  const result = await createTaskPlan({
    message: "Zaplanuj pobyt w Barcelonie.",
    memory,
    idempotencyKey: key,
  });
  assert.equal(
    result.status,
    "COMPLETED",
    JSON.stringify({ failureInfo: result.failureInfo, steps: result.steps }),
  );
  assert.deepEqual(
    result.steps.map((step) => step.toolName),
    ["final.synthesis", "hotels.search", "transport.search"],
  );
  assert.equal(result.finalResult?.toolResults.length, 2);
  for (let sequence = 1; sequence <= 3; sequence += 1) {
    actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
  }
  for (const step of result.steps) {
    actionKeys.push(`plan:${result.planId}:step:${step.id}`);
  }
});

test("fallback executes a complete multi-stage trip workflow and labels demo data", async () => {
  const key = `orchestrator-multi-stage-${randomUUID()}`;
  planKeys.push(key);
  const result = await createTaskPlan({
    message:
      "Zaplanuj mi wyjazd do Barcelony na 18 września 2026 dla 2 osób. Znajdź najlepszy lot, hotel i sposób dotarcia z lotniska do hotelu.",
    memory,
    idempotencyKey: key,
  });
  assert.equal(result.status, "COMPLETED");
  assert.deepEqual(
    result.steps.map((step) => [step.toolName, step.status]),
    [
      ["final.synthesis", "COMPLETED"],
      ["flights.search", "COMPLETED"],
      ["hotels.search", "COMPLETED"],
      ["transport.search", "COMPLETED"],
    ],
  );
  assert.equal(result.finalResult?.toolResults.length, 3);
  assert.ok(result.finalResult?.reply.includes("Porównanie"));
  assert.ok(result.finalResult?.reply.includes("DEMO"));
  assert.ok(result.finalResult?.reply.includes("EUR"));
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
  }
  for (const step of result.steps) {
    actionKeys.push(`plan:${result.planId}:step:${step.id}`);
  }
});

test("credit exhaustion falls back to tool execution and isolates synthesis failure", async () => {
  const key = `orchestrator-quota-${randomUUID()}`;
  planKeys.push(key);
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.OPENAI_API_KEY;
  const originalIntegrationKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  let fetchCalls = 0;
  process.env.OPENAI_API_KEY = "test-key";
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        error: {
          type: "insufficient_quota",
          code: "credit_balance_exhausted",
          message: "You have no credits remaining.",
        },
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-test-quota",
          "retry-after": "60",
        },
      },
    );
  };

  try {
    const result = await createTaskPlan({
      message:
        "Znajdź mi najlepszy lot z Warszawy do Barcelony 18 września 2026 dla 2 osób.",
      memory,
      idempotencyKey: key,
    });
    assert.equal(result.status, "COMPLETED");
    assert.ok(fetchCalls >= 1);
    assert.equal(result.steps[0]?.status, "COMPLETED");
    assert.notEqual(result.steps[0]?.result, null);
    assert.equal(
      result.steps.some(
        (step) =>
          step.toolName === "final.synthesis" &&
          step.status === "COMPLETED",
      ),
      true,
    );
    const decisions = await db
      .select()
      .from(agentPlanDecisions)
      .where(eq(agentPlanDecisions.planId, result.planId));
    assert.ok(decisions.length >= 1);
    actionKeys.push(`plan:${result.planId}:decision:1`);
    actionKeys.push(`plan:${result.planId}:decision:2`);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (originalIntegrationKey === undefined) {
      delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    } else {
      process.env.AI_INTEGRATIONS_OPENAI_API_KEY = originalIntegrationKey;
    }
  }
});