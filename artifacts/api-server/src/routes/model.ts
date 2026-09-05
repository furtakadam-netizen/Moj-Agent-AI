import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import { createDefaultCapabilityRegistry } from "../modules/capabilities/capability-adapters";
import { CapabilityRouter } from "../modules/capabilities/capability-router";
import { MultiModelConsultRequestSchema } from "../modules/ai/multi-model-gateway";
import { evaluateActionPolicy } from "../modules/policy/policy-engine";

const router: IRouter = Router();
const capabilityRouter = new CapabilityRouter(createDefaultCapabilityRegistry());

const unavailableActionGateway = {
  async executeRegisteredToolAction(): Promise<never> {
    throw new Error("Action Gateway is not used by model.consultMany");
  },
  async executeHumanAction(): Promise<never> {
    throw new Error("Human Gateway is not used by model.consultMany");
  },
};

router.post("/capabilities/model.consultMany", async (req, res): Promise<void> => {
  const parsed = MultiModelConsultRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Parametry model.consultMany mają nieprawidłowy format.",
    });
    return;
  }

  const policy = evaluateActionPolicy("model.consultMany");
  if (policy.decision !== "allow") {
    res.status(403).json({ error: "Capability została zablokowana przez Policy Engine." });
    return;
  }

  const idempotencyKey =
    req.header("Idempotency-Key")?.trim() || randomUUID();
  const result = await capabilityRouter.execute(
    "model.consultMany",
    { request: parsed.data },
    {
      idempotencyKey,
      planId: "api:model.consultMany",
      stepId: idempotencyKey,
      policyGrant: policy.grant,
      actionGateway: unavailableActionGateway,
    },
  );

  if (result.status !== "completed") {
    res.status(502).json(result);
    return;
  }
  res.json(result.output);
});

export default router;