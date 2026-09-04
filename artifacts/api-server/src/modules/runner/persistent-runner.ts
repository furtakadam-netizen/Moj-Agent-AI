import { agentActions, agentTasks, db } from "@workspace/db";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { canonicalDigest, canonicalJson } from "../../lib/canonical-json";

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

export interface ExecutionContext {
  idempotencyKey: string;
  attempt: number;
  executionToken: string;
}

export interface VerificationResult {
  valid: boolean;
  reason?: string;
  retrySameAllowed?: boolean;
}

export interface EvidenceVerifier<T, E> {
  capture(result: T): E | Promise<E>;
  verify(result: T, evidence: E): VerificationResult | Promise<VerificationResult>;
}

export interface ActionEvidence<E> {
  action: string;
  timestamp: string;
  status: "completed" | "failed";
  inputHash: string;
  expiredLeasePolicy: "abort" | "idempotent-takeover";
  outputHash: string;
  verificationStatus: "verified" | "failed";
  proof: E;
  digestAlgorithm: "canonical-json-sha256-v1";
  integrity: {
    algorithm: "hmac-sha256";
    keyId: "session-secret:v1";
    mac: string;
  };
}

interface InputBindingEvidence {
  action: string;
  inputHash: string;
  expiredLeasePolicy: "abort" | "idempotent-takeover";
  status: "pending";
  verificationStatus: "not_run";
  digestAlgorithm: "canonical-json-sha256-v1";
}

const legacyDigest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex");

const evidenceIntegrityKey = () => {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    throw new VerificationFailedError(
      "Evidence integrity key is not configured",
    );
  }
  return createHmac("sha256", secret)
    .update("agent-evidence-integrity:v1")
    .digest();
};

const evidenceMac = (value: unknown) =>
  createHmac("sha256", evidenceIntegrityKey())
    .update(canonicalJson(value))
    .digest("hex");

const integrityPayload = (
  identity: {
    actionId: string;
    taskId: string;
    idempotencyKey: string;
    attempt: number;
  },
  result: unknown,
  evidence: Omit<ActionEvidence<unknown>, "integrity">,
) => ({
  ...identity,
  result,
  evidence,
});

const signEvidence = <E>(
  identity: {
    actionId: string;
    taskId: string;
    idempotencyKey: string;
    attempt: number;
  },
  result: unknown,
  evidence: Omit<ActionEvidence<E>, "integrity">,
): ActionEvidence<E> => ({
  ...evidence,
  integrity: {
    algorithm: "hmac-sha256",
    keyId: "session-secret:v1",
    mac: evidenceMac(integrityPayload(identity, result, evidence)),
  },
});

const hasValidIntegrity = (
  identity: {
    actionId: string;
    taskId: string;
    idempotencyKey: string;
    attempt: number;
  },
  result: unknown,
  evidence: ActionEvidence<unknown>,
) => {
  if (
    evidence.integrity?.algorithm !== "hmac-sha256" ||
    evidence.integrity.keyId !== "session-secret:v1" ||
    !/^[a-f0-9]{64}$/.test(evidence.integrity.mac)
  ) {
    return false;
  }
  const { integrity, ...unsigned } = evidence;
  const expected = evidenceMac(integrityPayload(identity, result, unsigned));
  return timingSafeEqual(
    Buffer.from(integrity.mac, "hex"),
    Buffer.from(expected, "hex"),
  );
};

const isAuthenticatedEvidence = (
  value: unknown,
): value is ActionEvidence<unknown> =>
  value !== null &&
  typeof value === "object" &&
  "integrity" in value;

const boundInputHash = (value: unknown) => {
  if (value === null || typeof value !== "object") return undefined;
  const inputHash = (value as Partial<InputBindingEvidence>).inputHash;
  return typeof inputHash === "string" ? inputHash : undefined;
};

const boundExpiredLeasePolicy = (value: unknown) => {
  if (value === null || typeof value !== "object") return undefined;
  const policy = (value as Partial<InputBindingEvidence>).expiredLeasePolicy;
  return policy === "abort" || policy === "idempotent-takeover"
    ? policy
    : undefined;
};

