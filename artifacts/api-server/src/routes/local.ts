import { Router, type IRouter } from "express";
import { z } from "zod";
import {
  bearerTokenFromHeader,
  claimNextLocalAction,
  completeLocalAction,
  heartbeatLocalDevice,
  LocalActionConflictError,
  LocalActionResultBody,
  LocalDeviceAuthError,
  RegisterLocalDeviceBody,
  registerLocalDevice,
  LocalHeartbeatBody,
} from "../modules/local/local-gateway";
import { runTaskPlan } from "../modules/orchestrator/orchestrator";

const router: IRouter = Router();
const deviceParams = z.object({ deviceId: z.string().uuid() });
const actionParams = z.object({
  deviceId: z.string().uuid(),
  actionId: z.string().uuid(),
});

const publicDevice = (device: {
  deviceId: string;
  ownerScope: string;
  name: string;
  platform: string;
  status: string;
  capabilities: unknown;
  createdAt: Date;
  lastSeenAt: Date | null;
}) => ({
  deviceId: device.deviceId,
  ownerScope: device.ownerScope,
  name: device.name,
  platform: device.platform,
  status: device.status,
  capabilities: device.capabilities,
  createdAt: device.createdAt,
  lastSeenAt: device.lastSeenAt,
});

router.post("/agent/devices/register", async (req, res): Promise<void> => {
  const parsed = RegisterLocalDeviceBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Dane rejestracji urządzenia mają nieprawidłowy format." });
    return;
  }
  try {
    const registered = await registerLocalDevice(parsed.data);
    res.status(201).json({
      device: publicDevice(registered.device),
      token: registered.token,
      tokenWarning: "Token jest zwracany tylko podczas rejestracji.",
    });
  } catch (error) {
    req.log.error({ err: error }, "Local device registration failed");
    res.status(502).json({ error: "Nie udało się zarejestrować urządzenia." });
  }
});

router.post("/agent/devices/:deviceId/heartbeat", async (req, res): Promise<void> => {
  const params = deviceParams.safeParse(req.params);
  const body = LocalHeartbeatBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Heartbeat urządzenia ma nieprawidłowy format." });
    return;
  }
  try {
    const device = await heartbeatLocalDevice(
      params.data.deviceId,
      bearerTokenFromHeader(req.headers.authorization),
      body.data,
    );
    res.json(publicDevice(device));
  } catch (error) {
    if (error instanceof LocalDeviceAuthError) {
      res.status(401).json({ error: "Nieprawidłowe uwierzytelnienie urządzenia." });
      return;
    }
    req.log.error({ err: error }, "Local device heartbeat failed");
    res.status(502).json({ error: "Nie udało się zapisać heartbeat urządzenia." });
  }
});

router.get("/agent/devices/:deviceId/actions/next", async (req, res): Promise<void> => {
  const params = deviceParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Nieprawidłowy identyfikator urządzenia." });
    return;
  }
  try {
    const action = await claimNextLocalAction(
      params.data.deviceId,
      bearerTokenFromHeader(req.headers.authorization),
    );
    res.json({ action });
  } catch (error) {
    if (error instanceof LocalDeviceAuthError) {
      res.status(401).json({ error: "Nieprawidłowe uwierzytelnienie urządzenia." });
      return;
    }
    req.log.error({ err: error }, "Local action claim failed");
    res.status(502).json({ error: "Nie udało się pobrać zadania lokalnego." });
  }
});

router.post(
  "/agent/devices/:deviceId/actions/:actionId/result",
  async (req, res): Promise<void> => {
    const params = actionParams.safeParse(req.params);
    const body = LocalActionResultBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Wynik lokalnej czynności ma nieprawidłowy format." });
      return;
    }
    try {
      const completed = await completeLocalAction({
        deviceId: params.data.deviceId,
        token: bearerTokenFromHeader(req.headers.authorization),
        actionId: params.data.actionId,
        result: body.data,
      });
      const task = await runTaskPlan(completed.action.planId);
      res.json({
        actionId: completed.action.actionId,
        status: completed.action.status,
        planId: completed.action.planId,
        task,
      });
    } catch (error) {
      if (error instanceof LocalDeviceAuthError) {
        res.status(401).json({ error: "Nieprawidłowe uwierzytelnienie urządzenia." });
        return;
      }
      if (error instanceof LocalActionConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      req.log.error({ err: error }, "Local action result failed");
      res.status(502).json({ error: "Nie udało się zapisać wyniku lokalnej czynności." });
    }
  },
);

export default router;