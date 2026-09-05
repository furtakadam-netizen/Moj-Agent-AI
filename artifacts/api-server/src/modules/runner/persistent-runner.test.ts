import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import {
  agentActions,
  agentTasks,
  db,
  humanActionDecisions,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import type { AgentMessageResponse } from "@workspace/api-zod";
import { canonicalDigest, canonicalJson } from "../../lib/canonical-json";
import { agentMessageVerifier } from "../verification/agent-message-verifier";
import {
  executeAgentMessageAction,
  PolicyBypassError,
} from "../actions/action-gateway";
import {
  HumanDecisionConflictError,
  HumanGatewayBypassError,
  submitHumanDecision,
  type HumanDecision,
} from "../human/human-gateway";
import { evaluateActionPolicy } from "../policy/policy-engine";
import {
  CorrectionRequiredError,
  IdempotencyConflictError,
  runPersistentAction,
  VerificationFailedError,
  type EvidenceVerifier,
} from "./persistent-runner";

const keys: string[] = [];
const hash = (value: unknown) => canonicalDigest(value);
const verifier: EvidenceVerifier<{ value: string }, { digest: string }> = {
  capture: (result) => ({ digest: result.value }),
  verify: (result, evidence) => ({
    valid: evidence.digest === result.value,
    reason: "digest mismatch",
  }),
};

test("canonical digest ignores object key order", () => {
  assert.equal(
    canonicalDigest({ first: 1, second: 2 }),
    canonicalDigest({ second: 2, first: 1 }),
  );
  assert.equal(
    canonicalJson({ first: 1, second: 2 }),
    '{"first":1,"second":2}',
  );
});

test("canonical digest ignores nested object key order but not array order", () => {
  const left = {
    outer: { first: 1, second: { alpha: true, beta: null } },
    values: ["one", "two"],
  };
  const reordered = {
    values: ["one", "two"],
    outer: { second: { beta: null, alpha: true }, first: 1 },
  };
  assert.equal(canonicalDigest(left), canonicalDigest(reordered));
  assert.notEqual(
    canonicalDigest(left),
    canonicalDigest({ ...reordered, values: ["two", "one"] }),
  );
});

test("canonical digest normalizes Date through the JSON contract", () => {
  const date = new Date("2026-09-04T00:00:00.000Z");
  assert.equal(
    canonicalDigest({ occurredAt: date }),
    canonicalDigest({ occurredAt: "2026-09-04T00:00:00.000Z" }),
  );
});

test("canonical digest changes when a value changes", () => {
  assert.notEqual(
    canonicalDigest({ stable: true, value: 1 }),
    canonicalDigest({ stable: true, value: 2 }),
  );
});

async function createActionAwaitingHuman(key: string) {
  keys.push(key);
  await assert.rejects(
    runPersistentAction(
      key,
      "test.human",
      async () => ({ value: "unverified" }),
      {
        capture: (result) => ({ digest: result.value }),
        verify: () => ({ valid: false, reason: "human review required" }),
      },
      {
        maxAttempts: 3,
        correctionPolicy: {
          decide: () => ({ strategy: "REQUEST_HUMAN" }),
        },
      },
    ),
    CorrectionRequiredError,
  );
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  return action;
}

function humanPolicyGrant() {
  const policy = evaluateActionPolicy("human.decision");
  assert.equal(policy.decision, "allow");
  if (policy.decision !== "allow") throw new Error("Human decision policy denied");
  return policy.grant;
}

test("unknown action is denied by default", () => {
  const policy = evaluateActionPolicy(`unknown.${randomUUID()}`);
  assert.deepEqual(policy, {
    decision: "deny",
    reason: "Brak jawnej zgody polityki dla tej akcji.",
  });
});

test("public flight search cannot bypass default-deny policy", () => {
  const route = readFileSync(
    join(process.cwd(), "src/routes/travel.ts"),
    "utf8",
  );
  assert.match(route, /evaluateActionPolicy\(["']flights\.search["']\)/);
  assert.match(route, /policy\.decision\s*!==\s*["']allow["']/);
  assert.ok(
    route.indexOf('evaluateActionPolicy("flights.search")') <
      route.indexOf("searchFlightOffers(parsed.data)"),
    "Flight policy must be evaluated before the executor is called",
  );
});

after(async () => {
  for (const key of keys) {
    await db.delete(agentTasks).where(eq(agentTasks.idempotencyKey, key));
  }
});

test("executes once and replays the persisted result", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let executions = 0;

  const first = await runPersistentAction(
    key,
    "test.action",
    async () => {
      executions += 1;
      return { value: "stored" };
    },
    verifier,
  );
  const second = await runPersistentAction(
    key,
    "test.action",
    async () => {
      executions += 1;
      return { value: "wrong" };
    },
    verifier,
  );

  assert.equal(executions, 1);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.result, { value: "stored" });

  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.status, "completed");
  assert.equal(action?.attempts, 1);
  assert.deepEqual(action?.result, { value: "stored" });
  assert.deepEqual(action?.evidence, {
    action: "test.action",
    timestamp: (action?.evidence as { timestamp: string }).timestamp,
    status: "completed",
    inputHash: hash(undefined),
    expiredLeasePolicy: "abort",
    outputHash: hash({ value: "stored" }),
    verificationStatus: "verified",
    proof: { digest: "stored" },
    digestAlgorithm: "canonical-json-sha256-v1",
    integrity: {
      algorithm: "hmac-sha256",
      keyId: "session-secret:v1",
      mac: (action?.evidence as { integrity: { mac: string } }).integrity.mac,
    },
  });
  assert.ok(
    !Number.isNaN(
      Date.parse((action?.evidence as { timestamp: string }).timestamp),
    ),
  );
  assert.equal(action?.verificationStatus, "verified");
});

test("non-retryable execution errors are terminal while other retry behavior remains available", async () => {
  const key = `non-retryable-${randomUUID()}`;
  keys.push(key);
  let executions = 0;
  await assert.rejects(
    runPersistentAction(
      key,
      "test.non-retryable",
      async () => {
        executions += 1;
        const error = new Error("Permanent provider configuration error") as Error & {
          retryable: boolean;
        };
        error.retryable = false;
        throw error;
      },
      verifier,
      { maxAttempts: 3 },
    ),
    (error: unknown) =>
      error instanceof Error &&
      error.message === "Permanent provider configuration error",
  );
  assert.equal(executions, 1);
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  assert.equal(action.attempts, 1);
  assert.equal(action.correctionStrategy, "ABORT");
  await assert.rejects(
    runPersistentAction(
      key,
      "test.non-retryable",
      async () => {
        executions += 1;
        throw new Error("The terminal action must not execute again");
      },
      verifier,
      { maxAttempts: 3 },
    ),
    (error: unknown) =>
      error instanceof CorrectionRequiredError &&
      error.strategy === "ABORT" &&
      error.message === "Permanent provider configuration error",
  );
  assert.equal(executions, 1);
});

test("replays when the idempotency key and payload are identical", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const input = { message: "same", memory: { projects: ["one"] } };
  let executions = 0;
  const execute = async (value: typeof input) => {
    executions += 1;
    return { value: value.message };
  };

  const first = await runPersistentAction(
    key,
    "test.action",
    execute,
    verifier,
    { initialInput: input },
  );
  const replay = await runPersistentAction(
    key,
    "test.action",
    execute,
    verifier,
    { initialInput: input },
  );

  assert.equal(executions, 1);
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, first.result);
});

test("replays the same semantic payload when object keys are reordered", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const firstInput = {
    message: "same",
    memory: { preferences: ["quiet"], projects: ["one"] },
  };
  const reorderedInput = {
    memory: { projects: ["one"], preferences: ["quiet"] },
    message: "same",
  };
  let executions = 0;
  const execute = async () => {
    executions += 1;
    return { value: "stored" };
  };

  const first = await runPersistentAction(
    key,
    "test.action",
    execute,
    verifier,
    { initialInput: firstInput },
  );
  const replay = await runPersistentAction(
    key,
    "test.action",
    execute,
    verifier,
    { initialInput: reorderedInput },
  );

  assert.equal(executions, 1);
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
});

