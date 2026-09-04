import {
  db,
  localActions,
  localDevices,
  agentPlanSteps,
  agentPlans,
  PLAN_STEP_STATUS,
  PLAN_STATUS,
  type PlanStepStatus,
} from "@workspace/db";
import { and, asc, eq, lt, or, sql } from "drizzle-orm";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { canonicalDigest, canonicalJson } from "../../lib/canonical-json";
import { isValidPolicyGrant, type PolicyGrant } from "../policy/policy-engine";

const OWNER_SCOPE = "anonymous";
const LOCAL_LEASE_MS = 5 * 60_000;
const MAX_DEVICE_NAME = 120;

export const LOCAL_CAPABILITIES = ["local.echo", "local.system_info"] as const;
export type LocalCapability = (typeof LOCAL_CAPABILITIES)[number];

export const LocalEchoInput = z.object({
  deviceId: z.string().uuid(),
  value: z.unknown(),
});

export const LocalSystemInfoInput = z.object({
  deviceId: z.string().uuid(),
});

export const RegisterLocalDeviceBody = z.object({
  name: z.string().trim().min(1).max(MAX_DEVICE_NAME),
  platform: z.string().trim().min(1).max(80),
  capabilities: z.array(z.string().trim().min(1).max(100)).max(50),
  ownerScope: z.literal(OWNER_SCOPE).default(OWNER_SCOPE),
});

export const LocalHeartbeatBody = z.object({
  platform: z.string().trim().min(1).max(80).optional(),
  capabilities: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
});

export const LocalActionResultBody = z.object({
  claimToken: z.string().min(32).max(256),
  status: z.enum(["COMPLETED", "FAILED"]),
  result: z.unknown().optional(),
  error: z.string().trim().min(1).max(2_000).optional(),
});

export class LocalDeviceNotFoundError extends Error {
  constructor() {
    super("Local device not found");
    this.name = "LocalDeviceNotFoundError";
  }
}

export class LocalDeviceAuthError extends Error {
  constructor() {
    super("Local device authentication failed");
    this.name = "LocalDeviceAuthError";
  }
}

export class LocalActionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalActionConflictError";
  }
}

const hashSecret = (secret: string): Buffer =>
  createHash("sha256").update(secret).digest();

const tokenMatchesHash = (token: string, storedHash: string): boolean => {
  const tokenHash = hashSecret(token);
  const storedHashBuffer = Buffer.from(storedHash, "hex");
  return (
    storedHashBuffer.length === tokenHash.length &&
    timingSafeEqual(tokenHash, storedHashBuffer)
  );
};

const getBearerToken = (authorization: string | undefined): string | null => {
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length).trim();
  return token.length >= 32 ? token : null;
};

export function bearerTokenFromHeader(authorization: string | undefined): string {
  const token = getBearerToken(authorization);
  if (!token) throw new LocalDeviceAuthError();
  return token;
}

export async function registerLocalDevice(input: z.infer<typeof RegisterLocalDeviceBody>) {
  const token = randomBytes(32).toString("base64url");
  const [device] = await db
    .insert(localDevices)
    .values({
      ownerScope: OWNER_SCOPE,
      name: input.name,
      platform: input.platform,
      status: "ONLINE",
      capabilities: input.capabilities,
      authTokenHash: hashSecret(token).toString("hex"),
      lastSeenAt: new Date(),
    })
    .returning();
  if (!device) throw new Error("Local device registration failed");
  return { device, token };
}

async function authenticatedDevice(deviceId: string, token: string) {
  const [device] = await db
    .select()
    .from(localDevices)
    .where(eq(localDevices.deviceId, deviceId))
    .limit(1);
  if (!device || device.status === "DISABLED" || !tokenMatchesHash(token, device.authTokenHash)) {
    throw new LocalDeviceAuthError();
  }
  return device;
}

export async function heartbeatLocalDevice(
  deviceId: string,
  token: string,
  input: z.infer<typeof LocalHeartbeatBody>,
) {
  await authenticatedDevice(deviceId, token);
  const [device] = await db
    .update(localDevices)
    .set({
      status: "ONLINE",
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
      lastSeenAt: new Date(),
    })
    .where(eq(localDevices.deviceId, deviceId))
    .returning();
  if (!device) throw new LocalDeviceAuthError();
  return device;
}

