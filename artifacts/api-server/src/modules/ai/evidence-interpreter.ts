import { z } from "zod";
import { ModelGateway } from "./model-gateway";

const EvidenceFieldSchema = z.object({
  status: z.enum(["CONFIRMED", "PARTIAL", "MISSING"]),
  value: z.string().nullable(),
  reason: z.string(),
  evidenceQuote: z.string().nullable(),
}).strict();

export const EvidenceInterpretationSchema = z.object({
  price: EvidenceFieldSchema,
  availability: EvidenceFieldSchema,
}).strict();

export type EvidenceInterpretation = z.infer<
  typeof EvidenceInterpretationSchema
>;

export type EvidenceInterpretationInput = {
  requestedCandidate: string;
  requestedVariant: string;
  requestedMarket: string;
  requirement: string;
  sourceUrl: string;
  fetchedFragment: string;
};

export class EvidenceInterpreter {
  constructor(private readonly gateway: ModelGateway) {}

  async interpret(
    input: EvidenceInterpretationInput,
  ): Promise<EvidenceInterpretation> {
    const result = await this.gateway.consult({
      task:
        "Interpret the supplied webpage evidence for price and availability. " +
        "Return only the requested structured response. Do not perform tools.",
      context: {
        requestedCandidate: input.requestedCandidate,
        requestedVariant: input.requestedVariant,
        requestedMarket: input.requestedMarket,
        requirement: input.requirement,
        sourceUrl: input.sourceUrl,
      },
      responseContract:
        "price and availability fields, each with status, nullable value, reason, and nullable evidenceQuote",
      evidence: input.fetchedFragment,
      responseSchema: EvidenceInterpretationSchema,
      budget: { timeoutMs: 15_000, maxTokens: 500 },
    });

    if (result.status === "completed") return result.output;
    if (result.code === "MODEL_UNAVAILABLE") {
      return conservativeEvidenceFallback(input.fetchedFragment);
    }
    throw new Error(`Evidence interpretation rejected: ${result.error}`);
  }
}

const conservativeEvidenceFallback = (
  fetchedFragment: string,
): EvidenceInterpretation => {
  const status = fetchedFragment.trim().length > 0 ? "PARTIAL" : "MISSING";
  const reason =
    "MODEL_UNAVAILABLE: semantic evidence interpretation was not available";
  return {
    price: {
      status,
      value: null,
      reason,
      evidenceQuote: null,
    },
    availability: {
      status,
      value: null,
      reason,
      evidenceQuote: null,
    },
  };
};