test("AgentMessageResponse remains verifiable after PostgreSQL JSONB round-trip", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const response: AgentMessageResponse = {
    reply: "Gotowe",
    intent: "general",
    toolResults: [
      {
        tool: "notes",
        label: "Notatki",
        status: "completed",
        summary: "Zapisano",
        data: { nested: { second: 2, first: 1 }, values: ["a", "b"] },
      },
    ],
    memoryUsed: 2,
    memoryPolicy: "Użyto wybranego kontekstu",
  };

  await runPersistentAction(
    key,
    "test.agent-message",
    async () => response,
    agentMessageVerifier,
  );
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  const persisted = action.result as AgentMessageResponse;
  const evidence = action.evidence as {
    outputHash: string;
    proof: unknown;
  };

  assert.equal(canonicalDigest(response), canonicalDigest(persisted));
  assert.equal(evidence.outputHash, canonicalDigest(persisted));
  assert.deepEqual(
    agentMessageVerifier.verify(persisted, evidence.proof as never),
    { valid: true },
  );
});

test("rejects the same idempotency key when the payload changes", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let executions = 0;
  const execute = async (input: { message: string }) => {
    executions += 1;
    return { value: input.message };
  };

  await runPersistentAction(key, "test.action", execute, verifier, {
    initialInput: { message: "first" },
  });
  await assert.rejects(
    runPersistentAction(key, "test.action", execute, verifier, {
      initialInput: { message: "second" },
    }),
    IdempotencyConflictError,
  );

  assert.equal(executions, 1);
});

