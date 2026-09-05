import { z } from "zod";
import type {
  ExternalModelProvider,
  ModelConsultRequest,
} from "../capabilities/execution-contracts";

export type ModelGatewayFailureCode =
  | "MODEL_UNAVAILABLE"
  | "MODEL_INVALID_OUTPUT";

export type ModelGatewayResult<Output> =
  | {
      status: "completed";
      output: Output;
      providerEvidence?: unknown;
    }
  | {
      status: "failed";
      code: ModelGatewayFailureCode;
      error: string;
      retryable: boolean;
    };

export type ModelGatewayRequest<Output> = Omit<ModelConsultRequest, "id" | "goal"> & {
  id?: string;
  goal?: string;
  responseSchema: z.ZodType<Output>;
};

export const MODEL_CONSULT_TIMEOUT_MS = 20_000;

export const effectiveModelConsultTimeoutMs = (timeoutMs?: number): number =>
  Math.max(
    1,
    Math.min(timeoutMs ?? MODEL_CONSULT_TIMEOUT_MS, MODEL_CONSULT_TIMEOUT_MS),
  );

export class ModelGateway {
  constructor(private readonly provider: ExternalModelProvider) {}

  async consult<Output>(
    request: ModelGatewayRequest<Output>,
  ): Promise<ModelGatewayResult<Output>> {
    const providerRequest: ModelConsultRequest = {
      id: request.id ?? `model-consult-${Date.now()}`,
      task: request.task,
      goal: request.goal ?? request.task,
      context: request.context,
      constraints: request.constraints,
      responseContract: request.responseContract,
      evidence: request.evidence,
      budget: request.budget,
    };
    const timeoutMs = effectiveModelConsultTimeoutMs(request.budget?.timeoutMs);

    let providerResult: Awaited<ReturnType<ExternalModelProvider["consult"]>>;
    try {
      providerResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("model.consult timed out")),
          timeoutMs,
        );
        this.provider.consult(providerRequest).then(
          (result) => {
            clearTimeout(timer);
            resolve(result);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    } catch (error) {
      return {
        status: "failed",
        code: "MODEL_UNAVAILABLE",
        error: error instanceof Error ? error.message : "MODEL_UNAVAILABLE",
        retryable: true,
      };
    }

    if (providerResult.status === "failed") {
      return {
        status: "failed",
        code:
          providerResult.error === "MODEL_INVALID_OUTPUT"
            ? "MODEL_INVALID_OUTPUT"
            : "MODEL_UNAVAILABLE",
        error: providerResult.error,
        retryable: providerResult.retryable,
      };
    }

    const parsed = request.responseSchema.safeParse(providerResult.output);
    if (!parsed.success) {
      return {
        status: "failed",
        code: "MODEL_INVALID_OUTPUT",
        error: "External model output failed the response schema",
        retryable: false,
      };
    }

    return {
      status: "completed",
      output: parsed.data,
      providerEvidence: providerResult.evidence,
    };
  }
}
