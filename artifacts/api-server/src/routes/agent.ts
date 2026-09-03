import { Router, type IRouter } from "express";
import {
  GetAgentStatusResponse,
  SendAgentMessageBody,
  SendAgentMessageResponse,
} from "@workspace/api-zod";
import { handleAgentMessage } from "../modules/agent/service";
import {
  ActionInProgressError,
  runPersistentAction,
} from "../modules/runner/persistent-runner";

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
    const run = await runPersistentAction(
      parsed.data.idempotencyKey,
      "agent.message",
      () => handleAgentMessage(parsed.data.message, parsed.data.memory),
    );
    res.json(SendAgentMessageResponse.parse(run.result));
  } catch (error) {
    if (error instanceof ActionInProgressError) {
      res.status(409).json({ error: "To wykonanie nadal trwa. Ponów za chwilę z tym samym kluczem." });
      return;
    }
    req.log.error({ err: error }, "Agent request failed");
    res.status(502).json({ error: "Agent chwilowo nie może wykonać tego polecenia." });
  }
});

export default router;