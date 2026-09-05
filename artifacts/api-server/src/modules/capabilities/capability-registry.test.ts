import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { ModelGateway } from "../ai/model-gateway";
import {
  ModelProviderRegistry,
  MultiModelGateway,
} from "../ai/multi-model-gateway";
import { evaluateActionPolicy } from "../policy/policy-engine";
import {
  createDefaultCapabilityRegistry,
  humanActionCapability,
  LOCAL_CAPABILITY_PROVIDER,
  localCapabilityDefinitions,
  modelConsultCapability,
  modelConsultManyCapability,
  setMultiModelGatewayForTests,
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
import type { ExternalModelProvider } from "./execution-contracts";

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
      async executeLocalAction() {
        throw new Error("not executed in registry discovery test");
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

  const routed = await new CapabilityRouter(defaultRegistry).execute(
    "web.search",
    { query: "router test query" },
    context(),
  );
  assert.deepEqual(routed, {
    status: "completed",
    output: {
      delegatedTool: "web.search",
      input: { query: "router test query" },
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
  assert.deepEqual(
    localCapabilityDefinitions.map((capability) => capability.name),
    [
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
});

test("local capability adapters delegate only through the Local Action Gateway", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const policy = evaluateActionPolicy("local.echo");
  if (policy.decision !== "allow") throw new Error("local.echo policy must allow");
  const localContext: CapabilityContext = {
    ...context(),
    policyGrant: policy.grant,
    actionGateway: {
      ...context().actionGateway,
      async executeLocalAction(input) {
        calls.push(input);
        return {
          action: {
            actionId: "local-action-test",
            deviceId: input.deviceId,
            capability: input.capability,
            status: "QUEUED",
          },
          replayed: false,
        };
      },
    },
  };
  const echo = localCapabilityDefinitions.find(
    (capability) => capability.name === "local.echo",
  );
  assert.ok(echo);
  const result = await new CapabilityRouter(
    (() => {
      const registry = new CapabilityRegistry();
      registry.register(echo);
      return registry;
    })(),
  ).execute(
    { capability: "local.echo", providerId: "local-action-gateway" },
    { deviceId: "device-test", value: "hello" },
    localContext,
  );
  assert.deepEqual(result, {
    status: "completed",
    output: {
      kind: "local_action_queued",
      actionId: "local-action-test",
      deviceId: "device-test",
      capability: "local.echo",
      status: "QUEUED",
    },
    evidence: {
      actionId: "local-action-test",
      replayed: false,
      providerId: "local-action-gateway",
    },
  });
  assert.deepEqual(calls, [
    {
      policyGrant: policy.grant,
      idempotencyKey: "capability-test",
      planId: "plan-test",
      stepId: "step-test",
      deviceId: "device-test",
      capability: "local.echo",
      actionInput: { value: "hello" },
    },
  ]);
});

test("local routing fails closed without a gateway or device", async () => {
  const echo = localCapabilityDefinitions.find(
    (capability) => capability.name === "local.echo",
  );
  assert.ok(echo);
  const registry = new CapabilityRegistry();
  registry.register(echo);
  const router = new CapabilityRouter(registry);
  const noLocalGateway: CapabilityContext = {
    ...context(),
    actionGateway: {
      ...context().actionGateway,
      executeLocalAction: undefined,
    },
  };
  await assert.rejects(
    router.resolve(
      { capability: "local.echo", providerId: LOCAL_CAPABILITY_PROVIDER },
      noLocalGateway,
    ),
    CapabilityUnavailableError,
  );

  const policy = evaluateActionPolicy("local.echo");
  if (policy.decision !== "allow") throw new Error("local.echo policy must allow");
  let called = false;
  const withGateway: CapabilityContext = {
    ...context(),
    policyGrant: policy.grant,
    actionGateway: {
      ...context().actionGateway,
      async executeLocalAction() {
        called = true;
        throw new Error("must not execute for a missing device");
      },
    },
  };
  await assert.rejects(
    router.execute(
      { capability: "local.echo", providerId: LOCAL_CAPABILITY_PROVIDER },
      { deviceId: "", value: "blocked" },
      withGateway,
    ),
    /missing deviceId/,
  );
  assert.equal(called, false);
});

test("CapabilityRouter selects the first available provider by deterministic priority", async () => {
  const registry = new CapabilityRegistry();
  const calls: string[] = [];
  const provider = (
    providerId: string,
    usable: boolean,
    priority: number,
  ): CapabilityDefinition<unknown, unknown> => ({
    name: "test.search",
    providerId,
    priority,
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
  registry.register(provider("first", false, 1));
  registry.register(provider("second", true, 2));
  const router = new CapabilityRouter(registry);

  const selected = await router.resolve("test.search", context());
  assert.equal(selected.providerId, "second");
  assert.equal(
    (await router.execute("test.search", {}, context())).status,
    "completed",
  );
  assert.deepEqual(calls, ["second"]);
});

test("CapabilityRouter fails closed when equally preferred providers are available", async () => {
  const registry = new CapabilityRegistry();
  const provider = (providerId: string): CapabilityDefinition<
    unknown,
    unknown
  > => ({
    name: "test.ambiguous",
    providerId,
    priority: 1,
    description: providerId,
    risk: "low",
    async isUsable() {
      return true;
    },
    async execute() {
      return providerId;
    },
  });
  registry.register(provider("first"));
  registry.register(provider("second"));

  await assert.rejects(
    new CapabilityRouter(registry).resolve("test.ambiguous", context()),
    (error: unknown) =>
      error instanceof AmbiguousCapabilityError &&
      error.message.includes("first") &&
      error.message.includes("second"),
  );
});

test("CapabilityRouter exposes selected and unavailable provider status without fallback", async () => {
  const registry = new CapabilityRegistry();
  const provider = (
    capability: string,
    providerId: string,
    usable: boolean,
    priority = 1,
  ): CapabilityDefinition<unknown, unknown> => ({
    name: capability,
    providerId,
    priority,
    description: providerId,
    risk: "low",
    async isUsable() {
      return usable;
    },
    async execute() {
      return providerId;
    },
  });
  registry.register(provider("test.selected", "offline", false));
  registry.register(provider("test.selected", "live", true, 2));
  registry.register(provider("test.unavailable", "offline", false));
  registry.register(provider("test.ambiguous", "first", true));
  registry.register(provider("test.ambiguous", "second", true));

  const status = await new CapabilityRouter(registry).listStatus(context());
  assert.deepEqual(status, [
    {
      capability: "test.ambiguous",
      state: "unavailable",
      availableProviders: ["first", "second"],
      reason: "ambiguous",
    },
    {
      capability: "test.selected",
      state: "ready",
      providerId: "live",
      availableProviders: ["live"],
    },
    {
      capability: "test.unavailable",
      state: "unavailable",
      availableProviders: [],
      reason: "no_provider",
    },
  ]);
});

test("CapabilityRouter treats unavailable providers and broken discovery as unavailable", async () => {
  const registry = new CapabilityRegistry();
  const calls: string[] = [];
  registry.register({
    name: "test.all-unavailable",
    providerId: "offline",
    description: "offline",
    risk: "low",
    async isUsable() {
      return false;
    },
    async execute() {
      calls.push("offline");
      return "must not execute";
    },
  });
  registry.register({
    name: "test.all-unavailable",
    providerId: "offline-secondary",
    description: "offline secondary",
    risk: "low",
    async isUsable() {
      return false;
    },
    async execute() {
      calls.push("offline-secondary");
      return "must not execute";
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
    router.resolve("test.all-unavailable", context()),
    CapabilityUnavailableError,
  );
  assert.deepEqual(
    await router.execute("test.all-unavailable", {}, context()),
    {
      status: "unavailable",
      error: "CAPABILITY_UNAVAILABLE",
      capability: "test.all-unavailable",
    },
  );
  assert.deepEqual(calls, []);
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

test("model.consult routes through ModelGateway and returns a validated result", async () => {
  let receivedTools: unknown = "not-checked";
  const provider: ExternalModelProvider = {
    async consult(request) {
      receivedTools = (request as unknown as { tools?: unknown }).tools;
      return {
        status: "completed",
        output: { answer: "validated" },
      };
    },
  };
  const registry = new CapabilityRegistry();
  registry.register({
    name: "model.consult",
    providerId: "mock-model",
    description: "Mock model provider",
    risk: "medium",
    async isUsable() {
      return true;
    },
    async execute(input: { task: string }) {
      const result = await new ModelGateway(provider).consult({
        task: input.task,
        responseSchema: z.object({ answer: z.string() }),
      });
      if (result.status === "failed") {
        return {
          status: "failed",
          error: result.error,
          retryable: result.retryable,
        };
      }
      return {
        status: "completed",
        output: result.output,
      };
    },
  });

  const result = await new CapabilityRouter(registry).execute(
    "model.consult",
    { task: "Oceń evidence" },
    context(),
  );
  assert.deepEqual(result, {
    status: "completed",
    output: { answer: "validated" },
  });
  assert.equal(receivedTools, undefined);
});

test("model.consultMany validates input before routing to the provider fan-out", async () => {
  const registry = new CapabilityRegistry();
  registry.register(
    modelConsultManyCapability as CapabilityDefinition<unknown, unknown>,
  );

  const policy = evaluateActionPolicy("model.consultMany");
  if (policy.decision !== "allow") {
    throw new Error("model.consultMany policy must allow");
  }

  setMultiModelGatewayForTests(
    new MultiModelGateway(new ModelProviderRegistry()),
  );
  try {
    await assert.rejects(
      new CapabilityRouter(registry).execute(
        "model.consultMany",
        { request: { task: "valid", providers: [] } },
        {
          ...context(),
          policyGrant: policy.grant,
        },
      ),
      /Invalid input for model\.consultMany/,
    );
  } finally {
    setMultiModelGatewayForTests(undefined);
  }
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