export async function queueLocalAction(input: {
  policyGrant: PolicyGrant;
  planId: string;
  stepId: string;
  deviceId: string;
  capability: string;
  actionInput: unknown;
  idempotencyKey: string;
}) {
  if (!isValidPolicyGrant(input.policyGrant, input.capability)) {
    throw new LocalActionConflictError("Local capability is not allowed by Policy Engine");
  }
  if (!LOCAL_CAPABILITIES.includes(input.capability as LocalCapability)) {
    throw new LocalActionConflictError("Unsupported local capability");
  }
  const [device] = await db
    .select()
    .from(localDevices)
    .where(eq(localDevices.deviceId, input.deviceId))
    .limit(1);
  if (!device || device.status === "DISABLED") {
    throw new LocalActionConflictError("Local device is not available");
  }
  const advertisedCapabilities = Array.isArray(device.capabilities)
    ? device.capabilities.filter((value): value is string => typeof value === "string")
    : [];
  if (!advertisedCapabilities.includes(input.capability)) {
    throw new LocalActionConflictError(
      `Device does not advertise capability ${input.capability}`,
    );
  }
  const [existing] = await db
    .select()
    .from(localActions)
    .where(eq(localActions.idempotencyKey, input.idempotencyKey))
    .limit(1);
  if (existing) {
    if (
      existing.planId !== input.planId ||
      existing.stepId !== input.stepId ||
      existing.deviceId !== input.deviceId ||
      existing.capability !== input.capability ||
      canonicalDigest(existing.input) !== canonicalDigest(input.actionInput)
    ) {
      throw new LocalActionConflictError("Local action idempotency key is already bound");
    }
    return { action: existing, replayed: true as const };
  }
  const [action] = await db
    .insert(localActions)
    .values({
      planId: input.planId,
      stepId: input.stepId,
      deviceId: input.deviceId,
      ownerScope: device.ownerScope,
      capability: input.capability,
      input: input.actionInput,
      status: "QUEUED",
      idempotencyKey: input.idempotencyKey,
    })
    .onConflictDoNothing({ target: localActions.idempotencyKey })
    .returning();
  if (action) return { action, replayed: false as const };
  const [winner] = await db
    .select()
    .from(localActions)
    .where(eq(localActions.idempotencyKey, input.idempotencyKey))
    .limit(1);
  if (!winner) throw new LocalActionConflictError("Local action was not persisted");
  return { action: winner, replayed: true as const };
}

export async function claimNextLocalAction(deviceId: string, token: string) {
  await authenticatedDevice(deviceId, token);
  const now = new Date();
  const executionToken = randomUUID();
  const [candidate] = await db
    .select()
    .from(localActions)
    .where(
      and(
        eq(localActions.deviceId, deviceId),
        or(
          eq(localActions.status, "QUEUED"),
          and(eq(localActions.status, "CLAIMED"), lt(localActions.leaseExpiresAt, now)),
        ),
      ),
    )
    .orderBy(asc(localActions.createdAt))
    .limit(1);
  if (!candidate) {
    await db
      .update(localDevices)
      .set({ status: "ONLINE", lastSeenAt: now })
      .where(eq(localDevices.deviceId, deviceId));
    return null;
  }
  const [action] = await db
    .update(localActions)
    .set({
      status: "CLAIMED",
      attempts: sql`${localActions.attempts} + 1`,
      executionToken,
      claimedAt: now,
      leaseExpiresAt: new Date(now.getTime() + LOCAL_LEASE_MS),
    })
    .where(
      and(
        eq(localActions.deviceId, deviceId),
        eq(localActions.actionId, candidate.actionId),
        or(
          eq(localActions.status, "QUEUED"),
          and(eq(localActions.status, "CLAIMED"), lt(localActions.leaseExpiresAt, now)),
        ),
      ),
    )
    .returning();
  await db
    .update(localDevices)
    .set({ status: "ONLINE", lastSeenAt: now })
    .where(eq(localDevices.deviceId, deviceId));
  if (!action) return null;
  return {
    actionId: action.actionId,
    planId: action.planId,
    stepId: action.stepId,
    capability: action.capability,
    input: action.input,
    claimedAt: action.claimedAt,
    claimToken: executionToken,
  };
}

