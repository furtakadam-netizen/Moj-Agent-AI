import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const agentTasks = pgTable(
  "agent_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("agent_tasks_idempotency_key_uidx").on(table.idempotencyKey)],
);

export const agentActions = pgTable(
  "agent_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    executionToken: text("execution_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    result: jsonb("result"),
    evidence: jsonb("evidence"),
    verificationStatus: text("verification_status").notNull().default("not_run"),
    verificationError: text("verification_error"),
    correctionStrategy: text("correction_strategy"),
    correctionInput: jsonb("correction_input"),
    correctionHistory: jsonb("correction_history").notNull().default([]),
    humanDecision: text("human_decision"),
    humanDecisionExpiresAt: timestamp("human_decision_expires_at", {
      withTimezone: true,
    }),
    humanDecisionConsumedAt: timestamp("human_decision_consumed_at", {
      withTimezone: true,
    }),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("agent_actions_idempotency_key_uidx").on(table.idempotencyKey),
    index("agent_actions_task_id_idx").on(table.taskId),
    check(
      "agent_actions_completed_requires_verified_evidence",
      sql`${table.status} <> 'completed' OR (${table.verificationStatus} = 'verified' AND ${table.evidence} IS NOT NULL AND ${table.result} IS NOT NULL)`,
    ),
    check(
      "agent_actions_attempts_within_limit",
      sql`${table.attempts} >= 0 AND ${table.maxAttempts} >= 1 AND ${table.attempts} <= ${table.maxAttempts}`,
    ),
  ],
);

export const humanActionDecisions = pgTable(
  "human_action_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actionId: uuid("action_id")
      .notNull()
      .references(() => agentActions.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    decision: text("decision").notNull(),
    scope: text("scope").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("human_action_decisions_idempotency_key_uidx").on(
      table.idempotencyKey,
    ),
    index("human_action_decisions_action_id_idx").on(table.actionId),
    check(
      "human_action_decisions_valid_decision",
      sql`${table.decision} IN ('APPROVE', 'REJECT', 'APPROVE_ONCE', 'APPROVE_FOR_TASK', 'DEFER', 'CANCEL')`,
    ),
    check(
      "human_action_decisions_valid_scope",
      sql`${table.scope} IN ('action', 'action_once', 'task_action')`,
    ),
    check(
      "human_action_decisions_expire",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);