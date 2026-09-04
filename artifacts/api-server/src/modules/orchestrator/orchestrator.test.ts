import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import {
  agentActions,
  agentPlanSteps,
  agentPlans,
  agentTasks,
  db,
} from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import type { MemoryContext } from "@workspace/api-zod";
import {
  CorrectionRequiredError,
  executeRegisteredToolAction,
  PolicyBypassError,
} from "../actions/action-gateway";
import {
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
  registerToolForTests,
  type RegisteredTool,
  type RuntimeSchema,
} from "../tools/tool-registry";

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
  assert.equal(result.steps.length, 2);
  assert.deepEqual(
    result.steps.map((step) => [step.sequence, step.status]),
    [
      [1, "COMPLETED"],
      [2, "COMPLETED"],
    ],
  );
  assert.equal(result.steps[0]?.toolName, "flights.search");
  assert.equal(result.steps[1]?.toolName, "final.synthesis");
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
  assert.equal(storedSteps.length, 2);
  assert.ok(storedSteps.every((step) => step.actionId));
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