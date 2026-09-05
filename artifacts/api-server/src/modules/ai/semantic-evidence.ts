import {
  ConfiguredOpenAIExternalModelProvider,
  evidenceInterpretationInputForStep,
  type ModelDecisionContext,
} from "./provider";
import { EvidenceInterpreter } from "./evidence-interpreter";
import { ModelGateway } from "./model-gateway";

export type EvidenceInterpreterLike = Pick<EvidenceInterpreter, "interpret">;

const defaultEvidenceInterpreter = (): EvidenceInterpreter =>
  new EvidenceInterpreter(
    new ModelGateway(new ConfiguredOpenAIExternalModelProvider()),
  );

export async function enrichModelDecisionContext(
  context: ModelDecisionContext,
  interpreter: EvidenceInterpreterLike = defaultEvidenceInterpreter(),
): Promise<ModelDecisionContext> {
  const fetchedStep = [...context.stepResults]
    .reverse()
    .find((step) => step.toolName === "web.fetch");
  if (!fetchedStep) return context;

  const input = evidenceInterpretationInputForStep(context, fetchedStep);
  if (!input) return context;

  const interpretation = await interpreter.interpret(input);
  return {
    ...context,
    semanticEvidence: [
      ...(context.semanticEvidence ?? []).filter(
        (item) => item.sequence !== fetchedStep.sequence,
      ),
      {
        sequence: fetchedStep.sequence,
        sourceUrl: input.sourceUrl,
        interpretation,
      },
    ],
  };
}
