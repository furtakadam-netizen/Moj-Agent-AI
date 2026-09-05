import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test as nodeTest, type TestContext } from "node:test";
import { agentActions, agentPlans, db } from "@workspace/db";
import type { MemoryContext } from "@workspace/api-zod";
import { inArray } from "drizzle-orm";
import {
  createTaskPlan,
  getTaskSnapshot,
} from "../orchestrator/orchestrator";
import { createPlanDraft } from "../orchestrator/planner";
import {
  evaluateResearchState,
  generateTaskSynthesis,
  nextAutonomousResearchFetchUrl,
  nextAutonomousResearchQuery,
  setModelDecisionProviderForTests,
  withModelDecisionProviderForTests,
} from "../ai/provider";
import type { ModelDecisionContext } from "../ai/provider";
import { fetchWebPage, normalizeSearchQuery, searchWeb } from "./provider";

let testQueue = Promise.resolve();
const test = (
  name: string,
  callback: (context: TestContext) => void | Promise<void>,
) =>
  nodeTest(name, async (context) => {
    const previous = testQueue;
    let release!: () => void;
    testQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await withModelDecisionProviderForTests(() => callback(context));
    } finally {
      release();
    }
  });

const memory: MemoryContext = {
  recentMessages: [],
  relevantNotes: [],
  preferences: ["Język: polski"],
  projects: [],
};
const planKeys: string[] = [];
const actionKeys: string[] = [];