const boundDigestAlgorithm = (value: unknown) => {
  if (value === null || typeof value !== "object") {
    return "legacy-json-stringify";
  }
  return (value as Partial<InputBindingEvidence>).digestAlgorithm ===
    "canonical-json-sha256-v1"
    ? "canonical-json-sha256-v1"
    : "legacy-json-stringify";
};

const isVerifiedEvidence = (
  value: unknown,
  actionName: string,
  result: unknown,
  inputHash: string,
  expiredLeasePolicy: "abort" | "idempotent-takeover",
  identity: {
    actionId: string;
    taskId: string;
    idempotencyKey: string;
    attempt: number;
  },
): value is ActionEvidence<unknown> => {
  if (value === null || typeof value !== "object") return false;
  const evidence = value as Partial<ActionEvidence<unknown>>;
  return (
    evidence.action === actionName &&
    typeof evidence.timestamp === "string" &&
    !Number.isNaN(Date.parse(evidence.timestamp)) &&
    evidence.status === "completed" &&
    evidence.inputHash === inputHash &&
    evidence.expiredLeasePolicy === expiredLeasePolicy &&
    evidence.outputHash ===
      (evidence.digestAlgorithm === "canonical-json-sha256-v1"
        ? canonicalDigest(result)
        : legacyDigest(result)) &&
    evidence.verificationStatus === "verified" &&
    evidence.proof !== undefined &&
    hasValidIntegrity(identity, result, evidence as ActionEvidence<unknown>)
  );
};

export class VerificationFailedError extends Error {
  constructor(message = "Action result verification failed") {
    super(message);
    this.name = "VerificationFailedError";
  }
}

export class ActionInProgressError extends Error {
  constructor() {
    super("Persistent action is still executing");
    this.name = "ActionInProgressError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency key is already bound to another action payload");
    this.name = "IdempotencyConflictError";
  }
}

export type CorrectionStrategy =
  | "RETRY_SAME"
  | "RETRY_WITH_MODIFIED_INPUT"
  | "REPLAN"
  | "REQUEST_HUMAN"
  | "ABORT";

export type CorrectionDecision<I> =
  | { strategy: "RETRY_SAME"; reason?: string }
  | { strategy: "RETRY_WITH_MODIFIED_INPUT"; input: I; reason?: string }
  | { strategy: "REPLAN"; input: I; reason?: string }
  | { strategy: "REQUEST_HUMAN"; reason?: string }
  | { strategy: "ABORT"; reason?: string };

export interface CorrectionPolicy<I, E> {
  decide(context: {
    attempt: number;
    input: I;
    evidence: E;
    verification: VerificationResult;
  }): CorrectionDecision<I> | Promise<CorrectionDecision<I>>;
}

export type HumanActionCorrection = {
  instruction: string;
  reason: string;
  expectedResult: string;
};

export class CorrectionRequiredError extends VerificationFailedError {
  constructor(
    readonly strategy: Extract<CorrectionStrategy, "REQUEST_HUMAN" | "ABORT">,
    message: string,
    readonly humanAction?: HumanActionCorrection,
  ) {
    super(message);
    this.name = "CorrectionRequiredError";
  }
}

interface RunnerOptions<I, E> {
  leaseMs?: number;
  waitMs?: number;
  maxWaitMs?: number;
  renewLease?: boolean;
  maxAttempts?: number;
  initialInput?: I;
  correctionPolicy?: CorrectionPolicy<I, E>;
  expiredLeasePolicy?: "abort" | "idempotent-takeover";
}

const isNonRetryableError = (
  error: unknown,
): error is { retryable: false } =>
  Boolean(error) &&
  typeof error === "object" &&
  (error as { retryable?: unknown }).retryable === false;

