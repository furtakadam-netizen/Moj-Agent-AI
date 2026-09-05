import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateActionPolicy } from "../policy/policy-engine";
import {
  createDefaultCapabilityRegistry,
  humanActionCapability,
  modelConsultCapability,
  webFetchCapability,
  webSearchCapability,
} from "./capability-adapters";
import { CapabilityRegistry } from "./capability-registry";
import {
  AmbiguousCapabilityError,
  CapabilityUnavailableError,
} from "./capability-registry";
import { CapabilityRouter } from "./capability-router";
import type {
  CapabilityContext,
  CapabilityDefinition,
} from "./capability-types";

const context = (): CapabilityContext => {
  const policy = evaluateActionPolicy("web.search");
  if (policy.decision !== "allow") {
    throw new Error("web.search policy must be allowed in foundation test");
  }
  return {
    idempotencyKey: "capability-test",
    planId: "plan-test",
    stepId: "step-test",
    policyGrant: policy.grant,
    actionGateway: {
      async executeRegisteredToolAction(input) {
        return {
          taskId: "task-test",
          actionId: "action-test",
          result: { delegatedTool: input.tool.name, input: input.toolInput },
          replayed: false,
        };
      },
      async executeHumanAction() {
        throw new Error("not executed in registry discovery test");
      },
    },
  };
};

test("CapabilityRegistry fails closed and adapters delegate through Action Gateway", async () => {
  const registry = new CapabilityRegistry();
  const unavailable: CapabilityDefinition<unknown, unknown> = {
    name: "test.unavailable",
    description: "Unavailable test capability",
    risk: "low",
    async isUsable() {
      return false;
    },
    async execute() {
      throw new Error("must not execute");
    },
  };
  const brokenDiscovery: CapabilityDefinition<unknown, unknown> = {
    name: "test.broken-discovery",
    description: "Broken discovery test capability",
    risk: "medium",
    async isUsable() {
      throw new Error("discovery failed");
    },
    async execute() {
      throw new Error("must not execute");
    },
  };

  registry.register(unavailable);
  registry.register(brokenDiscovery);
  assert.throws(
    () => registry.register(unavailable),
    /Capability already registered/,
  );
  assert.deepEqual(await registry.listAvailable(context()), []);

  const defaultRegistry = createDefaultCapabilityRegistry();
  const available = await defaultRegistry.listAvailable(context());
  assert.deepEqual(
    available.map((capability) => capability.name).slice(0, 3),
    ["web.search", "web.fetch", "human.action"],
  );

  const delegated = await defaultRegistry.execute(
    "web.search",
    { query: "controlled test query" },
    context(),
  );
  assert.deepEqual(delegated, {
    status: "completed",
    output: {
      delegatedTool: "web.search",
      input: { query: "controlled test query" },
    },
    evidence: {
      actionId: "action-test",
      replayed: false,
    },
  });
});

test("foundation adapters preserve the existing tool names and risk boundaries", () => {
  assert.equal(webSearchCapability.name, "web.search");
  assert.equal(webFetchCapability.name, "web.fetch");
  assert.equal(humanActionCapability.name, "human.action");
  assert.equal(modelConsultCapability.name, "model.consult");
  assert.equal(webSearchCapability.risk, "low");
  assert.equal(webFetchCapability.risk, "low");
  assert.equal(humanActionCapability.risk, "high");
  assert.equal(modelConsultCapability.risk, "medium");
});

test("CapabilityRouter selects an explicit provider and fails closed on ambiguity", async () => {
  const registry = new CapabilityRegistry();
  const calls: string[] = [];
  const provider = (providerId: string, usable: boolean): CapabilityDefinition<
    unknown,
    unknown
  > => ({
    name: "test.search",
    providerId,
    description: providerId,
    risk: "low",
    async isUsable() {
      return usable;
    },
    async execute() {
      calls.push(providerId);
      return providerId;
    },
  });
  registry.register(provider("first", true));
  registry.register(provider("second", true));
  const router = new CapabilityRouter(registry);

  await assert.rejects(
    router.resolve("test.search", context()),
    (error: unknown) =>
      error instanceof AmbiguousCapabilityError &&
      error.message.includes("first") &&
      error.message.includes("second"),
  );
  const selected = await router.resolve(
    { capability: "test.search", providerId: "second" },
    context(),
  );
  assert.equal(selected.providerId, "second");
  assert.equal(
    await router.execute(
      { capability: "test.search", providerId: "second" },
      {},
      context(),
    ),
    "second",
  );
  assert.deepEqual(calls, ["second"]);
});

test("CapabilityRouter treats unavailable providers and broken discovery as unavailable", async () => {
  const registry = new CapabilityRegistry();
  registry.register({
    name: "test.unavailable",
    providerId: "offline",
    description: "offline",
    risk: "low",
    async isUsable() {
      return false;
    },
    async execute() {
      throw new Error("must not execute");
    },
  });
  registry.register({
    name: "test.broken",
    providerId: "broken",
    description: "broken",
    risk: "low",
    async isUsable() {
      throw new Error("discovery failed");
    },
    async execute() {
      throw new Error("must not execute");
    },
  });
  const router = new CapabilityRouter(registry);
  await assert.rejects(
    router.resolve("test.unavailable", context()),
    CapabilityUnavailableError,
  );
  await assert.rejects(
    router.resolve(
      { capability: "test.broken", provider: "broken" },
      context(),
    ),
    CapabilityUnavailableError,
  );
  await assert.rejects(
    router.resolve("test.missing", context()),
    CapabilityUnavailableError,
  );
});

test("human.action adapter preserves Human Gateway continuation", async () => {
  let requested: {
    instruction: string;
    reason: string;
    expectedResult: string;
  } | null = null;
  const policy = evaluateActionPolicy("plan.human.action");
  if (policy.decision !== "allow") throw new Error("human action policy must allow");
  const humanContext: CapabilityContext = {
    ...context(),
    policyGrant: policy.grant,
    actionGateway: {
      ...context().actionGateway,
      async executeHumanAction(input) {
        requested = {
          instruction: input.instruction,
          reason: input.reason,
          expectedResult: input.expectedResult,
        };
        const error = new Error("CAPTCHA is required");
        error.name = "CorrectionRequiredError";
        throw error;
      },
    },
  };
  const registry = createDefaultCapabilityRegistry();
  const result = await new CapabilityRouter(registry).execute(
    "human.action",
    {
      instruction: "Otwórz stronę i rozwiąż CAPTCHA",
      reason: "Automatyczny dostęp został zablokowany",
      expectedResult: "Strona jest dostępna",
    },
    humanContext,
  );
  assert.deepEqual(result, {
    status: "human_required",
    reason: "CAPTCHA is required",
    requestedAction: "Otwórz stronę i rozwiąż CAPTCHA",
  });
  assert.deepEqual(requested, {
    instruction: "Otwórz stronę i rozwiąż CAPTCHA",
    reason: "Automatyczny dostęp został zablokowany",
    expectedResult: "Strona jest dostępna",
  });
});