test("concurrent callers cannot bind one key to different payloads", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let executions = 0;
  const execute = async (input: { message: string }) => {
    executions += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { value: input.message };
  };

  const settled = await Promise.allSettled([
    runPersistentAction(key, "test.action", execute, verifier, {
      initialInput: { message: "first" },
    }),
    runPersistentAction(key, "test.action", execute, verifier, {
      initialInput: { message: "second" },
    }),
  ]);

  assert.equal(settled.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = settled.find((result) => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.ok(rejected.reason instanceof IdempotencyConflictError);
  assert.equal(executions, 1);
});

test("retries a failed action with the same key", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => {
        throw new Error("temporary");
      },
      verifier,
    ),
  );

  const resumed = await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "recovered" }),
    verifier,
  );

  assert.deepEqual(resumed.result, { value: "recovered" });
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.status, "completed");
  assert.equal(action?.attempts, 2);
});

test("concurrent callers share one execution", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let executions = 0;

  const execute = async () => {
    executions += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { value: "shared" };
  };
  const [first, second] = await Promise.all([
    runPersistentAction(key, "test.action", execute, verifier),
    runPersistentAction(key, "test.action", execute, verifier),
  ]);

  assert.equal(executions, 1);
  assert.deepEqual(first.result, second.result);
  assert.equal([first.replayed, second.replayed].filter(Boolean).length, 1);
});

test("an expired non-idempotent execution aborts without repeating its effect", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let effects = 0;

  const first = runPersistentAction(
    key,
    "test.action",
    async () => {
      effects += 1;
      await firstBlocked;
      return { value: "stale" };
    },
    verifier,
    {
      leaseMs: 40,
      waitMs: 10,
      maxWaitMs: 1_000,
      maxAttempts: 1,
      renewLease: false,
    },
  );

  await new Promise((resolve) => setTimeout(resolve, 150));
  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => {
        effects += 1;
        return { value: "duplicate" };
      },
      verifier,
      { leaseMs: 40, waitMs: 10, maxWaitMs: 1_000, maxAttempts: 1 },
    ),
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );
  releaseFirst();
  await assert.rejects(
    first,
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );

  assert.equal(effects, 1);
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.status, "failed");
  assert.equal(action?.correctionStrategy, "ABORT");
  assert.equal(action?.result, null);
  assert.equal(action?.attempts, 1);
});

test("a worker cannot finalize after its lease expires without a takeover caller", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let effects = 0;

  const run = runPersistentAction(
    key,
    "test.action",
    async () => {
      effects += 1;
      await blocked;
      return { value: "late" };
    },
    verifier,
    {
      leaseMs: 40,
      waitMs: 10,
      maxWaitMs: 1_000,
      renewLease: false,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  release();
  await assert.rejects(
    run,
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );

  assert.equal(effects, 1);
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.status, "failed");
  assert.equal(action?.result, null);
  assert.equal(action?.correctionStrategy, "ABORT");
});

test("idempotent takeover reuses one stable downstream effect", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const downstream = new Map<string, { value: string }>();
  let effects = 0;
  const execute = async (
    _input: undefined,
    context: { idempotencyKey: string; attempt: number },
  ) => {
    let result = downstream.get(context.idempotencyKey);
    if (!result) {
      effects += 1;
      result = { value: "canonical" };
      downstream.set(context.idempotencyKey, result);
    }
    if (context.attempt === 1) await firstBlocked;
    return result;
  };
  const options = {
    leaseMs: 40,
    waitMs: 10,
    maxWaitMs: 1_000,
    renewLease: false,
    expiredLeasePolicy: "idempotent-takeover" as const,
  };

  const first = runPersistentAction(
    key,
    "test.action",
    execute,
    verifier,
    options,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const takeover = await runPersistentAction(
    key,
    "test.action",
    execute,
    verifier,
    options,
  );
  releaseFirst();
  const staleWorker = await first;

  assert.equal(effects, 1);
  assert.deepEqual(takeover.result, { value: "canonical" });
  assert.deepEqual(staleWorker.result, { value: "canonical" });
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.deepEqual(action?.result, { value: "canonical" });
  assert.equal(action?.attempts, 2);
});

test("an expired final attempt terminates without exceeding maxAttempts", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = runPersistentAction(
    key,
    "test.action",
    async () => {
      await firstBlocked;
      return { value: "late" };
    },
    verifier,
    {
      leaseMs: 40,
      waitMs: 10,
      maxWaitMs: 1_000,
      maxAttempts: 1,
      renewLease: false,
      expiredLeasePolicy: "idempotent-takeover",
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "must-not-run" }),
      verifier,
      {
        leaseMs: 40,
        waitMs: 10,
        maxWaitMs: 1_000,
        maxAttempts: 1,
        expiredLeasePolicy: "idempotent-takeover",
      },
    ),
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );
  releaseFirst();
  await assert.rejects(
    first,
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );

  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.status, "failed");
  assert.equal(action?.correctionStrategy, "ABORT");
  assert.equal(action?.attempts, 1);
  assert.equal(action?.maxAttempts, 1);
});