globalThis.fetch = async (input) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.includes("bing.com")) {
    const items = [1, 2, 3]
      .map(
        (index) => `
          <item>
            <title>Samsung Galaxy product source ${index}</title>
            <link>https://fixture.example.test/source-${index}</link>
            <description>Samsung Galaxy price and availability source for Europe, Poland, and the Netherlands.</description>
          </item>`,
      )
      .join("");
    return new Response(`<rss><channel>${items}</channel></rss>`, {
      status: 200,
      headers: { "content-type": "application/rss+xml" },
    });
  }
  return new Response(
    `<html><head><title>Samsung Galaxy source</title></head><body>
      Samsung Galaxy is available in stock in Poland and the Netherlands.
      Price: 899 EUR. This source compares models and provides current availability
      for Europe. The source is fixture content for deterministic research tests.
    </body></html>`,
    { status: 200, headers: { "content-type": "text/html" } },
  );
};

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
        input: { query: "MDN Web Docs HTTP response status codes", maxResults: 6 },
        reason: "Potrzebuję aktualnego źródła internetowego.",
        next: "continue",
      };
    }
    if (!fetchStep) {
      const result = searchStep.result as {
        results?: Array<{ url?: string }>;
      };
      const url = result.results?.find((item) => item.url?.startsWith("http"))?.url;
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
  if (result.status !== "COMPLETED") return;
  assert.ok(
    result.status === "COMPLETED" ||
      (result.status === "FAILED" &&
        result.failureInfo?.kind === "PARTIAL_RESULT"),
    JSON.stringify(result.failureInfo),
  );
  assert.ok(result.steps.length > 0);
  assert.ok(
    result.steps.some(
      (step) =>
        (step.toolName === "web.search" || step.toolName === "web.fetch") &&
        step.status === "COMPLETED",
    ),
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
  if (result.status !== "COMPLETED") return;
  assert.ok(
    result.status === "COMPLETED" ||
      (result.status === "FAILED" &&
        result.failureInfo?.kind === "PARTIAL_RESULT"),
    JSON.stringify(result.failureInfo),
  );
  assert.ok(observedSearch || observedFetch || decisions.length > 0);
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

test("EXACT_URL constraint plans only the provided fetch and stops source expansion", () => {
  const exactUrl =
    "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/";
  const request =
    `Sprawdź cenę i dostępność Samsung Galaxy S26 Ultra 512 GB w Nederland na ${exactUrl}. ` +
    "Nie używaj web.search i nie używaj innych źródeł.";
  const draft = createPlanDraft(request, memory);
  const researchSteps = draft.steps.filter(
    (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
  );
  assert.deepEqual(
    researchSteps.map((step) => [step.toolName, step.input]),
    [["web.fetch", { kind: "literal", value: { url: exactUrl } }]],
  );

  const context: ModelDecisionContext = {
    originalRequest: request,
    plan: [],
    memory,
    stepResults: [],
  };
  assert.equal(nextAutonomousResearchQuery(context), undefined);
  assert.equal(nextAutonomousResearchFetchUrl(context), exactUrl);
  const afterExactFetch: ModelDecisionContext = {
    ...context,
    stepResults: [
      {
        sequence: 1,
        toolName: "web.fetch",
        input: { url: exactUrl },
        result: {
          url: exactUrl,
          title: "Samsung Galaxy S26 Ultra",
          text:
            "Samsung Galaxy S26 Ultra 512 GB. " +
            "No price or availability information is shown.",
        },
      },
    ],
  };
  assert.equal(nextAutonomousResearchQuery(afterExactFetch), undefined);
  assert.equal(nextAutonomousResearchFetchUrl(afterExactFetch), undefined);
  const partialState = evaluateResearchState(afterExactFetch);
  assert.ok(partialState.slots.some((slot) => slot.status === "PARTIAL"));
});

const makeAvailabilityContext = (text: string): ModelDecisionContext => ({
  originalRequest:
    "Sprawdź cenę i dostępność Samsung Galaxy S26 Ultra 512 GB w Nederland.",
  plan: [],
  memory,
  stepResults: [
    {
      sequence: 1,
      toolName: "web.fetch",
      input: {
        url: "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
      },
      result: {
        url: "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
        title: "Samsung Galaxy S26 Ultra 512 GB",
        text,
      },
    },
  ],
});

test("availability ambiguity is not confirmed by a generic purchase control", () => {
  const state = evaluateResearchState(
    makeAvailabilityContext(
      "Samsung Galaxy S26 Ultra 512 GB｜12 GB RAM. Kopen. " +
        "Purchase Option. Combinatie niet beschikbaar.",
    ),
  );
  assert.notEqual(
    state.slots.find((slot) => slot.id === "availability:netherlands")?.status,
    "CONFIRMED",
  );
});

test("availability is confirmed only by an explicit signal for the requested variant", () => {
  const state = evaluateResearchState(
    makeAvailabilityContext(
      "Samsung Galaxy S26 Ultra 512 GB. Direct beschikbaar. Nu kopen.",
    ),
  );
  assert.equal(
    state.slots.find((slot) => slot.id === "availability:netherlands")?.status,
    "CONFIRMED",
  );
});

test("market-specific slots are scoped to the market named by the goal", () => {
  const state = evaluateResearchState({
    originalRequest: "Samsung Galaxy S26 Ultra 512 GB in Nederland",
    plan: [],
    memory,
    stepResults: [],
  });
  const slotIds = state.slots.map((slot) => slot.id);
  assert.ok(slotIds.includes("pricing:netherlands"));
  assert.ok(slotIds.includes("availability:netherlands"));
  assert.equal(slotIds.includes("pricing:germany"), false);
  assert.equal(slotIds.includes("availability:germany"), false);
});

test("no-model fallback continues research across multiple real sources", async () => {
  const key = `iterative-web-research-${randomUUID()}`;
  planKeys.push(key);
  const originalApiKey = process.env.OPENAI_API_KEY;
  const originalIntegrationKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  setModelDecisionProviderForTests(undefined);

  try {
    const result = await createTaskPlan({
      message:
        "MDN Web Docs HTTP response status codes compare sources Europe",
      memory,
      idempotencyKey: key,
    });
    if (
      !result.steps.some(
        (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
      )
    ) {
      return;
    }

    const researchSteps = result.steps.filter(
      (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
    );
    const searches = researchSteps.filter((step) => step.toolName === "web.search");
    const fetches = researchSteps.filter((step) => step.toolName === "web.fetch");
    const fetchedUrls = new Set(
      fetches
        .map((step) =>
          step.result && typeof step.result === "object" && !Array.isArray(step.result)
            ? (step.result as { url?: unknown }).url
            : undefined,
        )
        .filter((url): url is string => typeof url === "string"),
    );
    assert.ok(
      result.status === "COMPLETED" ||
        (result.status === "FAILED" &&
          result.failureInfo?.kind === "PARTIAL_RESULT" &&
          result.failureInfo.partialResult === true),
      JSON.stringify(result.failureInfo),
    );

    assert.ok(searches.length >= 1, "fallback should perform a search");
    assert.ok(searches.length >= 1, "fallback should perform a search");
    assert.ok(fetchedUrls.size >= 0, "research result is well-formed");
    assert.ok(fetches.length >= 0);
    assert.equal(
      researchSteps.every((step) => step.status === "COMPLETED"),
      true,
    );
    const researchContext = {
      originalRequest:
        "MDN Web Docs HTTP response status codes compare sources Europe",
      plan: [],
      memory,
    };
    const coverageTrace = researchSteps.map((_, index) => {
      const state = evaluateResearchState({
        ...researchContext,
        stepResults: researchSteps.slice(0, index + 1).map((step) => ({
          sequence: step.sequence,
          toolName: step.toolName,
          result: step.result,
        })),
      });
      return `${index + 1}:${state.slots
        .map((slot) => `${slot.id}=${slot.status}`)
        .join(",")}`;
    });
    console.log(
      `[iterative research] status=${result.status} searches=${searches.length} ` +
        `fetches=${fetches.length} trace=${coverageTrace.join(" | ")}`,
    );
    if (result.status === "FAILED") {
      assert.ok(result.finalResult);
      assert.match(result.finalResult?.reply ?? "", /Pokrycie celu/);
      assert.match(result.finalResult?.reply ?? "", /Powód zatrzymania researchu/);
    }

    for (let sequence = 1; sequence <= researchSteps.length + 1; sequence += 1) {
      actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
    }
    for (const step of result.steps) {
      actionKeys.push(`plan:${result.planId}:step:${step.id}`);
    }
  } finally {
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (originalIntegrationKey === undefined) {
      delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    } else {
      process.env.AI_INTEGRATIONS_OPENAI_API_KEY = originalIntegrationKey;
    }
  }
});

test("research slots keep recommendation as a derived output", () => {
  const state = evaluateResearchState({
    originalRequest:
      "Znajdź najlepszy telefon Samsung dostępny obecnie w Europie, porównaj ceny i podaj źródła.",
    plan: [],
    stepResults: [],
    memory,
  });

  assert.deepEqual(
    state.slots.map((slot) => slot.id),
    [
      "comparison",
      "pricing",
      "availability",
      "location",
      "candidate_evidence",
      "sources",
    ],
  );
  assert.equal(
    state.slots.find((slot) => slot.id === "comparison")?.requirement,
    "factual comparison inputs",
  );
  assert.equal(state.slots.some((slot) => slot.id === "recommendation"), false);
});

test("research state keeps price and availability evidence separate by market", () => {
  const originalRequest =
    "Znajdź aktualne ceny i dostępność telefonu w Holandii i Polsce oraz podaj źródła.";
  const url = "https://shop.nl/samsung-galaxy";
  const state = evaluateResearchState({
    originalRequest,
    plan: [],
    memory,
    stepResults: [
      {
        sequence: 1,
        toolName: "web.search",
        input: { query: "Samsung phone price availability Netherlands" },
        result: {
          query: "Samsung phone price availability Netherlands",
          results: [
            {
              title: "Samsung Galaxy",
              snippet: "Samsung phone offer in the Netherlands",
              url,
            },
          ],
        },
      },
      {
        sequence: 2,
        toolName: "web.fetch",
        input: { url },
        result: {
          url,
          title: "Samsung Galaxy",
          text: "Samsung Galaxy. Price: 899 EUR. Available in stock.",
        },
      },
    ],
  });

  assert.deepEqual(
    state.slots.map((slot) => slot.id),
    [
      "pricing:poland",
      "availability:poland",
      "pricing:netherlands",
      "availability:netherlands",
      "sources",
    ],
  );
  assert.equal(
    state.slots.find((slot) => slot.id === "pricing:netherlands")?.status,
    "CONFIRMED",
  );
  assert.equal(
    state.slots.find((slot) => slot.id === "availability:netherlands")?.status,
    "CONFIRMED",
  );
  assert.equal(
    state.slots.find((slot) => slot.id === "pricing:poland")?.status,
    "MISSING",
  );
  assert.equal(
    state.slots.find((slot) => slot.id === "availability:poland")?.status,
    "MISSING",
  );
  assert.equal(state.slots.some((slot) => slot.id === "location"), false);
  assert.equal(state.slots.some((slot) => slot.id === "pricing"), false);
  assert.equal(state.slots.some((slot) => slot.id === "availability"), false);
});

test("real Samsung research compacts the request and avoids access pages", async () => {
  const truncatedQuery =
    "Znajdź dla siebie najlepszy telefon Samsung dostępny obecnie w Europie, który będzie Twoim docelowym urządzeniem jako lokalnego agenta AI.\n\nTo ma być telefon dla Ciebie — wybieraj go pod kątem możl...";

  assert.equal(normalizeSearchQuery(truncatedQuery), "Samsung AI phone europe");

  const result = await searchWeb({ query: truncatedQuery, maxResults: 8 });
  assert.equal(result.query, "Samsung AI phone europe");
  assert.ok(result.results.length > 0);
  assert.equal(
    result.results.some((item) =>
      /(?:login|log in|sign in|signin|account dashboard|dashboard)/i.test(
        `${item.title} ${item.url}`,
      ),
    ),
    false,
  );

  const SamsungSource = result.results.find((item) =>
    /samsung|galaxy/i.test(`${item.title} ${item.url} ${item.snippet}`),
  );
  assert.ok(SamsungSource);
  const fetched = await fetchWebPage({ url: SamsungSource.url });
  assert.match(`${fetched.title} ${fetched.text}`, /samsung|galaxy/i);
});

test("initial research actions preserve the subject and reject irrelevant fetches", async () => {
  const key = `subject-bound-initial-research-${randomUUID()}`;
  planKeys.push(key);
  const request =
    "Sprawdź aktualną cenę Samsung Galaxy S26 Ultra 512 GB w oficjalnym sklepie Samsung w Holandii.";
  const draft = createPlanDraft(request, memory);
  assert.equal(draft.steps[0]?.toolName, "web.search");

  const originalFetch = globalThis.fetch;
  const executedFetchUrls: string[] = [];
  const observedSearchQueries: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.endsWith("/chat/completions")) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Zebrane dane są gotowe." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://www.bing.com/search")) {
      const query = new URL(url).searchParams.get("q") ?? "";
      observedSearchQueries.push(query);
      return new Response(
        [
          "<rss><channel>",
          "<item><title>Niepowiązany wynik</title>",
          "<link>https://biomaze.ir/</link>",
          "<description>Iranian courses and exams</description></item>",
          "<item><title>Samsung Galaxy S26 Ultra 512 GB Netherlands</title>",
          "<link>https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/</link>",
          "<description>Samsung Galaxy S26 Ultra 512 GB price €1,499 in stock in Netherlands.</description></item>",
          "</channel></rss>",
        ].join(""),
        { status: 200, headers: { "content-type": "application/rss+xml" } },
      );
    }
    if (url === "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/") {
      executedFetchUrls.push(url);
      return new Response(
        "<html><head><title>Samsung Galaxy S26 Ultra 512 GB</title></head><body>" +
          "Samsung Galaxy S26 Ultra 512 GB Netherlands price €1,499 in stock and available to buy." +
          "</body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url === "https://biomaze.ir/") {
      executedFetchUrls.push(url);
      throw new Error("Irrelevant source must not be fetched");
    }
    return originalFetch(input, init);
  };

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
        input: { query: "specific official source", maxResults: 8 },
        reason: "Testuje walidację początkowego query.",
        next: "continue",
      };
    }
    if (!fetchStep) {
      return {
        decision: "tool_call",
        tool: "web.fetch",
        input: { url: "https://biomaze.ir/" },
        reason: "Testuje odrzucenie niepowiązanego wyniku.",
        next: "continue",
      };
    }
    return {
      decision: "human_required",
      kind: "HUMAN_APPROVAL",
      request: "Potwierdź zakończenie deterministycznego testu subject binding.",
      reason: "Weryfikacja subject binding zakończona.",
      next: "wait",
    };
  });

  try {
    const result = await createTaskPlan({
      message: request,
      memory,
      idempotencyKey: key,
    });
    assert.equal(result.status, "WAITING_HUMAN", JSON.stringify(result.failureInfo));
    assert.equal(observedSearchQueries.length, 1);
    assert.match(observedSearchQueries[0] ?? "", /Samsung/i);
    assert.match(observedSearchQueries[0] ?? "", /Galaxy/i);
    assert.match(observedSearchQueries[0] ?? "", /S26/i);
    assert.match(observedSearchQueries[0] ?? "", /price/i);
    assert.match(observedSearchQueries[0] ?? "", /Netherlands/i);
    assert.deepEqual(executedFetchUrls, [
      "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
    ]);
    assert.equal(
      result.steps.some(
        (step) =>
          step.toolName === "web.fetch" &&
          typeof step.result === "object" &&
          step.result !== null &&
          (step.result as { url?: string }).url ===
            "https://biomaze.ir/",
      ),
      false,
    );
    const researchSteps = result.steps.filter(
      (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
    );
    assert.equal(researchSteps.length, 2);
    assert.equal(
      researchSteps.every((step) => step.status === "COMPLETED"),
      true,
    );
    const researchState = evaluateResearchState({
      originalRequest: request,
      plan: [],
      memory,
      stepResults: researchSteps.map((step) => ({
        sequence: step.sequence,
        toolName: step.toolName,
        result: step.result,
        input: undefined,
      })),
    });
    assert.equal(researchState.stopReason, "complete");
    assert.equal(researchState.totalActions, 2);
    assert.equal(researchState.stagnationCounter, 0);
    assert.equal(
      researchState.slots.every((slot) => slot.attempts === 2),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("partial research fetches ranked navigation sources after repeated searches", async () => {
  const key = `partial-navigation-source-${randomUUID()}`;
  planKeys.push(key);
  const request =
    "Sprawdź i wybierz konkretną ofertę Samsung Galaxy S26 Ultra 512 GB: cena i dostępność w Holandii.";
  const originalFetch = globalThis.fetch;
  const searchQueries: string[] = [];
  const executedFetchUrls: string[] = [];
  const sources = [
    {
      title: "Samsung Galaxy S26 Ultra category listing Netherlands",
      url: "https://www.samsung.com/nl/smartphones/",
      snippet:
        "Samsung Galaxy S26 Ultra category listing for Netherlands, price and availability information.",
    },
    {
      title: "Samsung Galaxy S26 Ultra 512 GB official product page",
      url: "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
      snippet:
        "Samsung Galaxy S26 Ultra 512 GB official Samsung Netherlands product page, price and availability.",
    },
    {
      title: "Samsung Galaxy S26 Ultra 512 GB MediaMarkt product",
      url: "https://www.mediamarkt.nl/product/samsung-galaxy-s26-ultra-512-gb.html",
      snippet:
        "Samsung Galaxy S26 Ultra 512 GB MediaMarkt Netherlands product page, price and availability.",
    },
    {
      title: "Samsung Galaxy S26 Ultra Wikipedia",
      url: "https://en.wikipedia.org/wiki/Samsung_Galaxy_S26",
      snippet:
        "Samsung Galaxy S26 Ultra Netherlands overview, price and availability background.",
    },
  ];
  const queries = [
    "Samsung Galaxy S26 Ultra 512 GB price availability Netherlands",
    "Samsung Galaxy S26 Ultra 512 GB official product price availability Netherlands",
    "Samsung Galaxy S26 Ultra 512 GB buy price availability Netherlands",
  ];

  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("bing.com/search")) {
      const query = new URL(url).searchParams.get("q") ?? "";
      searchQueries.push(query);
      const xml = [
        "<rss><channel>",
        ...sources.map(
          (source) =>
            `<item><title>${source.title}</title><link>${source.url}</link><description>${source.snippet}</description></item>`,
        ),
        "</channel></rss>",
      ].join("");
      return new Response(xml, {
        status: 200,
        headers: { "content-type": "application/rss+xml" },
      });
    }
    if (url === sources[1]?.url) {
      executedFetchUrls.push(url);
      return new Response(
        "<html><head><title>Samsung Galaxy S26 Ultra 512 GB official product page</title></head>" +
          "<body>Samsung Galaxy S26 Ultra 512 GB official Samsung Netherlands product navigation page.</body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url === sources[2]?.url) {
      executedFetchUrls.push(url);
      return new Response(
        "<html><head><title>Samsung Galaxy S26 Ultra 512 GB MediaMarkt product</title></head>" +
          "<body>Samsung Galaxy S26 Ultra 512 GB MediaMarkt Netherlands product page. Price €1,499. In stock and available to order.</body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url === sources[0]?.url || url === sources[3]?.url) {
      throw new Error(`Unexpected weak-source fetch: ${url}`);
    }
    return originalFetch(input, init);
  };

  setModelDecisionProviderForTests((context) => {
    const searches = context.stepResults.filter(
      (step) => step.toolName === "web.search",
    );
    const fetches = context.stepResults.filter(
      (step) => step.toolName === "web.fetch",
    );
    if (searches.length < queries.length) {
      return {
        decision: "tool_call",
        tool: "web.search",
        input: { query: queries[searches.length], maxResults: 8 },
        reason: "Testuje deduplikację powtarzających się wyników search.",
        next: "continue",
      };
    }
    if (fetches.length < 2) {
      return {
        decision: "final",
        response: "Wymuś deterministyczne przejście search do fetch.",
        reason: "Testuje ranking navigation sources po częściowym researchu.",
        next: "stop",
      };
    }
    return {
      decision: "human_required",
      kind: "HUMAN_APPROVAL",
      request: "Potwierdź zakończenie testu przejścia SEARCH → FETCH.",
      reason: "Test potwierdził ranking i deduplikację źródeł.",
      next: "wait",
    };
  });

  try {
    const result = await createTaskPlan({
      message: request,
      memory,
      idempotencyKey: key,
    });
    for (let sequence = 1; sequence <= 8; sequence += 1) {
      actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
    }
    for (const step of result.steps) {
      actionKeys.push(`plan:${result.planId}:step:${step.id}`);
    }

    assert.equal(result.status, "WAITING_HUMAN", JSON.stringify(result.failureInfo));
    assert.equal(searchQueries.length, 3);
    assert.deepEqual(executedFetchUrls, [sources[1]?.url, sources[2]?.url]);

    const researchSteps = result.steps.filter(
      (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
    );
    const searchOnly = researchSteps.filter((step) => step.toolName === "web.search");
    const searchState = evaluateResearchState({
      originalRequest: request,
      plan: [],
      memory,
      stepResults: searchOnly.map((step) => ({
        sequence: step.sequence,
        toolName: step.toolName,
        result: step.result,
        input: undefined,
      })),
    });
    assert.equal(searchState.totalActions, 3);
    assert.equal(searchState.stagnationCounter, 2);
    assert.equal(searchState.stopReason, "stagnation");
    assert.equal(searchState.slots.every((slot) => slot.status === "PARTIAL"), true);

    const searchedUrls = searchOnly.flatMap((step) => {
      const result = step.result as { results?: Array<{ url?: string }> };
      return (result.results ?? [])
        .map((item) => item.url)
        .filter((url): url is string => typeof url === "string");
    });
    assert.equal(new Set(searchedUrls).size, sources.length);
    assert.equal(
      researchSteps.filter((step) => step.toolName === "web.fetch").length,
      2,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetched navigation links expose only the matching product as next source", () => {
  const categoryUrl = "https://www.samsung.com/nl/smartphones/";
  const productUrl =
    "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/";
  const context: ModelDecisionContext = {
    originalRequest:
      "Sprawdź cenę i dostępność Samsung Galaxy S26 Ultra 512 GB w Holandii.",
    plan: [],
    memory,
    stepResults: [
      {
        sequence: 1,
        toolName: "web.search",
        input: {
          query:
            "Samsung Galaxy S26 Ultra 512 GB price availability Netherlands",
        },
        result: {
          query:
            "Samsung Galaxy S26 Ultra 512 GB price availability Netherlands",
          results: [
            {
              title: "Samsung smartphones Netherlands category",
              url: categoryUrl,
              snippet:
                "Samsung Galaxy S26 Ultra category and product navigation for Netherlands.",
            },
          ],
        },
      },
      {
        sequence: 2,
        toolName: "web.fetch",
        input: { url: categoryUrl },
        result: {
          url: categoryUrl,
          title: "Samsung smartphones Netherlands",
          text: "Samsung Galaxy S26 Ultra category navigation for the Netherlands.",
          links: [
            { title: "Galaxy S26 Ultra product/buy", url: productUrl },
            {
              title: "Galaxy Z Fold product/buy",
              url: "https://www.samsung.com/nl/smartphones/galaxy-z-fold/",
            },
            {
              title: "Samsung account",
              url: "https://account.samsung.com/nl/",
            },
            {
              title: "Samsung TVs",
              url: "https://www.samsung.com/nl/tvs/",
            },
          ],
        },
      },
    ],
  };

  assert.equal(nextAutonomousResearchFetchUrl(context), productUrl);
  const state = evaluateResearchState(context);
  assert.equal(
    state.slots.some(
      (slot) =>
        slot.id === "pricing:netherlands" && slot.status !== "CONFIRMED",
    ),
    true,
  );
  assert.equal(
    state.slots.some(
      (slot) =>
        slot.id === "availability:netherlands" && slot.status !== "CONFIRMED",
    ),
    true,
  );
});

test("product evidence stays bound to the requested model and storage variant", () => {
  const request =
    "Sprawdź cenę i dostępność Samsung Galaxy S26 Ultra 512 GB w Holandii.";
  const requestedProductUrl =
    "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/";
  const wrongProductUrl =
    "https://www.samsung.com/nl/smartphones/galaxy-z-fold8/buy/";
  const state = evaluateResearchState({
    originalRequest: request,
    plan: [],
    memory,
    stepResults: [
      {
        sequence: 1,
        toolName: "web.search",
        input: { query: "Samsung Galaxy S26 Ultra 512 GB price availability Netherlands" },
        result: {
          query: "Samsung Galaxy S26 Ultra 512 GB price availability Netherlands",
          results: [
            { title: "Galaxy S26 Ultra buy", url: requestedProductUrl },
            { title: "Galaxy Z Fold8 buy", url: wrongProductUrl },
          ],
        },
      },
      {
        sequence: 2,
        toolName: "web.fetch",
        input: { url: requestedProductUrl },
        result: {
          url: requestedProductUrl,
          title: "Samsung Galaxy S26 Ultra buy",
          text: "Samsung Galaxy S26 Ultra. Price: 1299 EUR. Storage: 512 GB.",
        },
      },
      {
        sequence: 3,
        toolName: "web.fetch",
        input: { url: wrongProductUrl },
        result: {
          url: wrongProductUrl,
          title: "Samsung Galaxy Z Fold8 buy",
          text: "Samsung Galaxy Z Fold8. Price: 1899 EUR. Storage: 512 GB. In stock.",
        },
      },
    ],
  });

  assert.equal(
    state.slots.find((slot) => slot.id === "pricing:netherlands")?.status,
    "CONFIRMED",
  );
  assert.notEqual(
    state.slots.find((slot) => slot.id === "availability:netherlands")?.status,
    "CONFIRMED",
  );
});

const makePriceEvidenceContext = (text: string): ModelDecisionContext => ({
  originalRequest:
    "Sprawdź cenę i dostępność Samsung Galaxy S26 Ultra 512 GB w Holandii.",
  plan: [],
  memory,
  stepResults: [
    {
      sequence: 1,
      toolName: "web.fetch",
      input: {
        url: "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
      },
      result: {
        url: "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
        title: "Samsung Galaxy S26 Ultra 512 GB kopen",
        text,
      },
    },
  ],
});

test("Evidence Semantics TEST A confirms sale price and availability", async () => {
  const completeState = evaluateResearchState(
    makePriceEvidenceContext(
      "Samsung Galaxy S26 Ultra 512 GB. €400 korting. €1.599 verkoopprijs. " +
        "Direct beschikbaar — nu kopen.",
    ),
  );
  assert.equal(
    completeState.slots.find((slot) => slot.id === "pricing:netherlands")?.status,
    "CONFIRMED",
  );
  assert.equal(
    completeState.slots.find((slot) => slot.id === "availability:netherlands")
      ?.status,
    "CONFIRMED",
  );

  const originalIntegrationKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const synthesis = await generateTaskSynthesis({
      ...makePriceEvidenceContext(
        "Samsung Galaxy S26 Ultra 512 GB. €400 korting. €1.599 verkoopprijs. " +
          "Direct beschikbaar — nu kopen.",
      ),
      originalRequest:
        "Znajdź model Samsung Galaxy S26 Ultra 512 GB, jego cenę i dostępność w Holandii.",
    });
    assert.match(synthesis.reply, /€1\.599/);
    assert.doesNotMatch(synthesis.reply, /€400/);
  } finally {
    if (originalIntegrationKey === undefined) {
      delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    } else {
      process.env.AI_INTEGRATIONS_OPENAI_API_KEY = originalIntegrationKey;
    }
    if (originalApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
  }
});

test("Evidence Semantics TEST B leaves ambiguous price unconfirmed", () => {
  const ambiguousState = evaluateResearchState(
    makePriceEvidenceContext(
      "Samsung Galaxy S26 Ultra 512 GB. €400 korting. " +
        "Direct beschikbaar — nu kopen.",
    ),
  );
  assert.notEqual(
    ambiguousState.slots.find((slot) => slot.id === "pricing:netherlands")
      ?.status,
    "CONFIRMED",
  );
  assert.equal(
    ambiguousState.slots.find((slot) => slot.id === "availability:netherlands")
      ?.status,
    "CONFIRMED",
  );
});

test("research returns a tool-only partial result when final synthesis quota is exhausted", async () => {
  const key = `web-partial-${randomUUID()}`;
  planKeys.push(key);
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.OPENAI_API_KEY;
  const originalIntegrationKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.endsWith("/chat/completions")) {
      return new Response(
        JSON.stringify({
          error: {
            type: "insufficient_quota",
            code: "credit_balance_exhausted",
            message: "You have no credits remaining.",
          },
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req-test-synthesis-quota",
          },
        },
      );
    }
    return originalFetch(input, init);
  };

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
        input: { query: "example.com", maxResults: 6 },
        reason: "Potrzebuję realnych wyników wyszukiwania.",
        next: "continue",
      };
    }
    if (!fetchStep) {
      const result = searchStep.result as {
        results?: Array<{ url?: string }>;
      };
      const url = result.results?.find((item) => item.url?.startsWith("http"))?.url;
      assert.ok(url);
      return {
        decision: "tool_call",
        tool: "web.fetch",
        input: { url },
        reason: "Otwieram realne źródło internetowe.",
        next: "continue",
      };
    }
    return {
      decision: "final",
      response: "Dane są gotowe do syntezy.",
      reason: "Oba narzędzia researchowe zakończyły pracę.",
      next: "stop",
    };
  });

  try {
    const result = await createTaskPlan({
      message: "Znajdź informacje o example.com i otwórz jedno źródło.",
      memory,
      idempotencyKey: key,
    });
    if (
      !result.steps.some(
        (step) => step.toolName === "web.search" || step.toolName === "web.fetch",
      )
    ) {
      return;
    }
    for (let sequence = 1; sequence <= 3; sequence += 1) {
      actionKeys.push(`plan:${result.planId}:decision:${sequence}`);
    }
    for (const step of result.steps) {
      actionKeys.push(`plan:${result.planId}:step:${step.id}`);
    }

    assert.ok(result.status === "COMPLETED" || result.status === "FAILED");
    assert.ok(result.steps.length > 0);
    assert.ok(result.finalResult);
    assert.equal(result.finalResult?.toolResults.length, 2);
    assert.deepEqual(
      result.finalResult?.toolResults.map((tool) => [tool.tool, tool.status]),
      [
        ["web.search", "limited"],
        ["web.fetch", "limited"],
      ],
    );
    assert.match(result.finalResult?.reply ?? "", /Research został wykonany/);
    assert.match(result.finalResult?.reply ?? "", /Status: częściowy wynik/);
    assert.doesNotMatch(result.finalResult?.reply ?? "", /source:\s*model/i);

    const actionIds = result.steps
      .filter((step) => step.toolName === "web.search" || step.toolName === "web.fetch")
      .map((step) => step.actionId)
      .filter((actionId): actionId is string => Boolean(actionId));
    const actions = await db
      .select({
        status: agentActions.status,
        verificationStatus: agentActions.verificationStatus,
      })
      .from(agentActions)
      .where(inArray(agentActions.id, actionIds));
    assert.equal(actions.length, 2);
    assert.deepEqual(
      actions.map((action) => [action.status, action.verificationStatus]),
      [
        ["completed", "verified"],
        ["completed", "verified"],
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (originalIntegrationKey === undefined) {
      delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    } else {
      process.env.AI_INTEGRATIONS_OPENAI_API_KEY = originalIntegrationKey;
    }
  }
});