import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { agentActions, agentTasks, db } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  executeAgentMessageAction,
  PolicyBypassError,
} from "../actions/action-gateway";
import {
  runPersistentAction,
  VerificationFailedError,
  type EvidenceVerifier,
} from "./persistent-runner";

const keys: string[] = [];
const verifier: EvidenceVerifier<{ value: string }, { digest: string }> = {
  capture: (result) => ({ digest: result.value }),
  verify: (result, evidence) => ({
    valid: evidence.digest === result.value,
    reason: "digest mismatch",
  }),
};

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
  assert.deepEqual(action?.evidence, { digest: "stored" });
  assert.equal(action?.verificationStatus, "verified");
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

test("an expired worker cannot overwrite the takeover result", async () => {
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
      return { value: "stale" };
    },
    verifier,
    { leaseMs: 40, waitMs: 10, maxWaitMs: 1_000, renewLease: false },
  );

  await new Promise((resolve) => setTimeout(resolve, 80));
  const takeover = await runPersistentAction(
    key,
    "test.action",
    async () => ({ value: "canonical" }),
    verifier,
    { leaseMs: 40, waitMs: 10, maxWaitMs: 1_000 },
  );
  releaseFirst();
  const staleWorker = await first;

  assert.deepEqual(takeover.result, { value: "canonical" });
  assert.deepEqual(staleWorker.result, { value: "canonical" });
  const [action] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, key));
  assert.deepEqual(action?.result, { value: "canonical" });
  assert.equal(action?.attempts, 2);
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
  assert.deepEqual(action?.evidence, { observed: "unverified" });
  assert.equal(action?.result, null);
});

test("production code cannot bypass the Action Gateway", () => {
  const sourceRoot = join(process.cwd(), "src");
  const gatewayPath = "modules/actions/action-gateway.ts";
  const internalPaths = new Set([
    gatewayPath,
    "modules/agent/service.ts",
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
      if (internalPaths.has(sourcePath)) continue;
      const source = readFileSync(path, "utf8");
      if (/\b(runPersistentAction|handleAgentMessage)\b/.test(source)) {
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