test("a later caller cannot upgrade an action to idempotent takeover", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let effects = 0;
  const first = runPersistentAction(
    key,
    "test.action",
    async () => {
      effects += 1;
      await blocked;
      return { value: "original" };
    },
    verifier,
    {
      leaseMs: 40,
      waitMs: 10,
      maxWaitMs: 1_000,
      renewLease: false,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => {
        effects += 1;
        return { value: "duplicate" };
      },
      verifier,
      {
        leaseMs: 40,
        waitMs: 10,
        maxWaitMs: 1_000,
        expiredLeasePolicy: "idempotent-takeover",
      },
    ),
    IdempotencyConflictError,
  );
  release();
  await assert.rejects(
    first,
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );
  assert.equal(effects, 1);
});

test("verification failure stores evidence and marks the action failed", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const rejectingVerifier: EvidenceVerifier<
    { value: string },
    { observed: string }
  > = {
    capture: (result) => ({ observed: result.value }),
    verify: () => ({ valid: false, reason: "objective check failed" }),
  };

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "unverified" }),
      rejectingVerifier,
    ),
    VerificationFailedError,
  );

  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.status, "failed");
  assert.equal(action?.verificationStatus, "failed");
  assert.equal(action?.verificationError, "objective check failed");
  assert.deepEqual(action?.evidence, {
    action: "test.action",
    timestamp: (action?.evidence as { timestamp: string }).timestamp,
    status: "failed",
    inputHash: hash(undefined),
    expiredLeasePolicy: "abort",
    outputHash: hash({ value: "unverified" }),
    verificationStatus: "failed",
    proof: { observed: "unverified" },
    digestAlgorithm: "canonical-json-sha256-v1",
    integrity: {
      algorithm: "hmac-sha256",
      keyId: "session-secret:v1",
      mac: (action?.evidence as { integrity: { mac: string } }).integrity.mac,
    },
  });
  assert.equal(action?.result, null);
});

test("RETRY_SAME runs only when verification marks the same input retryable", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let verifications = 0;
  const inputs: string[] = [];
  const retryVerifier: EvidenceVerifier<{ value: string }, { digest: string }> = {
    capture: (result) => ({ digest: result.value }),
    verify: () => {
      verifications += 1;
      return verifications === 1
        ? { valid: false, reason: "transient verifier failure", retrySameAllowed: true }
        : { valid: true };
    },
  };

  const result = await runPersistentAction(
    key,
    "test.action",
    async (input: { value: string }) => {
      inputs.push(input.value);
      return input;
    },
    retryVerifier,
    {
      initialInput: { value: "same" },
      maxAttempts: 2,
      correctionPolicy: {
        decide: () => ({ strategy: "RETRY_SAME" }),
      },
    },
  );

  assert.deepEqual(result.result, { value: "same" });
  assert.deepEqual(inputs, ["same", "same"]);
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.attempts, 2);
  assert.equal((action?.correctionHistory as unknown[])?.length, 1);
});

test("RETRY_SAME is converted to ABORT when retrying unchanged input has no basis", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "invalid" }),
      {
        capture: (result) => ({ digest: result.value }),
        verify: () => ({ valid: false, reason: "permanent mismatch" }),
      },
      {
        correctionPolicy: {
          decide: () => ({ strategy: "RETRY_SAME" }),
        },
      },
    ),
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );

  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.attempts, 1);
  assert.equal(action?.correctionStrategy, "ABORT");
});

for (const strategy of ["RETRY_WITH_MODIFIED_INPUT", "REPLAN"] as const) {
  test(`${strategy} persists corrected input and preserves idempotency`, async () => {
    const key = `test-${randomUUID()}`;
    keys.push(key);
    let executions = 0;
    const correctingVerifier: EvidenceVerifier<
      { value: string },
      { digest: string }
    > = {
      capture: (result) => ({ digest: result.value }),
      verify: (result) => ({
        valid: result.value === "fixed",
        reason: "input must be corrected",
      }),
    };
    const options = {
      initialInput: { value: "bad" },
      maxAttempts: 2,
      correctionPolicy: {
        decide: () => ({
          strategy,
          input: { value: "fixed" },
          reason: "use corrected plan",
        }),
      },
    };

    const first = await runPersistentAction(
      key,
      "test.action",
      async (input: { value: string }) => {
        executions += 1;
        return input;
      },
      correctingVerifier,
      options,
    );
    const replay = await runPersistentAction(
      key,
      "test.action",
      async () => {
        executions += 1;
        throw new Error("completed correction must be replayed");
      },
      correctingVerifier,
      options,
    );

    assert.equal(executions, 2);
    assert.equal(first.replayed, false);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, { value: "fixed" });
  });
}