const localEvidence = (input: {
  actionId: string;
  planId: string;
  stepId: string;
  idempotencyKey: string;
  deviceId: string;
  capability: string;
  actionInput: unknown;
  result: unknown;
  status: "COMPLETED" | "FAILED";
}) => {
  const inputHash = canonicalDigest(input.actionInput);
  const resultHash = canonicalDigest(input.result);
  const unsigned = {
    kind: "local_action_result" as const,
    actionId: input.actionId,
    planId: input.planId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    deviceId: input.deviceId,
    capability: input.capability,
    inputHash,
    resultHash,
    status: input.status,
    timestamp: new Date().toISOString(),
    digestAlgorithm: "canonical-json-sha256-v1" as const,
  };
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("Evidence integrity key is not configured");
  const mac = createHmac("sha256", createHmac("sha256", secret).update("agent-evidence-integrity:v1").digest())
    .update(canonicalJson({ result: input.result, evidence: unsigned }))
    .digest("hex");
  return {
    ...unsigned,
    integrity: {
      algorithm: "hmac-sha256" as const,
      keyId: "session-secret:v1" as const,
      mac,
    },
  };
};

export async function completeLocalAction(input: {
  deviceId: string;
  token: string;
  actionId: string;
  result: z.infer<typeof LocalActionResultBody>;
}) {
  await authenticatedDevice(input.deviceId, input.token);
  return db.transaction(async (tx) => {
    const [action] = await tx
      .select()
      .from(localActions)
      .where(
        and(
          eq(localActions.actionId, input.actionId),
          eq(localActions.deviceId, input.deviceId),
          eq(localActions.status, "CLAIMED"),
          eq(localActions.executionToken, input.result.claimToken),
        ),
      )
      .limit(1);
    if (!action) {
      throw new LocalActionConflictError("Local action claim is stale or invalid");
    }
    const completedAt = new Date();
    const resultValue = input.result.status === "COMPLETED" ? (input.result.result ?? null) : null;
    const evidence = localEvidence({
      actionId: action.actionId,
      planId: action.planId,
      stepId: action.stepId,
      idempotencyKey: action.idempotencyKey,
      deviceId: action.deviceId,
      capability: action.capability,
      actionInput: action.input,
      result: resultValue,
      status: input.result.status,
    });
    const [updated] = await tx
      .update(localActions)
      .set({
        status: input.result.status,
        completedAt,
        result: resultValue,
        error: input.result.error ?? null,
        evidence,
        executionToken: null,
        leaseExpiresAt: null,
      })
      .where(
        and(
          eq(localActions.actionId, action.actionId),
          eq(localActions.status, "CLAIMED"),
          eq(localActions.executionToken, input.result.claimToken),
        ),
      )
      .returning();
    if (!updated) throw new LocalActionConflictError("Local action changed before completion");
    await tx
      .update(agentPlanSteps)
      .set({
        status: input.result.status === "COMPLETED" ? PLAN_STEP_STATUS.COMPLETED : PLAN_STEP_STATUS.FAILED,
        result:
          input.result.status === "COMPLETED"
            ? { kind: "local_action_result", actionId: action.actionId, capability: action.capability, result: resultValue }
            : null,
        error: input.result.error ?? null,
        evidenceId: action.actionId,
        completedAt,
        updatedAt: completedAt,
      })
      .where(
        and(
          eq(agentPlanSteps.id, action.stepId),
          eq(agentPlanSteps.planId, action.planId),
          eq(agentPlanSteps.status, "WAITING_LOCAL" as PlanStepStatus),
        ),
      );
    await tx
      .update(agentPlans)
      .set({
        status: input.result.status === "COMPLETED" ? PLAN_STATUS.READY : PLAN_STATUS.FAILED,
        failureInfo:
          input.result.status === "COMPLETED"
            ? null
            : { kind: "LOCAL_ACTION", actionId: action.actionId, message: input.result.error ?? "Local action failed" },
        updatedAt: completedAt,
      })
      .where(and(eq(agentPlans.id, action.planId), eq(agentPlans.status, PLAN_STATUS.WAITING_LOCAL)));
    return { action: updated, replayed: false as const };
  });
}