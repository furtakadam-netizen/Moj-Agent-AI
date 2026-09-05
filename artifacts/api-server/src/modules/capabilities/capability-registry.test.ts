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
  assert.deepEqual(available.map((capability) => capability.name).slice(0, 3), [
    "web.search",
    "web.fetch",
    "human.action",
  ]);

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