for (const strategy of ["REQUEST_HUMAN", "ABORT"] as const) {
  test(`${strategy} is terminal and idempotent`, async () => {
    const key = `test-${randomUUID()}`;
    keys.push(key);
    let executions = 0;
    const run = () =>
      runPersistentAction(
        key,
        "test.action",
        async () => {
          executions += 1;
          return { value: "invalid" };
        },
        {
          capture: (result) => ({ digest: result.value }),
          verify: () => ({ valid: false, reason: "needs terminal handling" }),
        },
        {
          correctionPolicy: {
            decide: () => ({ strategy, reason: "terminal decision" }),
          },
        },
      );

    await assert.rejects(
      run(),
      (error: unknown) =>
        error instanceof CorrectionRequiredError && error.strategy === strategy,
    );
    await assert.rejects(
      run(),
      (error: unknown) =>
        error instanceof CorrectionRequiredError && error.strategy === strategy,
    );
    assert.equal(executions, 1);
  });
}

test("retry limit is durable and blocks further execution with the same key", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  let executions = 0;
  const run = () =>
    runPersistentAction(
      key,
      "test.action",
      async () => {
        executions += 1;
        return { value: "still-invalid" };
      },
      {
        capture: (result) => ({ digest: result.value }),
        verify: () => ({
          valid: false,
          reason: "transient but persistent",
          retrySameAllowed: true,
        }),
      },
      {
        maxAttempts: 2,
        correctionPolicy: {
          decide: () => ({ strategy: "RETRY_SAME" }),
        },
      },
    );

  await assert.rejects(
    run(),
    (error: unknown) =>
      error instanceof CorrectionRequiredError && error.strategy === "ABORT",
  );
  await assert.rejects(run(), CorrectionRequiredError);
  assert.equal(executions, 2);

  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(action?.attempts, 2);
  assert.equal(action?.maxAttempts, 2);
  assert.equal(action?.correctionStrategy, "ABORT");
});

for (const decision of [
  "APPROVE",
  "REJECT",
  "APPROVE_ONCE",
  "APPROVE_FOR_TASK",
  "DEFER",
  "CANCEL",
] as const satisfies readonly HumanDecision[]) {
  test(`Human Gateway persists scoped ${decision}`, async () => {
    const key = `test-${randomUUID()}`;
    const action = await createActionAwaitingHuman(key);
    const decisionKey = `decision-${randomUUID()}`;
    const result = await submitHumanDecision({
      policyGrant: humanPolicyGrant(),
      actionId: action.id,
      idempotencyKey: decisionKey,
      decision,
      ttlMs: 60_000,
    });

    assert.equal(result.replayed, false);
    assert.equal(result.decision.actionId, action.id);
    assert.equal(result.decision.taskId, action.taskId);
    assert.equal(
      result.decision.scope,
      decision === "APPROVE_ONCE"
        ? "action_once"
        : decision === "APPROVE_FOR_TASK"
          ? "task_action"
          : "action",
    );

    const [updated] = await db
      .select()
      .from(agentActions)
      .where(eq(agentActions.id, action.id));
    assert.equal(
      updated?.correctionStrategy,
      decision === "DEFER"
        ? "REQUEST_HUMAN"
        : decision === "REJECT" || decision === "CANCEL"
          ? "ABORT"
          : "RETRY_SAME",
    );
    assert.equal(updated?.humanDecision, decision);
    assert.ok(updated?.humanDecisionExpiresAt);
  });
}

test("APPROVE_ONCE is consumed atomically by one resumed execution", async () => {
  const key = `test-${randomUUID()}`;
  const action = await createActionAwaitingHuman(key);
  await submitHumanDecision({
    policyGrant: humanPolicyGrant(),
    actionId: action.id,
    idempotencyKey: `decision-${randomUUID()}`,
    decision: "APPROVE_ONCE",
    ttlMs: 60_000,
  });

  let executions = 0;
  const resumed = await runPersistentAction(
    key,
    "test.human",
    async () => {
      executions += 1;
      return { value: "verified" };
    },
    verifier,
  );
  assert.equal(resumed.replayed, false);
  assert.equal(executions, 1);

  const [completed] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.id, action.id));
  assert.equal(completed?.status, "completed");
  assert.ok(completed?.humanDecisionConsumedAt);
});

test("expired approval cannot resume its action", async () => {
  const key = `test-${randomUUID()}`;
  const action = await createActionAwaitingHuman(key);
  await submitHumanDecision({
    policyGrant: humanPolicyGrant(),
    actionId: action.id,
    idempotencyKey: `decision-${randomUUID()}`,
    decision: "APPROVE",
    ttlMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 15));

  let executions = 0;
  await assert.rejects(
    runPersistentAction(
      key,
      "test.human",
      async () => {
        executions += 1;
        return { value: "must-not-run" };
      },
      verifier,
    ),
    (error: unknown) =>
      error instanceof CorrectionRequiredError &&
      error.strategy === "REQUEST_HUMAN" &&
      error.message === "Human approval expired",
  );
  assert.equal(executions, 0);
});

