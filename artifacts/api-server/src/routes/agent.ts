import { Router, type IRouter } from "express";
import {
  CreateAgentTaskBody,
  CreateAgentTaskResponse,
  DecideAgentTaskBody,
  DecideAgentTaskParams,
  DecideAgentTaskResponse,
  GetAgentTaskParams,
  GetAgentTaskResponse,
  GetAgentStatusResponse,
  ListHumanActionsResponse,
  CompleteHumanActionParams,
  CompleteHumanActionBody,
  CompleteHumanActionResponse,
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
import {
  completeHumanAction,
  HumanDecisionConflictError,
  listPendingHumanActions,
} from "../modules/human/human-gateway";
import {
  createTaskPlan,
  decideTask,
  getTaskSnapshot,
  runTaskPlan,
  TaskNotFoundError,
  TaskStateConflictError,
} from "../modules/orchestrator/orchestrator";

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
      "Wyszukiwanie noclegów",
      "Wyszukiwanie transportu lokalnego",
      "Wyszukiwanie informacji w realnym internecie",
      "Czytanie treści publicznych stron",
      "Bezpieczne akcje na zarejestrowanym urządzeniu lokalnym",
      "Modułowa architektura narzędzi",
    ],
    tools: [
      { id: "flights.search", label: "Loty", state: "ready" },
      { id: "hotels.search", label: "Hotele", state: "ready" },
      { id: "transport.search", label: "Transport", state: "ready" },
      { id: "web.search", label: "Internet — wyszukiwanie", state: "ready" },
      { id: "web.fetch", label: "Internet — treść stron", state: "ready" },
      { id: "local.echo", label: "Urządzenie lokalne — echo", state: "ready" },
      { id: "local.system_info", label: "Urządzenie lokalne — informacje systemowe", state: "ready" },
      { id: "local.files.list", label: "Urządzenie lokalne — lista plików", state: "ready" },
      { id: "local.files.read", label: "Urządzenie lokalne — odczyt plików", state: "ready" },
      { id: "local.files.write", label: "Urządzenie lokalne — zapis plików (approval)", state: "ready" },
      { id: "local.clipboard.read", label: "Urządzenie lokalne — odczyt schowka", state: "ready" },
      { id: "local.clipboard.write", label: "Urządzenie lokalne — zapis schowka (approval)", state: "ready" },
      { id: "local.notification", label: "Urządzenie lokalne — powiadomienie", state: "ready" },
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

router.post("/agent/tasks", async (req, res): Promise<void> => {
  const parsed = CreateAgentTaskBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Zadanie lub kontekst pamięci ma nieprawidłowy format." });
    return;
  }

  try {
    const result = await createTaskPlan(parsed.data);
    res.json(CreateAgentTaskResponse.parse(result));
  } catch (error) {
    if (error instanceof ActionInProgressError || error instanceof IdempotencyConflictError) {
      res.status(409).json({ error: "To wykonanie nadal trwa. Ponów za chwilę z tym samym kluczem." });
      return;
    }
    req.log.error({ err: error }, "Durable agent task failed");
    res.status(502).json({ error: "Nie udało się przygotować trwałego zadania." });
  }
});

router.get("/agent/tasks/:planId", async (req, res): Promise<void> => {
  const params = GetAgentTaskParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Nieprawidłowy identyfikator planu." });
    return;
  }
  try {
    const result = await getTaskSnapshot(params.data.planId);
    res.json(GetAgentTaskResponse.parse(result));
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      res.status(404).json({ error: "Plan nie istnieje." });
      return;
    }
    req.log.error({ err: error }, "Durable agent task lookup failed");
    res.status(502).json({ error: "Nie udało się odczytać planu." });
  }
});

router.post("/agent/tasks/:planId/decision", async (req, res): Promise<void> => {
  const params = DecideAgentTaskParams.safeParse(req.params);
  const body = DecideAgentTaskBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Decyzja Human Gateway ma nieprawidłowy format." });
    return;
  }
  try {
    const result = await decideTask({
      planId: params.data.planId,
      decision: body.data.decision,
      idempotencyKey: body.data.idempotencyKey,
      ttlMs: body.data.ttlMs ?? 60_000,
    });
    res.json(DecideAgentTaskResponse.parse(result));
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      res.status(404).json({ error: "Plan nie istnieje." });
      return;
    }
    if (error instanceof TaskStateConflictError) {
      res.status(409).json({ error: error.message });
      return;
    }
    if (error instanceof ActionInProgressError || error instanceof IdempotencyConflictError) {
      res.status(409).json({ error: "To wykonanie nadal trwa. Ponów za chwilę." });
      return;
    }
    req.log.error({ err: error }, "Durable agent task decision failed");
    res.status(502).json({ error: "Nie udało się zastosować decyzji." });
  }
});

router.get("/agent/human-actions", async (req, res): Promise<void> => {
  try {
    res.json(ListHumanActionsResponse.parse(await listPendingHumanActions()));
  } catch (error) {
    req.log.error({ err: error }, "Pending Human Action lookup failed");
    res.status(502).json({ error: "Nie udało się odczytać oczekujących czynności." });
  }
});

router.post(
  "/agent/human-actions/:requestId/result",
  async (req, res): Promise<void> => {
    const params = CompleteHumanActionParams.safeParse(req.params);
    const body = CompleteHumanActionBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Wynik czynności człowieka ma nieprawidłowy format." });
      return;
    }
    try {
      const policy = evaluateActionPolicy("human.action.result");
      if (policy.decision !== "allow") {
        res.status(403).json({ error: "Przekazanie wyniku zostało zablokowane przez Policy Engine." });
        return;
      }
      const completed = await completeHumanAction({
        policyGrant: policy.grant,
        requestId: params.data.requestId,
        idempotencyKey: body.data.idempotencyKey,
        result: body.data.result,
      });
      const task = await runTaskPlan(completed.request.planId);
      res.json(CompleteHumanActionResponse.parse(task));
    } catch (error) {
      if (error instanceof HumanDecisionConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      if (error instanceof TaskNotFoundError) {
        res.status(404).json({ error: "Plan nie istnieje." });
        return;
      }
      req.log.error({ err: error }, "Human Action completion failed");
      res.status(502).json({ error: "Nie udało się zapisać wyniku czynności." });
    }
  },
);

export default router;