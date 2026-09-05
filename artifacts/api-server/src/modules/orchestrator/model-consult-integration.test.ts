import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";
import {
  agentActions,
  agentPlanDecisions,
  agentPlanSteps,
  agentPlans,
  db,
} from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import type { MemoryContext } from "@workspace/api-zod";
import {
  setMultiModelGatewayForTests,
} from "../capabilities/capability-adapters";
import {
  ModelProviderRegistry,
  MultiModelGateway,
} from "../ai/multi-model-gateway";
import {
  parseModelDecision,
  setModelDecisionProviderForTests,
} from "../ai/provider";
import { createTaskPlan, getTaskSnapshot } from "./orchestrator";

const memory: MemoryContext = {
  recentMessages: [],
  relevantNotes: [],
  preferences: [],
  projects: [],
};
const planKeys: string[] = [];
const actionKeys: string[] = [];

const createGateway = (output: string): MultiModelGateway => {
  const providers = new ModelProviderRegistry();
  providers.register({
    providerId: "mock-openai",
    model: "mock-model",
    provider: {
      async consult() {
        return {
          status: "completed",
          output,
        };
      },
    },
  });
  providers.register({
    providerId: "offline-provider",
    provider: {
      async consult() {
        return {
          status: "failed",
          error: "MODEL_UNAVAILABLE",
          retryable: true,
        };
      },
    },
    isUsable: () => false,
  });
  return new MultiModelGateway(providers);
};

after(async () => {
  setMultiModelGatewayForTests(undefined);
  setModelDecisionProviderForTests(undefined);
  if (planKeys.length > 0) {
    await db.delete(agentPlans).where(inArray(agentPlans.idempotencyKey, planKeys));
  }
  if (actionKeys.length > 0) {
    await db.delete(agentActions).where(inArray(agentActions.idempotencyKey, actionKeys));
  }
});

afterEach(() => {
  setMultiModelGatewayForTests(undefined);
  setModelDecisionProviderForTests(undefined);
});

test("PRIMARY AGENT consults through Policy and Router, then sees bounded partial observation", async () => {
  const key = `model-consult-loop-${randomUUID()}`;
  planKeys.push(key);
  const fullOutput = "x".repeat(700);
  const gateway = createGateway(fullOutput);
  setMultiModelGatewayForTests(gateway);
  const decisionContexts: Array<{ stepResults: unknown[] }> = [];

  setModelDecisionProviderForTests((context) => {
    decisionContexts.push({ stepResults: context.stepResults });
    if (context.stepResults.length === 0) {
      return parseModelDecision({
        decision: "capability_call",
        capability: "model.consultMany",
        input: {
          task: "Zidentyfikuj możliwy logic blindspot w tej decyzji.",
          providers: ["mock-openai", "offline-provider"],
        },
        reason: "Potrzebna jest niezależna krytyka rozwiązania.",
        next: "continue",
      });
    }
    const observation = context.stepResults.find(
      (step) => step.toolName === "model.consultMany",
    );
    assert.ok(observation);
    const result = observation.result as {
      capability: string;
      status: string;
      providers: Array<{
        outputPreview?: string;
        truncated?: boolean;
      }>;
    };
    assert.equal(result.capability, "model.consultMany");
    assert.equal(result.status, "partial");
    assert.equal(result.providers[0]?.outputPreview?.length, 300);
    assert.equal(result.providers[0]?.truncated, true);
    assert.doesNotMatch(
      JSON.stringify(result),
      new RegExp(fullOutput),
    );
    return parseModelDecision({
      decision: "final",
      response: "Konsultacja została uwzględniona.",
      reason: "Observation wróciła do PRIMARY AGENT.",
      next: "stop",
    });
  });

  const result = await createTaskPlan({
    message: "Podejmij ważną decyzję architektoniczną.",
    memory,
    idempotencyKey: key,
  });
  assert.equal(
    result.status,
    "COMPLETED",
    JSON.stringify({ failureInfo: result.failureInfo, steps: result.steps }),
  );
  assert.equal(decisionContexts.length, 2);
  assert.equal(
    result.steps.find((step) => step.toolName === "model.consultMany")?.status,
    "COMPLETED",
  );
  const fullStep = result.steps.find(
    (step) => step.toolName === "model.consultMany",
  );
  assert.equal(
    (fullStep?.result as { results: Array<{ output: string }> }).results[0]
      ?.output,
    fullOutput,
  );

  const decisions = await db
    .select()
    .from(agentPlanDecisions)
    .where(eq(agentPlanDecisions.planId, result.planId));
  assert.deepEqual(
    decisions.map((decision) => decision.decision),
    ["capability_call", "final"],
  );
  actionKeys.push(`plan:${result.planId}:decision:1`);
  actionKeys.push(`plan:${result.planId}:decision:2`);
});

test("PRIMARY AGENT cannot directly loop model.consultMany twice in one plan", async () => {
  const key = `model-consult-anti-loop-${randomUUID()}`;
  planKeys.push(key);
  let gatewayCalls = 0;
  const providers = new ModelProviderRegistry();
  providers.register({
    providerId: "mock-openai",
    provider: {
      async consult() {
        gatewayCalls += 1;
        return { status: "completed", output: "bounded-test-output" };
      },
    },
  });
  setMultiModelGatewayForTests(new MultiModelGateway(providers));

  setModelDecisionProviderForTests(() =>
    parseModelDecision({
      decision: "capability_call",
      capability: "model.consultMany",
      input: {
        task: "Konsultacja testowa",
        providers: ["mock-openai"],
      },
      reason: "Test anti-loop.",
      next: "continue",
    }),
  );

  const result = await createTaskPlan({
    message: "Podejmij ważną decyzję architektoniczną.",
    memory,
    idempotencyKey: key,
  });
  actionKeys.push(`plan:${result.planId}:decision:1`);
  assert.equal(result.status, "FAILED");
  assert.equal(
    gatewayCalls,
    1,
    JSON.stringify({ failureInfo: result.failureInfo, steps: result.steps }),
  );
  assert.match(
    String(result.failureInfo?.message),
    /one completed consultation per plan/,
  );
});