test("human decision replay is idempotent and cannot be rebound", async () => {
  const action = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const other = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const decisionKey = `decision-${randomUUID()}`;
  const input = {
    policyGrant: humanPolicyGrant(),
    actionId: action.id,
    idempotencyKey: decisionKey,
    decision: "DEFER" as const,
    ttlMs: 60_000,
  };
  const first = await submitHumanDecision(input);
  const replay = await submitHumanDecision({
    ...input,
    policyGrant: humanPolicyGrant(),
  });
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.decision.id, first.decision.id);

  await assert.rejects(
    submitHumanDecision({
      ...input,
      policyGrant: humanPolicyGrant(),
      actionId: other.id,
    }),
  );
  const decisions = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, decisionKey));
  assert.equal(decisions.length, 1);
});

test("concurrent replay returns the same persisted human decision", async () => {
  const action = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const decisionKey = `decision-${randomUUID()}`;
  const first = await submitHumanDecision({
    policyGrant: humanPolicyGrant(),
    actionId: action.id,
    idempotencyKey: decisionKey,
    decision: "DEFER",
    ttlMs: 60_000,
  });

  const [replayA, replayB] = await Promise.all([
    submitHumanDecision({
      policyGrant: humanPolicyGrant(),
      actionId: action.id,
      idempotencyKey: decisionKey,
      decision: "DEFER",
      ttlMs: 60_000,
    }),
    submitHumanDecision({
      policyGrant: humanPolicyGrant(),
      actionId: action.id,
      idempotencyKey: decisionKey,
      decision: "DEFER",
      ttlMs: 60_000,
    }),
  ]);

  assert.equal(replayA.replayed, true);
  assert.equal(replayB.replayed, true);
  assert.equal(replayA.decision.id, first.decision.id);
  assert.equal(replayB.decision.id, first.decision.id);

  const decisions = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, decisionKey));
  assert.equal(decisions.length, 1);
});

test("concurrent first human decisions create once and replay deterministically", async () => {
  const action = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const decisionKey = `decision-${randomUUID()}`;
  const input = {
    policyGrant: humanPolicyGrant(),
    actionId: action.id,
    idempotencyKey: decisionKey,
    decision: "DEFER" as const,
    ttlMs: 60_000,
  };
  const before = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, decisionKey));
  assert.equal(before.length, 0);

  const [first, second] = await Promise.all([
    submitHumanDecision(input),
    submitHumanDecision({
      ...input,
      policyGrant: humanPolicyGrant(),
    }),
  ]);

  assert.deepEqual(
    [first.replayed, second.replayed].sort(),
    [false, true],
  );
  assert.equal(first.decision.id, second.decision.id);
  const decisions = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, decisionKey));
  assert.equal(decisions.length, 1);
});

test("concurrent first human decisions with different scope conflict", async () => {
  const action = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const other = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const decisionKey = `decision-${randomUUID()}`;

  const results = await Promise.allSettled([
    submitHumanDecision({
      policyGrant: humanPolicyGrant(),
      actionId: action.id,
      idempotencyKey: decisionKey,
      decision: "APPROVE_ONCE",
      ttlMs: 60_000,
    }),
    submitHumanDecision({
      policyGrant: humanPolicyGrant(),
      actionId: other.id,
      idempotencyKey: decisionKey,
      decision: "APPROVE_FOR_TASK",
      ttlMs: 60_000,
    }),
  ]);

  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const rejected = results.find((result) => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected");
  assert.ok(rejected.reason instanceof HumanDecisionConflictError);
  const decisions = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, decisionKey));
  assert.equal(decisions.length, 1);
});

test("approval scoped to one action cannot resume another action", async () => {
  const approvedKey = `test-${randomUUID()}`;
  const blockedKey = `test-${randomUUID()}`;
  const approved = await createActionAwaitingHuman(approvedKey);
  await createActionAwaitingHuman(blockedKey);
  await submitHumanDecision({
    policyGrant: humanPolicyGrant(),
    actionId: approved.id,
    idempotencyKey: `decision-${randomUUID()}`,
    decision: "APPROVE_FOR_TASK",
    ttlMs: 60_000,
  });

  let blockedExecutions = 0;
  await assert.rejects(
    runPersistentAction(
      blockedKey,
      "test.human",
      async () => {
        blockedExecutions += 1;
        return { value: "bypass" };
      },
      verifier,
    ),
    (error: unknown) =>
      error instanceof CorrectionRequiredError &&
      error.strategy === "REQUEST_HUMAN",
  );
  assert.equal(blockedExecutions, 0);
});

