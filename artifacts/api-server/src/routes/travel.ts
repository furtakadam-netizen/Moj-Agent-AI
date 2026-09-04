import { Router, type IRouter } from "express";
import { SearchFlightsBody, SearchFlightsResponse } from "@workspace/api-zod";
import { searchFlightOffers } from "../modules/flights/amadeus";
import { evaluateActionPolicy } from "../modules/policy/policy-engine";

const router: IRouter = Router();

router.post("/travel/flights/search", async (req, res) => {
  const parsed = SearchFlightsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Parametry wyszukiwania lotu są nieprawidłowe." });
    return;
  }

  try {
    const policy = evaluateActionPolicy("flights.search");
    if (policy.decision !== "allow") {
      res.status(policy.decision === "approval" ? 202 : 403).json({
        error: policy.reason,
      });
      return;
    }
    const result = await searchFlightOffers(parsed.data);
    res.json(SearchFlightsResponse.parse(result));
  } catch (error) {
    req.log.error({ err: error }, "Flight search failed");
    res.status(502).json({ error: "Nie udało się pobrać ofert lotniczych." });
  }
});

export default router;