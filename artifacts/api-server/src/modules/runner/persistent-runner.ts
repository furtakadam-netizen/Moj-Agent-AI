import { agentActions, agentTasks, db } from "@workspace/db";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const LEASE_MS = 5 * 60_000;
const WAIT_MS = 50;
const MAX_WAIT_MS = 10_000;

const sleep = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export interface PersistentRunResult<T> {
  taskId: string;
  actionId: string;
  result: T;
  replayed: boolean;
}

export class ActionInProgressError extends Error {
  constructor() {
    super("Persistent action is still executing");
    this.name = "ActionInProgressError";
  }
}

interface RunnerOptions {
  leaseMs?: number;
  waitMs?: number;
  maxWaitMs?: number;
  renewLease?: boolean;
}

export async function runPersistentAction<T>(
  idempotencyKey: string,
  actionName: string,
  execute: () => Promise<T>,
  options: RunnerOptions = {},
): Promise<PersistentRunResult<T>> {
  const leaseMs = options.leaseMs ?? LEASE_MS;
  const waitMs = options.waitMs ?? WAIT_MS;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const [insertedTask] = await db
    .insert(agentTasks)
    .values({ idempotencyKey })
    .onConflictDoNothing({ target: agentTasks.idempotencyKey })
    .returning();

  const task =
    insertedTask ??
    (
      await db
        .select()
        .from(agentTasks)
        .where(eq(agentTasks.idempotencyKey, idempotencyKey))
        .limit(1)
    )[0];

  if (!task) throw new Error("Could not create or load persistent task");

  await db
    .insert(agentActions)
    .values({ taskId: task.id, name: actionName, idempotencyKey })
    .onConflictDoNothing({ target: agentActions.idempotencyKey });

  const startedWaitingAt = Date.now();

  while (Date.now() - startedWaitingAt < maxWaitMs) {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const executionToken = randomUUID();
    const [claimed] = await db
      .update(agentActions)
      .set({
        status: "executing",
        attempts: sql`${agentActions.attempts} + 1`,
        executionToken,
        leaseExpiresAt,
        error: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentActions.idempotencyKey, idempotencyKey),
          or(
            inArray(agentActions.status, ["pending", "failed"]),
            and(
              eq(agentActions.status, "executing"),
              lt(agentActions.leaseExpiresAt, now),
            ),
          ),
        ),
      )
      .returning();

    if (claimed) {
      const renewal =
        options.renewLease === false
          ? undefined
          : setInterval(() => {
              void db
                .update(agentActions)
                .set({
                  leaseExpiresAt: new Date(Date.now() + leaseMs),
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(agentActions.id, claimed.id),
                    eq(agentActions.executionToken, executionToken),
                    eq(agentActions.status, "executing"),
                  ),
                );
            }, Math.max(10, Math.floor(leaseMs / 3)));
      renewal?.unref();

      try {
        const result = await execute();
        const [completed] = await db
          .update(agentActions)
          .set({
            status: "completed",
            result,
            executionToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentActions.id, claimed.id),
              eq(agentActions.executionToken, executionToken),
              eq(agentActions.status, "executing"),
            ),
          )
          .returning();
        if (completed) {
          return { taskId: task.id, actionId: claimed.id, result, replayed: false };
        }
      } catch (error) {
        const [failed] = await db
          .update(agentActions)
          .set({
            status: "failed",
            error: error instanceof Error ? error.message : "Unknown execution error",
            executionToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentActions.id, claimed.id),
              eq(agentActions.executionToken, executionToken),
              eq(agentActions.status, "executing"),
            ),
          )
          .returning();
        if (failed) throw error;
      } finally {
        if (renewal) clearInterval(renewal);
      }
    }

    const [existing] = await db
      .select()
      .from(agentActions)
      .where(eq(agentActions.idempotencyKey, idempotencyKey))
      .limit(1);

    if (existing?.status === "completed") {
      return {
        taskId: task.id,
        actionId: existing.id,
        result: existing.result as T,
        replayed: true,
      };
    }

    await sleep(waitMs);
  }

  throw new ActionInProgressError();
}