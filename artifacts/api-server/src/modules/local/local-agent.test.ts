import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import express from "express";
import { agentPlans, db, localActions, localDevices } from "@workspace/db";
import { eq } from "drizzle-orm";
import { setModelDecisionProviderForTests } from "../ai/provider";
import { createTaskPlan, getTaskSnapshot } from "../orchestrator/orchestrator";
import { registerLocalDevice } from "./local-gateway";
import localRouter from "../../routes/local";

const testApp = express();
testApp.use(express.json());
testApp.use("/api", localRouter);

const clientPath = process.env.REFERENCE_CLIENT_PATH;
const cleanupPlanIds: string[] = [];
const cleanupDeviceIds: string[] = [];
const savedOpenAiKey = process.env.OPENAI_API_KEY;
const savedIntegratedOpenAiKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;

after(async () => {
  setModelDecisionProviderForTests(undefined);
  if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedOpenAiKey;
  if (savedIntegratedOpenAiKey === undefined) delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  else process.env.AI_INTEGRATIONS_OPENAI_API_KEY = savedIntegratedOpenAiKey;
  for (const planId of cleanupPlanIds) {
    await db.delete(agentPlans).where(eq(agentPlans.id, planId));
  }
  for (const deviceId of cleanupDeviceIds) {
    await db.delete(localActions).where(eq(localActions.deviceId, deviceId));
    await db.delete(localDevices).where(eq(localDevices.deviceId, deviceId));
  }
});

const listen = (server: ReturnType<typeof testApp.listen>) =>
  new Promise<number>((resolve) => {
    server.once("listening", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });

const close = (server: ReturnType<typeof testApp.listen>) =>
  new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

test("real local client registers, claims, executes, and resumes the same plan", async () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  assert.ok(clientPath, "REFERENCE_CLIENT_PATH must be provided by the test runner");
  const registered = await registerLocalDevice({
    name: "Test client",
    platform: "test",
    capabilities: ["local.system_info"],
    ownerScope: "anonymous",
  });
  cleanupDeviceIds.push(registered.device.deviceId);

  setModelDecisionProviderForTests((context) => {
    const localResult = context.stepResults.find(
      (step) => step.toolName === "local.system_info",
    );
    if (!localResult) {
      return {
        decision: "tool_call",
        tool: "local.system_info",
        input: { deviceId: registered.device.deviceId },
        reason: "Potrzebuję niesekretnych informacji z urządzenia lokalnego.",
        next: "continue",
      };
    }
    return {
      decision: "final",
      response: "Odczytałem informacje z urządzenia lokalnego.",
      reason: "Wynik lokalnego agenta jest wystarczający.",
      next: "stop",
    };
  });

  const task = await createTaskPlan({
    message: "Pobierz niesekretne informacje z mojego urządzenia.",
    memory: { recentMessages: [], relevantNotes: [], preferences: [], projects: [] },
    idempotencyKey: `local-client-${randomUUID()}`,
  });
  cleanupPlanIds.push(task.planId);
  assert.equal(task.status, "WAITING_LOCAL", JSON.stringify(task));
  assert.equal(task.steps.some((step) => step.status === "WAITING_LOCAL"), true);

  const firstServer = testApp.listen(0);
  const firstPort = await listen(firstServer);
  await close(firstServer);
  const restartedServer = testApp.listen(0);
  const port = await listen(restartedServer);
  const child = spawn(process.execPath, [clientPath], {
    env: {
      ...process.env,
      LOCAL_AGENT_BASE_URL: `http://127.0.0.1:${port}/api`,
      LOCAL_AGENT_DEVICE_ID: registered.device.deviceId,
      LOCAL_AGENT_TOKEN: registered.token,
    },
      stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exitCode = await new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
  });
  await close(restartedServer);
  assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
  assert.match(stdout, /completed action .*local\.system_info/);
  const completed = await getTaskSnapshot(task.planId);
  assert.equal(completed.status, "COMPLETED", JSON.stringify(completed.failureInfo));
  const localStep = completed.steps.find((step) => step.toolName === "local.system_info");
  assert.equal(localStep?.status, "COMPLETED");
  assert.equal(typeof localStep?.result, "object");
  assert.equal((localStep?.result as { result?: { platform?: string } }).result?.platform, process.platform);
  assert.ok(firstPort > 0);
});