test("Human Gateway rejects forged policy grant before database access", async () => {
  const action = await createActionAwaitingHuman(`test-${randomUUID()}`);
  const decisionKey = `decision-${randomUUID()}`;
  await assert.rejects(
    submitHumanDecision({
      policyGrant: { actionName: "human.decision" },
      actionId: action.id,
      idempotencyKey: decisionKey,
      decision: "APPROVE",
      ttlMs: 60_000,
    }),
    HumanGatewayBypassError,
  );

  const decisions = await db
    .select()
    .from(humanActionDecisions)
    .where(eq(humanActionDecisions.idempotencyKey, decisionKey));
  assert.equal(decisions.length, 0);
  const [unchanged] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.id, action.id));
  assert.equal(unchanged?.correctionStrategy, "REQUEST_HUMAN");
});

test("production code cannot bypass the Human Gateway", () => {
  const sourceRoot = join(process.cwd(), "src");
  const allowed = new Set([
    "modules/human/human-gateway.ts",
    "modules/runner/persistent-runner.ts",
  ]);
  const violations: string[] = [];

  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const sourcePath = relative(sourceRoot, path);
      if (allowed.has(sourcePath)) continue;
      const source = readFileSync(path, "utf8");
      if (
        /\bhumanActionDecisions\b/.test(source) ||
        /\bhumanDecision(?:ExpiresAt|ConsumedAt)?\b/.test(source)
      ) {
        violations.push(sourcePath);
      }
    }
  };

  visit(sourceRoot);
  assert.deepEqual(
    violations,
    [],
    `Human Gateway bypass detected in: ${violations.join(", ")}`,
  );
});

test("production code cannot bypass the Action Gateway", () => {
  const sourceRoot = join(process.cwd(), "src");
  const gatewayPath = "modules/actions/action-gateway.ts";
  const internalPaths = new Set([
    gatewayPath,
    "modules/runner/persistent-runner.ts",
    "modules/verification/agent-message-verifier.ts",
  ]);
  const violations: string[] = [];

  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;

      const sourcePath = relative(sourceRoot, path);
      if (internalPaths.has(sourcePath)) continue;
      const source = readFileSync(path, "utf8");
       const importsRunner =
         /import(?!\s+type\b)[\s\S]*?from\s+["'][^"']*runner\/persistent-runner["']/.test(
           source,
         );
       const importsExecutor =
         /import(?!\s+type\b)[\s\S]*?from\s+["'][^"']*agent\/service["']/.test(source);
       const callsInternal =
         /\b(runPersistentAction|handleAgentMessage)\s*\(/.test(source) &&
         sourcePath !== "modules/agent/service.ts";
       if (importsRunner || importsExecutor || callsInternal) {
        violations.push(sourcePath);
      }
    }
  };

  visit(sourceRoot);
  assert.deepEqual(
    violations,
    [],
    `Action Gateway bypass detected in: ${violations.join(", ")}`,
  );
});

test("database rejects completed actions without verified evidence", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const [task] = await db.insert(agentTasks).values({ idempotencyKey: key }).returning();
  assert.ok(task);

  await assert.rejects(
    db.insert(agentActions).values({
      taskId: task.id,
      name: "test.action",
      idempotencyKey: key,
      status: "completed",
      result: { value: "bypass" },
      verificationStatus: "not_run",
    }),
  );
});

test("replay denies a completed action with unverifiable evidence", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const [task] = await db.insert(agentTasks).values({ idempotencyKey: key }).returning();
  assert.ok(task);
  await db.insert(agentActions).values({
    taskId: task.id,
    name: "test.action",
    idempotencyKey: key,
    status: "completed",
    result: { value: "tampered" },
    evidence: {
      action: "test.action",
      inputHash: hash(undefined),
      expiredLeasePolicy: "abort",
      status: "completed",
      verificationStatus: "verified",
      outputHash: "not-the-result-hash",
      proof: { digest: "not-an-audit-envelope" },
    },
    verificationStatus: "verified",
  });

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "must-not-run" }),
      verifier,
    ),
    VerificationFailedError,
  );
});

test("replay accepts evidence created and authenticated by the runner", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const first = await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "authentic" }),
    verifier,
  );
  const replay = await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "must-not-run" }),
    verifier,
  );

  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, { value: "authentic" });
});

test("replay rejects a database-author tampering with the result", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "authentic" }),
    verifier,
  );
  await db
    .update(agentActions)
    .set({ result: { value: "forged" } })
    .where(eq(agentActions.idempotencyKey, key));

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "must-not-run" }),
      verifier,
    ),
    VerificationFailedError,
  );
});

test("replay rejects a database-author tampering with outputHash", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "authentic" }),
    verifier,
  );
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  await db
    .update(agentActions)
    .set({
      evidence: {
        ...(action.evidence as Record<string, unknown>),
        outputHash: hash({ value: "forged" }),
      },
    })
    .where(eq(agentActions.id, action.id));

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "must-not-run" }),
      verifier,
    ),
    VerificationFailedError,
  );
});

