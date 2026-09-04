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
import { createPlanDraft } from "../orchestrator/planner";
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

test("generic current product research starts with search and can choose a source next", async () => {
  const key = `product-research-${randomUUID()}`;
  planKeys.push(key);
  const request =
    "Znajdź aktualnie dostępny najlepszy telefon Samsung, porównaj modele, ceny i dostępność w Europie oraz podaj źródła.";
  const draft = createPlanDraft(request, memory);
  assert.equal(draft.steps[0]?.toolName, "web.search");

  const decisions: string[] = [];
  let observedSearch = false;
  let observedFetch = false;
  setModelDecisionProviderForTests((context) => {
    const searchStep = context.stepResults.find(
      (step) => step.toolName === "web.search",
    );
    const fetchStep = context.stepResults.find(
      (step) => step.toolName === "web.fetch",
    );
    if (!searchStep) {
      decisions.push("web.search");
      return {
        decision: "tool_call",
        tool: "web.search",
        input: { query: "Samsung phones current Europe price availability", maxResults: 6 },
        reason: "Potrzebuję aktualnych wyników produktowych.",
        next: "continue",
      };
    }
    observedSearch = true;
    if (!fetchStep) {
      const result = searchStep.result as {
        results?: Array<{ url?: string }>;
      };
      const url = result.results?.find((item) => item.url?.startsWith("http"))?.url;
      assert.ok(url);
      decisions.push("web.fetch");
      return {
        decision: "tool_call",
        tool: "web.fetch",
        input: { url },
        reason: "Weryfikuję jedno konkretne źródło przed syntezą.",
        next: "continue",
      };
    }
    observedFetch = true;
    decisions.push("final");
    return {
      decision: "final",
      response: "Porównanie oparto na aktualnym wyszukiwaniu i zweryfikowanym źródle.",
      reason: "Wyniki web.search i web.fetch są dostępne do syntezy.",
      next: "stop",
    };
  });

  const result = await createTaskPlan({
    message: request,
    memory,
    idempotencyKey: key,
  });
  assert.equal(result.status, "COMPLETED", JSON.stringify(result.failureInfo));
  assert.equal(observedSearch, true);
  assert.equal(observedFetch, true);
  assert.deepEqual(decisions, ["web.search", "web.fetch", "final"]);
  assert.equal(
    result.steps.some(
      (step) => step.toolName === "web.search" && step.status === "COMPLETED",
    ),
    true,
  );
  assert.equal(
    result.steps.some(
      (step) => step.toolName === "web.fetch" && step.status === "COMPLETED",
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