export async function runPersistentAction<T, E, I = undefined>(
  idempotencyKey: string,
  actionName: string,
  execute: (input: I, context: ExecutionContext) => Promise<T>,
  verifier: EvidenceVerifier<T, E>,
  options: RunnerOptions<I, E> = {},
): Promise<PersistentRunResult<T>> {
  evidenceIntegrityKey();
  const leaseMs = options.leaseMs ?? LEASE_MS;
  const waitMs = options.waitMs ?? WAIT_MS;
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS;
  const maxAttempts = options.maxAttempts ?? 3;
  const expiredLeasePolicy = options.expiredLeasePolicy ?? "abort";
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("maxAttempts must be a positive integer");
  }
  const inputHash = canonicalDigest(options.initialInput);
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
    .values({
      taskId: task.id,
      name: actionName,
      idempotencyKey,
      maxAttempts,
      correctionInput: options.initialInput ?? null,
      evidence: {
        action: actionName,
        inputHash,
        expiredLeasePolicy,
        status: "pending",
        verificationStatus: "not_run",
        digestAlgorithm: "canonical-json-sha256-v1",
      } satisfies InputBindingEvidence,
    })
    .onConflictDoNothing({ target: agentActions.idempotencyKey });

  const [boundAction] = await db
    .select()
    .from(agentActions)
    .where(eq(agentActions.idempotencyKey, idempotencyKey))
    .limit(1);
  const expectedBoundInputHash =
    boundAction &&
    boundDigestAlgorithm(boundAction.evidence) === "legacy-json-stringify"
      ? legacyDigest(options.initialInput)
      : inputHash;
  if (
    !boundAction ||
    boundAction.name !== actionName ||
    boundInputHash(boundAction.evidence) !== expectedBoundInputHash ||
    boundExpiredLeasePolicy(boundAction.evidence) !== expiredLeasePolicy
  ) {
    throw new IdempotencyConflictError();
  }
  if (isAuthenticatedEvidence(boundAction.evidence)) {
    const signedResult =
      boundAction.evidence.status === "completed" ? boundAction.result : null;
    const integrityValid = hasValidIntegrity(
      {
        actionId: boundAction.id,
        taskId: boundAction.taskId,
        idempotencyKey: boundAction.idempotencyKey,
        attempt: boundAction.attempts,
      },
      signedResult,
      boundAction.evidence,
    );
    if (
      !integrityValid ||
      (boundAction.evidence.status === "completed" &&
        boundAction.status !== "completed")
    ) {
      throw new VerificationFailedError(
        "Persisted action state has invalid evidence integrity",
      );
    }
  }

  const startedWaitingAt = Date.now();

  while (Date.now() - startedWaitingAt < maxWaitMs) {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const executionToken = randomUUID();
    await db
      .update(agentActions)
      .set({
        status: "failed",
        correctionStrategy: "ABORT",
        error:
          expiredLeasePolicy === "idempotent-takeover"
            ? `Maximum attempt limit (${maxAttempts}) reached after lease expiry`
            : "Lease expired; automatic takeover requires an idempotent executor",
        executionToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentActions.idempotencyKey, idempotencyKey),
          eq(agentActions.status, "executing"),
          lt(agentActions.leaseExpiresAt, now),
          expiredLeasePolicy === "idempotent-takeover"
            ? sql`${agentActions.attempts} >= ${agentActions.maxAttempts}`
            : undefined,
        ),
      );

    const pendingOrFailed = and(
      inArray(agentActions.status, ["pending", "failed"]),
      sql`${agentActions.attempts} < ${agentActions.maxAttempts}`,
      sql`(${agentActions.correctionStrategy} IS NULL OR ${agentActions.correctionStrategy} NOT IN ('REQUEST_HUMAN', 'ABORT'))`,
      sql`(
        ${agentActions.humanDecision} IS NULL OR (
          ${agentActions.humanDecision} IN ('APPROVE', 'APPROVE_ONCE', 'APPROVE_FOR_TASK')
          AND ${agentActions.humanDecisionExpiresAt} > ${now}
          AND (
            ${agentActions.humanDecision} <> 'APPROVE_ONCE'
            OR ${agentActions.humanDecisionConsumedAt} IS NULL
          )
        )
      )`,
    );
    const claimable =
      expiredLeasePolicy === "idempotent-takeover"
        ? or(
            pendingOrFailed,
            and(
              eq(agentActions.status, "executing"),
              lt(agentActions.leaseExpiresAt, now),
              sql`${agentActions.attempts} < ${agentActions.maxAttempts}`,
            ),
          )
        : pendingOrFailed;
    const [claimed] = await db
      .update(agentActions)
      .set({
        status: "executing",
        attempts: sql`${agentActions.attempts} + 1`,
        executionToken,
        leaseExpiresAt,
        error: null,
        result: null,
        verificationStatus: "not_run",
        verificationError: null,
        humanDecisionConsumedAt: sql`CASE
          WHEN ${agentActions.humanDecision} = 'APPROVE_ONCE'
          THEN ${now}
          ELSE ${agentActions.humanDecisionConsumedAt}
        END`,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentActions.idempotencyKey, idempotencyKey),
          claimable,
        ),
      )
      .returning();

    if (claimed) {
      let evidence: ActionEvidence<E> | undefined;
      let executionFinished = false;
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
                    sql`${agentActions.leaseExpiresAt} > now()`,
                  ),
                );
            }, Math.max(10, Math.floor(leaseMs / 3)));
      renewal?.unref();

      try {
        const input = (claimed.correctionInput ?? options.initialInput) as I;
        const result = await execute(input, {
          idempotencyKey,
          attempt: claimed.attempts,
          executionToken,
        });
        executionFinished = true;
        const proof = await verifier.capture(result);
        const verification = await verifier.verify(result, proof);
        evidence = signEvidence(
          {
            actionId: claimed.id,
            taskId: task.id,
            idempotencyKey,
            attempt: claimed.attempts,
          },
          verification.valid ? result : null,
          {
            action: actionName,
            timestamp: new Date().toISOString(),
            status: verification.valid ? "completed" : "failed",
            inputHash,
            expiredLeasePolicy,
            outputHash: canonicalDigest(result),
            verificationStatus: verification.valid ? "verified" : "failed",
            proof,
            digestAlgorithm: "canonical-json-sha256-v1",
          },
        );
        if (!verification.valid) {
          let decision: CorrectionDecision<I> =
            (await options.correctionPolicy?.decide({
              attempt: claimed.attempts,
              input,
              evidence: proof,
              verification,
            })) ?? {
              strategy: "ABORT",
              reason: verification.reason ?? "No correction policy configured",
            };

          if (
            decision.strategy === "RETRY_SAME" &&
            verification.retrySameAllowed !== true
          ) {
            decision = {
              strategy: "ABORT",
              reason: "RETRY_SAME is not allowed for this verification failure",
            };
          }
          if (
            (decision.strategy === "RETRY_WITH_MODIFIED_INPUT" ||
              decision.strategy === "REPLAN") &&
            decision.input === undefined
          ) {
            decision = {
              strategy: "ABORT",
              reason: `${decision.strategy} requires modified input`,
            };
          }

          const wantsRetry =
            decision.strategy === "RETRY_SAME" ||
            decision.strategy === "RETRY_WITH_MODIFIED_INPUT" ||
            decision.strategy === "REPLAN";
          const retryAllowed = wantsRetry && claimed.attempts < claimed.maxAttempts;
          const terminalStrategy: Extract<
            CorrectionStrategy,
            "REQUEST_HUMAN" | "ABORT"
          > =
            decision.strategy === "REQUEST_HUMAN" ? "REQUEST_HUMAN" : "ABORT";
          const persistedStrategy = retryAllowed
            ? decision.strategy
            : wantsRetry
              ? "ABORT"
              : decision.strategy;
          const correctionReason =
            wantsRetry && !retryAllowed
              ? `Maximum attempt limit (${claimed.maxAttempts}) reached`
              : decision.reason ?? verification.reason ?? "Verification failed";
          const nextInput =
            decision.strategy === "RETRY_WITH_MODIFIED_INPUT" ||
            decision.strategy === "REPLAN"
              ? decision.input
              : input;
          const history = Array.isArray(claimed.correctionHistory)
            ? claimed.correctionHistory
            : [];
          const [corrected] = await db
            .update(agentActions)
            .set({
              status: "failed",
              error: correctionReason,
              evidence,
              verificationStatus: "failed",
              verificationError:
                verification.reason ?? "Action result verification failed",
              correctionStrategy: persistedStrategy,
              correctionInput: nextInput ?? null,
              correctionHistory: [
                ...history,
                {
                  attempt: claimed.attempts,
                  strategy: persistedStrategy,
                  reason: correctionReason,
                },
              ],
              executionToken: null,
              leaseExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(agentActions.id, claimed.id),
                eq(agentActions.executionToken, executionToken),
                eq(agentActions.status, "executing"),
                sql`${agentActions.leaseExpiresAt} > now()`,
              ),
            )
            .returning();
          if (corrected && retryAllowed) continue;
          if (corrected) {
            throw new CorrectionRequiredError(terminalStrategy, correctionReason);
          }
          continue;
        }
        const [completed] = await db
          .update(agentActions)
          .set({
            status: "completed",
            result,
            evidence,
            verificationStatus: "verified",
            verificationError: null,
            correctionStrategy: null,
            executionToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentActions.id, claimed.id),
              eq(agentActions.executionToken, executionToken),
              eq(agentActions.status, "executing"),
              sql`${agentActions.leaseExpiresAt} > now()`,
            ),
          )
          .returning();
        if (completed) {
          return { taskId: task.id, actionId: claimed.id, result, replayed: false };
        }
      } catch (error) {
        if (error instanceof CorrectionRequiredError) throw error;
        const nonRetryable = isNonRetryableError(error);
        const [failed] = await db
          .update(agentActions)
          .set({
            status: "failed",
            error: error instanceof Error ? error.message : "Unknown execution error",
            ...(nonRetryable ? { correctionStrategy: "ABORT" } : {}),
            evidence,
            verificationStatus: executionFinished ? "failed" : "not_run",
            verificationError:
              executionFinished && error instanceof Error ? error.message : null,
            executionToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(agentActions.id, claimed.id),
              eq(agentActions.executionToken, executionToken),
              eq(agentActions.status, "executing"),
              sql`${agentActions.leaseExpiresAt} > now()`,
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

    if (
      existing?.status === "completed" &&
      existing.verificationStatus === "verified" &&
      existing.result !== null &&
      isVerifiedEvidence(
        existing.evidence,
        actionName,
        existing.result,
        inputHash,
        expiredLeasePolicy,
        {
          actionId: existing.id,
          taskId: existing.taskId,
          idempotencyKey: existing.idempotencyKey,
          attempt: existing.attempts,
        },
      )
    ) {
      return {
        taskId: task.id,
        actionId: existing.id,
        result: existing.result as T,
        replayed: true,
      };
    }

    if (existing?.status === "completed") {
      throw new VerificationFailedError(
        "Persisted completed action is missing verified evidence",
      );
    }

    if (
      existing?.status === "failed" &&
      existing.humanDecision !== null &&
      existing.humanDecisionExpiresAt !== null &&
      existing.humanDecisionExpiresAt <= new Date()
    ) {
      await db
        .update(agentActions)
        .set({
          correctionStrategy: "REQUEST_HUMAN",
          error: "Human approval expired",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(agentActions.id, existing.id),
            eq(agentActions.status, "failed"),
            eq(agentActions.humanDecision, existing.humanDecision),
          ),
        );
      throw new CorrectionRequiredError(
        "REQUEST_HUMAN",
        "Human approval expired",
      );
    }

    if (
      existing?.status === "failed" &&
      existing.attempts >= existing.maxAttempts
    ) {
      throw new CorrectionRequiredError(
        existing.correctionStrategy === "REQUEST_HUMAN"
          ? "REQUEST_HUMAN"
          : "ABORT",
        existing.error ?? `Maximum attempt limit (${existing.maxAttempts}) reached`,
      );
    }

    if (
      existing?.status === "failed" &&
      (existing.correctionStrategy === "REQUEST_HUMAN" ||
        existing.correctionStrategy === "ABORT")
    ) {
      throw new CorrectionRequiredError(
        existing.correctionStrategy,
        existing.error ?? "Correction requires terminal handling",
      );
    }

    await sleep(waitMs);
  }

  throw new ActionInProgressError();
}