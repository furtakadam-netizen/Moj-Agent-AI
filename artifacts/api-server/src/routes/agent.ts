import { Router, type IRouter } from "express";
import {
  GetAgentStatusResponse,
  SendAgentMessageBody,
  SendAgentMessageResponse,
} from "@workspace/api-zod";
import {
  ActionInProgressError,
  CorrectionRequiredError,
  executeAgentMessageAction,
  IdempotencyConflictError,
  PolicyBypassError,
} from "../modules/actions/action-gateway";
import { evaluateActionPolicy } from "../modules/policy/policy-engine";

const router: IRouter = Router();

router.get("/agent/status", (_req, res) => {
  const data = GetAgentStatusResponse.parse({
    name: "Mój Agent AI",
    state: "ready",
    privacy: "Pamięć użytkownika pozostaje na urządzeniu",
    capabilities: [
      "Rozumienie poleceń po polsku",
      "Selektywne używanie pamięci lokalnej",
      "Wyszukiwanie ofert lotniczych",
      "Modułowa architektura narzędzi",
    ],
    tools: [
      { id: "flights.search", label: "Loty", state: "ready" },
      { id: "hotels.search", label: "Hotele", state: "planned" },
      { id: "trains.search", label: "Pociągi", state: "planned" },
      { id: "buses.search", label: "Autobusy", state: "planned" },
      { id: "cars.search", label: "Samochody", state: "planned" },
    ],
  });
  res.json(data);
});

router.post("/agent/message", async (req, res) => {
  const parsed = SendAgentMessageBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Wiadomość lub kontekst pamięci ma nieprawidłowy format." });
    return;
  }

  try {
    const policy = evaluateActionPolicy("agent.message");
    if (policy.decision === "deny") {
      res.status(403).json({ error: policy.reason });
      return;
    }
    if (policy.decision === "approval") {
      res.status(202).json({ error: policy.reason });
      return;
    }

    const result = await executeAgentMessageAction({
      policyGrant: policy.grant,
      idempotencyKey: parsed.data.idempotencyKey,
      message: parsed.data.message,
      memory: parsed.data.memory,
    });
    res.json(SendAgentMessageResponse.parse(result));
  } catch (error) {
    if (error instanceof ActionInProgressError) {
      res.status(409).json({ error: "To wykonanie nadal trwa. Ponów za chwilę z tym samym kluczem." });
      return;
    }
    if (error instanceof IdempotencyConflictError) {
      res.status(409).json({
        error: "Ten klucz ponowienia jest już przypisany do innej wiadomości.",
      });
      return;
    }
    if (error instanceof PolicyBypassError) {
      res.status(403).json({ error: "Akcja została zablokowana przez Policy Engine." });
      return;
    }
    if (error instanceof CorrectionRequiredError) {
      res.status(error.strategy === "REQUEST_HUMAN" ? 422 : 502).json({
        error:
          error.strategy === "REQUEST_HUMAN"
            ? "Wynik wymaga sprawdzenia przez człowieka."
            : "Wykonanie zostało bezpiecznie przerwane.",
        correction: error.strategy,
      });
      return;
    }
    req.log.error({ err: error }, "Agent request failed");
    res.status(502).json({ error: "Agent chwilowo nie może wykonać tego polecenia." });
  }
});

export default router;