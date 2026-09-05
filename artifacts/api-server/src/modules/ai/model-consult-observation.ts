import type { MultiModelConsultResult } from "./multi-model-gateway";

export type MultiModelConsultObservation = {
  capability: "model.consultMany";
  status: MultiModelConsultResult["status"];
  providers: Array<{
    providerId: string;
    model?: string;
    status: "completed" | "failed" | "unavailable";
    outputPreview?: string;
    evidenceRef?: string;
    error?: string;
    truncated?: boolean;
  }>;
};

const OBSERVATION_PREVIEW_LIMIT = 300;

const outputPreview = (
  output: unknown,
): { outputPreview?: string; truncated?: boolean } => {
  if (output === undefined) return {};
  let text: string;
  try {
    text = typeof output === "string" ? output : JSON.stringify(output);
  } catch {
    text = String(output);
  }
  if (text.length <= OBSERVATION_PREVIEW_LIMIT) {
    return { outputPreview: text };
  }
  return {
    outputPreview: text.slice(0, OBSERVATION_PREVIEW_LIMIT),
    truncated: true,
  };
};

export const toMultiModelConsultObservation = (
  result: MultiModelConsultResult,
): MultiModelConsultObservation => ({
  capability: "model.consultMany",
  status: result.status,
  providers: result.results.map((providerResult) => ({
    providerId: providerResult.providerId,
    ...(providerResult.model ? { model: providerResult.model } : {}),
    status: providerResult.status,
    ...outputPreview(providerResult.output),
    ...(providerResult.error ? { error: providerResult.error } : {}),
  })),
});