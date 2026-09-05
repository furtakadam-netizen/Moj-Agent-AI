import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryContext } from "@workspace/api-zod";
import { enrichModelDecisionContext } from "./semantic-evidence";
import type { EvidenceInterpreterLike } from "./semantic-evidence";
import type { EvidenceInterpretationInput } from "./evidence-interpreter";
import type { ModelDecisionContext } from "./provider";

const memory: MemoryContext = {
  recentMessages: [],
  relevantNotes: [],
  preferences: [],
  projects: [],
};

test("PRIMARY decision context receives validated semantic evidence after web.fetch", async () => {
  let received: EvidenceInterpretationInput | undefined;
  const interpreter: EvidenceInterpreterLike = {
    async interpret(input) {
      received = input;
      return {
        price: {
          status: "PARTIAL",
          value: null,
          reason: "Discount is not a sale price.",
          evidenceQuote: "Ontvang tijdelijk tot €400 voordeel",
        },
        availability: {
          status: "PARTIAL",
          value: null,
          reason: "The requested combination is unavailable.",
          evidenceQuote: "Combinatie niet beschikbaar",
        },
      };
    },
  };
  const context: ModelDecisionContext = {
    originalRequest:
      "Sprawdź Samsung Galaxy S26 Ultra 512 GB w Nederland.",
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
          text:
            "Samsung Galaxy S26 Ultra 512 GB. " +
            "Ontvang tijdelijk tot €400 voordeel. " +
            "Combinatie niet beschikbaar.",
        },
      },
    ],
  };

  const enriched = await enrichModelDecisionContext(context, interpreter);

  assert.equal(received?.requestedCandidate, "Samsung Galaxy S26 Ultra");
  assert.equal(received?.requestedVariant, "512 GB");
  assert.equal(received?.requestedMarket, "Netherlands");
  assert.equal(
    enriched.semanticEvidence?.[0]?.sourceUrl,
    "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
  );
  assert.equal(
    (enriched.semanticEvidence?.[0]?.interpretation as { price: { status: string } })
      .price.status,
    "PARTIAL",
  );
});