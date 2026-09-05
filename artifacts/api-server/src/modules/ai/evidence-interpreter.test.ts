import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExternalModelProvider,
  ModelConsultRequest,
  ModelConsultResult,
} from "../capabilities/execution-contracts";
import {
  EvidenceInterpretationSchema,
  EvidenceInterpreter,
} from "./evidence-interpreter";
import { ModelGateway } from "./model-gateway";

const input = {
  requestedCandidate: "Samsung Galaxy S26 Ultra",
  requestedVariant: "512 GB",
  requestedMarket: "NL",
  requirement: "price and availability",
  sourceUrl: "https://www.samsung.com/nl/smartphones/galaxy-s26-ultra/buy/",
  fetchedFragment:
    "Samsung Galaxy S26 Ultra 512 GB. Ontvang tijdelijk tot €400 voordeel. " +
    "Combinatie niet beschikbaar. Purchase Option. Kopen.",
};

const validOutput = {
  price: {
    status: "PARTIAL" as const,
    value: null,
    reason: "The fragment contains an advantage, not a sale price.",
    evidenceQuote: "Ontvang tijdelijk tot €400 voordeel",
  },
  availability: {
    status: "PARTIAL" as const,
    value: null,
    reason: "The combination is explicitly unavailable.",
    evidenceQuote: "Combinatie niet beschikbaar",
  },
};

test("EvidenceInterpreter sends bound evidence through ModelGateway and validates output", async () => {
  let received: ModelConsultRequest | undefined;
  const provider: ExternalModelProvider = {
    async consult(request) {
      received = request;
      return { status: "completed", output: validOutput };
    },
  };

  const result = await new EvidenceInterpreter(
    new ModelGateway(provider),
  ).interpret(input);

  assert.deepEqual(result, validOutput);
  assert.equal(received?.context && (received.context as { requestedCandidate: string }).requestedCandidate, input.requestedCandidate);
  assert.equal(received?.context && (received.context as { requestedMarket: string }).requestedMarket, input.requestedMarket);
  assert.equal(received?.evidence, input.fetchedFragment);
});

test("ModelGateway rejects external output that tries to add candidate or market control fields", async () => {
  const provider: ExternalModelProvider = {
    async consult(): Promise<ModelConsultResult> {
      return {
        status: "completed",
        output: {
          ...validOutput,
          requestedCandidate: "Other phone",
          requestedMarket: "DE",
        },
      };
    },
  };

  const result = await new ModelGateway(provider).consult({
    task: "Interpret evidence",
    responseSchema: EvidenceInterpretationSchema,
    evidence: input.fetchedFragment,
  });

  assert.deepEqual(result, {
    status: "failed",
    code: "MODEL_INVALID_OUTPUT",
    error: "External model output failed the response schema",
    retryable: false,
  });
});

test("MODEL_UNAVAILABLE produces conservative non-confirmed evidence", async () => {
  const provider: ExternalModelProvider = {
    async consult() {
      return {
        status: "failed" as const,
        error: "MODEL_UNAVAILABLE",
        retryable: true,
      };
    },
  };

  const result = await new EvidenceInterpreter(
    new ModelGateway(provider),
  ).interpret(input);

  assert.equal(result.price.status, "PARTIAL");
  assert.equal(result.availability.status, "PARTIAL");
  assert.notEqual(result.price.status, "CONFIRMED");
  assert.notEqual(result.availability.status, "CONFIRMED");
});