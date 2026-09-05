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
import { agentActions } from "./agent-runner";

export const PLAN_STATUS = {
  PLANNING: "PLANNING",
  READY: "READY",
  EXECUTING: "EXECUTING",
  WAITING_HUMAN: "WAITING_HUMAN",
  WAITING_LOCAL: "WAITING_LOCAL",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
} as const;

export type PlanStatus = (typeof PLAN_STATUS)[keyof typeof PLAN_STATUS];

export const PLAN_STEP_STATUS = {
  PENDING: "PENDING",
  READY: "READY",
  EXECUTING: "EXECUTING",
  WAITING_HUMAN: "WAITING_HUMAN",
  WAITING_LOCAL: "WAITING_LOCAL",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  SKIPPED: "SKIPPED",
  CANCELLED: "CANCELLED",
} as const;

export type PlanStepStatus =
  (typeof PLAN_STEP_STATUS)[keyof typeof PLAN_STEP_STATUS];

export const PLAN_STEP_TYPE = {
  TOOL: "tool",
  SYNTHESIS: "synthesis",
  HUMAN_ACTION: "human_action",
  LOCAL_ACTION: "local_action",
} as const;

export type PlanStepType = (typeof PLAN_STEP_TYPE)[keyof typeof PLAN_STEP_TYPE];

export const agentPlans = pgTable(
  "agent_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    idempotencyKey: text("idempotency_key").notNull(),
    ownerScope: text("owner_scope").notNull().default("anonymous"),
    status: text("status").notNull().default(PLAN_STATUS.PLANNING),
    originalRequest: text("original_request").notNull(),
    memoryContext: jsonb("memory_context"),
    planVersion: integer("plan_version").notNull().default(1),
    currentStep: integer("current_step").notNull().default(0),
    decisionCount: integer("decision_count").notNull().default(0),
    executionStartedAt: timestamp("execution_started_at", { withTimezone: true }),
    finalResult: jsonb("final_result"),
    failureInfo: jsonb("failure_info"),
    cancellationInfo: jsonb("cancellation_info"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("agent_plans_idempotency_key_uidx").on(table.idempotencyKey),
    index("agent_plans_owner_scope_idx").on(table.ownerScope),
    check(
      "agent_plans_valid_status",
      sql`${table.status} IN ('PLANNING', 'READY', 'EXECUTING', 'WAITING_HUMAN', 'WAITING_LOCAL', 'COMPLETED', 'FAILED', 'CANCELLED')`,
    ),
    check(
      "agent_plans_current_step_nonnegative",
      sql`${table.currentStep} >= 0`,
    ),
    check(
      "agent_plans_decision_count_nonnegative",
      sql`${table.decisionCount} >= 0`,
    ),
  ],
);

export const agentPlanSteps = pgTable(
  "agent_plan_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => agentPlans.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    stepType: text("step_type").notNull().default(PLAN_STEP_TYPE.TOOL),
    toolName: text("tool_name").notNull(),
    input: jsonb("input"),
    dependencies: jsonb("dependencies").notNull().default([]),
    status: text("status").notNull().default(PLAN_STEP_STATUS.PENDING),
    attempt: integer("attempt").notNull().default(0),
    result: jsonb("result"),
    error: text("error"),
    actionId: uuid("action_id").references(() => agentActions.id, {
      onDelete: "set null",
    }),
    evidenceId: text("evidence_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("agent_plan_steps_plan_sequence_uidx").on(
      table.planId,
      table.sequence,
    ),
    index("agent_plan_steps_plan_id_idx").on(table.planId),
    check(
      "agent_plan_steps_valid_type",
      sql`${table.stepType} IN ('tool', 'synthesis', 'human_action', 'local_action')`,
    ),
    check(
      "agent_plan_steps_valid_status",
      sql`${table.status} IN ('PENDING', 'READY', 'EXECUTING', 'WAITING_HUMAN', 'WAITING_LOCAL', 'COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED')`,
    ),
    check(
      "agent_plan_steps_sequence_positive",
      sql`${table.sequence} >= 1`,
    ),
    check(
      "agent_plan_steps_attempt_nonnegative",
      sql`${table.attempt} >= 0`,
    ),
  ],
);

