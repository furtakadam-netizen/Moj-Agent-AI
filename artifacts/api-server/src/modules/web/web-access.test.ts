import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { agentActions, agentPlans, db } from "@workspace/db";
import type { MemoryContext } from "@workspace/api-zod";
import { inArray } from "drizzle-orm";
import {
  createTaskPlan,
  getTaskSnapshot,
} from "../orchestrator/orchestrator";
import { setModelDecisionProviderForTests } from "../ai/provider";

const memory: MemoryContext = {
  recentMessages: [],
  relevantNotes: [],
  preferences: ["Język: polski"],
  projects: [],
};
const planKeys: string[] = [];
const actionKeys: string[] = [];

after(async () => {
  setModelDecisionProviderForTests(undefined);
  if (planKeys.length > 0) {
    await db
      .delete(agentPlans)
      .where(inArray(agentPlans.idempotencyKey, planKeys));
  }
  if (actionKeys.length > 0) {
    await db
      .delete(agentActions)
      .where(inArray(agentActions.idempotencyKey, actionKeys));
  }
});

test("real web access searches, fetches, and returns untrusted content to the orchestrator", async () => {
  const key = `web-access-${randomUUID()}`;
  planKeys.push(key);
  let observedFetchedContent = false;
  setModelDecisionProviderForTests((context) => {
    const searchStep = context.stepResults.find(
      (step) => step.toolName === "web.search",
    );
    const fetchStep = context.stepResults.find(
      (step) => step.toolName === "web.fetch",
    );
    if (!searchStep) {
      return {
        decision: "tool_call",
        tool: "web.search",
        input: { query: "IANA example domains", maxResults: 6 },
        reason: "Potrzebuję aktualnego źródła internetowego.",
        next: "continue",
      };
    }
    if (!fetchStep) {
      const result = searchStep.result as {
        results?: Array<{ url?: string }>;
      };
      const url = result.results?.find((item) => item.url?.includes("iana.org"))?.url;
      assert.ok(url);
      return {
        decision: "tool_call",
        tool: "web.fetch",
        input: { url },
        reason: "Otwieram pierwsze realne źródło do dalszej analizy.",
        next: "continue",
      };
    }
    const result = fetchStep.result as { trustBoundary?: string; text?: string };
    observedFetchedContent = result.trustBoundary === "UNTRUSTED_WEB_CONTENT" && Boolean(result.text);
    return {
      decision: "final",
      response: "Znalazłem i odczytałem realne źródło internetowe.",
      reason: "Wynik wyszukiwania i treść strony wróciły do kolejnej decyzji.",
      next: "stop",
    };
  });

  const result = await createTaskPlan({
    message: "Znajdź aktualne informacje o OpenAI i otwórz jedno źródło.",
    memory,
    idempotencyKey: key,
  });
  assert.equal(result.status, "COMPLETED", JSON.stringify(result.failureInfo));
  assert.equal(observedFetchedContent, true);
  assert.deepEqual(
    result.steps
      .filter((step) => step.toolName === "web.search" || step.toolName === "web.fetch")
      .map((step) => step.status),
    ["COMPLETED", "COMPLETED"],
  );
  assert.equal(result.steps.some((step) => step.toolName === "final.synthesis"), true);
  const persisted = await getTaskSnapshot(result.planId);
  assert.equal(
    persisted.steps.some(
      (step) =>
        step.toolName === "web.fetch" &&
        typeof step.result === "object" &&
        step.result !== null &&
        (step.result as { trustBoundary?: string }).trustBoundary ===
          "UNTRUSTED_WEB_CONTENT",
    ),
    true,
  );

  for (let sequence = 1; sequence <= 3; sequence += 1) {
    actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
  }
  for (const step of result.steps) {
    actionKeys.push(`plan:${result.planId}:step:${step.id}`);
  }
});