test("replay rejects a database-author tampering with evidence proof", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "authentic" }),
    verifier,
  );
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  await db
    .update(agentActions)
    .set({
      evidence: {
        ...(action.evidence as Record<string, unknown>),
        proof: { digest: "forged" },
      },
    })
    .where(eq(agentActions.id, action.id));

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "must-not-run" }),
      verifier,
    ),
    VerificationFailedError,
  );
});

test("forged verified status cannot authenticate failed evidence", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const rejectingVerifier: EvidenceVerifier<
    { value: string },
    { observed: string }
  > = {
    capture: (result) => ({ observed: result.value }),
    verify: () => ({ valid: false, reason: "objective check failed" }),
  };
  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "unverified" }),
      rejectingVerifier,
    ),
    VerificationFailedError,
  );
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.ok(action);
  await db
    .update(agentActions)
    .set({
      status: "completed",
      result: { value: "unverified" },
      verificationStatus: "verified",
      evidence: {
        ...(action.evidence as Record<string, unknown>),
        status: "completed",
        verificationStatus: "verified",
      },
    })
    .where(eq(agentActions.id, action.id));

  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => ({ value: "must-not-run" }),
      verifier,
    ),
    VerificationFailedError,
  );
});

test("missing integrity key fails before persistence or execution", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const previousSecret = process.env.SESSION_SECRET;
  delete process.env.SESSION_SECRET;
  let executions = 0;
  try {
    await assert.rejects(
      runPersistentAction(
        key,
        "test.action",
        async () => {
          executions += 1;
          return { value: "must-not-run" };
        },
        verifier,
      ),
      VerificationFailedError,
    );
  } finally {
    if (previousSecret === undefined) {
      delete process.env.SESSION_SECRET;
    } else {
      process.env.SESSION_SECRET = previousSecret;
    }
  }

  assert.equal(executions, 0);
  const actions = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(actions.length, 0);
});

test("demoting authenticated completed state cannot trigger re-execution", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "authentic" }),
    verifier,
  );
  await db
    .update(agentActions)
    .set({
      status: "pending",
      verificationStatus: "not_run",
    })
    .where(eq(agentActions.idempotencyKey, key));

  let executions = 0;
  await assert.rejects(
    runPersistentAction(
      key,
      "test.action",
      async () => {
        executions += 1;
        return { value: "must-not-run" };
      },
      verifier,
    ),
    VerificationFailedError,
  );
  assert.equal(executions, 0);
});

test("a fresh process replays only the persisted verified result after restart", () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const helper = join(process.cwd(), "node_modules/.cache/restart-helper.cjs");

  const first = spawnSync(process.execPath, [helper, key, "execute"], {
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout.trim()), {
    replayed: false,
    result: { value: "before-restart" },
  });

  const second = spawnSync(process.execPath, [helper, key, "replay"], {
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout.trim()), {
    replayed: true,
    result: { value: "before-restart" },
  });
});

test("a fresh process replays a multi-field JSONB result with a Date", () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const helper = join(process.cwd(), "node_modules/.cache/restart-helper.cjs");

  const first = spawnSync(process.execPath, [helper, key, "multi"], {
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(first.status, 0, first.stderr);
  const firstPayload = JSON.parse(first.stdout.trim());
  assert.equal(firstPayload.replayed, false);
  assert.equal(firstPayload.result.value, "before-restart");
  assert.equal(firstPayload.result.occurredAt, "2026-09-04T00:00:00.000Z");

  const second = spawnSync(process.execPath, [helper, key, "multi-replay"], {
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout.trim());
  assert.equal(secondPayload.replayed, true);
  assert.deepEqual(secondPayload.result, {
    value: "before-restart",
    nested: { z: 3, a: 1 },
    items: ["one", "two"],
    occurredAt: "2026-09-04T00:00:00.000Z",
  });
});

test("Action Gateway rejects a forged policy grant", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);

  await assert.rejects(
    executeAgentMessageAction({
      policyGrant: { actionName: "agent.message" },
      idempotencyKey: key,
      message: "bypass",
      memory: {
        recentMessages: [],
        relevantNotes: [],
        preferences: [],
        projects: [],
      },
    }),
    PolicyBypassError,
  );

  const actions = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.equal(actions.length, 0);
});

test("Action Gateway rejects a reused key with a different message payload", async () => {
  const key = `test-${randomUUID()}`;
  keys.push(key);
  const policy = evaluateActionPolicy("agent.message");
  assert.equal(policy.decision, "allow");
  if (policy.decision !== "allow") throw new Error("Agent message policy denied");
  const memory = {
    recentMessages: [],
    relevantNotes: [],
    preferences: [],
    projects: [],
  };

  const first = await executeAgentMessageAction({
    policyGrant: policy.grant,
    idempotencyKey: key,
    message: "pierwsza wiadomość",
    memory,
  });
  assert.ok(first.reply);

  await assert.rejects(
    executeAgentMessageAction({
      policyGrant: policy.grant,
      idempotencyKey: key,
      message: "inna wiadomość",
      memory,
    }),
    IdempotencyConflictError,
  );
});