export const localDevices = pgTable(
  "local_devices",
  {
    deviceId: uuid("device_id").primaryKey().defaultRandom(),
    ownerScope: text("owner_scope").notNull().default("anonymous"),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    status: text("status").notNull().default("OFFLINE"),
    capabilities: jsonb("capabilities").notNull().default([]),
    authTokenHash: text("auth_token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("local_devices_auth_token_hash_uidx").on(table.authTokenHash),
    index("local_devices_owner_scope_idx").on(table.ownerScope),
    check(
      "local_devices_valid_status",
      sql`${table.status} IN ('ONLINE', 'OFFLINE', 'DISABLED')`,
    ),
  ],
);

export const localActions = pgTable(
  "local_actions",
  {
    actionId: uuid("action_id").primaryKey().defaultRandom(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => agentPlans.id, { onDelete: "cascade" }),
    stepId: uuid("step_id")
      .notNull()
      .references(() => agentPlanSteps.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => localDevices.deviceId, { onDelete: "restrict" }),
    ownerScope: text("owner_scope").notNull().default("anonymous"),
    capability: text("capability").notNull(),
    input: jsonb("input").notNull(),
    status: text("status").notNull().default("QUEUED"),
    idempotencyKey: text("idempotency_key").notNull(),
    attempts: integer("attempts").notNull().default(0),
    executionToken: text("execution_token"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    result: jsonb("result"),
    error: text("error"),
    evidence: jsonb("evidence"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("local_actions_idempotency_key_uidx").on(table.idempotencyKey),
    index("local_actions_device_queue_idx").on(table.deviceId, table.status, table.createdAt),
    index("local_actions_plan_id_idx").on(table.planId),
    check(
      "local_actions_valid_status",
      sql`${table.status} IN ('QUEUED', 'CLAIMED', 'COMPLETED', 'FAILED', 'CANCELLED')`,
    ),
    check(
      "local_actions_attempts_nonnegative",
      sql`${table.attempts} >= 0`,
    ),
    check(
      "local_actions_completed_fields",
      sql`${table.status} NOT IN ('COMPLETED', 'FAILED') OR ${table.completedAt} IS NOT NULL`,
    ),
  ],
);

export const humanActionRequests = pgTable(
  "human_action_requests",
  {
    requestId: uuid("request_id").primaryKey().defaultRandom(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => agentPlans.id, { onDelete: "cascade" }),
    stepId: uuid("step_id")
      .notNull()
      .references(() => agentPlanSteps.id, { onDelete: "cascade" }),
    actionId: uuid("action_id")
      .notNull()
      .references(() => agentActions.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().default("HUMAN_ACTION"),
    status: text("status").notNull().default("WAITING"),
    instruction: text("instruction").notNull(),
    reason: text("reason").notNull(),
    expectedResult: text("expected_result").notNull(),
    result: jsonb("result"),
    completionIdempotencyKey: text("completion_idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("human_action_requests_action_uidx").on(table.actionId),
    uniqueIndex("human_action_requests_completion_key_uidx").on(
      table.completionIdempotencyKey,
    ),
    index("human_action_requests_plan_status_idx").on(table.planId, table.status),
    check(
      "human_action_requests_valid_kind",
      sql`${table.kind} = 'HUMAN_ACTION'`,
    ),
    check(
      "human_action_requests_valid_status",
      sql`${table.status} IN ('WAITING', 'COMPLETED', 'CANCELLED')`,
    ),
    check(
      "human_action_requests_completed_fields",
      sql`${table.status} <> 'COMPLETED' OR (${table.result} IS NOT NULL AND ${table.completedAt} IS NOT NULL AND ${table.completionIdempotencyKey} IS NOT NULL)`,
    ),
  ],
);

export const agentPlanDecisions = pgTable(
  "agent_plan_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => agentPlans.id, { onDelete: "cascade" }),
    stepId: uuid("step_id").references(() => agentPlanSteps.id, {
      onDelete: "set null",
    }),
    sequence: integer("sequence").notNull(),
    decision: text("decision").notNull(),
    toolName: text("tool_name"),
    input: jsonb("input"),
    reason: text("reason"),
    response: text("response"),
    humanRequest: text("human_request"),
    source: text("source").notNull().default("model"),
    actionId: uuid("action_id").references(() => agentActions.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("agent_plan_decisions_plan_sequence_uidx").on(
      table.planId,
      table.sequence,
    ),
    index("agent_plan_decisions_plan_id_idx").on(table.planId),
    check(
      "agent_plan_decisions_valid_decision",
      sql`${table.decision} IN ('tool_call', 'capability_call', 'final', 'human_required')`,
    ),
    check(
      "agent_plan_decisions_valid_source",
      sql`${table.source} IN ('model', 'fallback')`,
    ),
    check(
      "agent_plan_decisions_sequence_positive",
      sql`${table.sequence} >= 1`,
    ),
  ],
);