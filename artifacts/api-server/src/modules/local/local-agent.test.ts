import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { after, test as nodeTest, type TestContext } from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { agentPlans, db, localActions, localDevices } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  setModelDecisionProviderForTests,
  withModelDecisionProviderForTests,
} from "../ai/provider";
import { createTaskPlan, decideTask, getTaskSnapshot } from "../orchestrator/orchestrator";
import { registerLocalDevice } from "./local-gateway";
import localRouter from "../../routes/local";

let testQueue = Promise.resolve();
const test = (
  name: string,
  callback: (context: TestContext) => void | Promise<void>,
) =>
  nodeTest(name, async (context) => {
    const previous = testQueue;
    let release!: () => void;
    testQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await withModelDecisionProviderForTests(() => callback(context));
    } finally {
      release();
    }
  });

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

test("real local client lists, reads, and writes bounded-root files with approval", async () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
  assert.ok(clientPath, "REFERENCE_CLIENT_PATH must be provided by the test runner");
  const root = await mkdtemp(path.join(tmpdir(), "moj-agent-local-"));
  const sourcePath = path.join(root, "source.txt");
  const writtenPath = path.join(root, "approved.txt");
  await writeFile(sourcePath, "read from the controlled root\n", "utf8");

  const registered = await registerLocalDevice({
    name: "File capability test client",
    platform: "test",
    capabilities: [
      "local.files.list",
      "local.files.read",
      "local.files.write",
    ],
    ownerScope: "anonymous",
  });
  cleanupDeviceIds.push(registered.device.deviceId);

  setModelDecisionProviderForTests((context) => {
    const hasList = context.stepResults.some((step) => step.toolName === "local.files.list");
    const hasSourceRead = context.stepResults.some(
      (step) =>
        step.toolName === "local.files.read" &&
        JSON.stringify(step.result).includes("source.txt"),
    );
    const hasWrite = context.stepResults.some((step) => step.toolName === "local.files.write");
    const hasApprovedRead = context.stepResults.some(
      (step) =>
        step.toolName === "local.files.read" &&
        JSON.stringify(step.result).includes("written by local agent"),
    );
    if (!hasList) {
      return {
        decision: "tool_call",
        tool: "local.files.list",
        input: { deviceId: registered.device.deviceId, path: "." },
        reason: "Najpierw sprawdzę kontrolowany katalog roboczy.",
        next: "continue",
      };
    }
    if (!hasSourceRead) {
      return {
        decision: "tool_call",
        tool: "local.files.read",
        input: { deviceId: registered.device.deviceId, path: "source.txt" },
        reason: "Odczytam plik testowy z katalogu roboczego.",
        next: "continue",
      };
    }
    if (!hasWrite) {
      return {
        decision: "tool_call",
        tool: "local.files.write",
        input: {
          deviceId: registered.device.deviceId,
          path: "approved.txt",
          content: "written by local agent",
          mode: "create",
        },
        reason: "Zapis wymaga jawnej zgody człowieka.",
        next: "continue",
      };
    }
    if (!hasApprovedRead) {
      return {
        decision: "tool_call",
        tool: "local.files.read",
        input: { deviceId: registered.device.deviceId, path: "approved.txt" },
        reason: "Potwierdzę zawartość zapisanego pliku.",
        next: "continue",
      };
    }
    return {
      decision: "final",
      response: "Plik został bezpiecznie odczytany i zapisany po zgodzie.",
      reason: "Praktyczny przepływ plikowy zakończony.",
      next: "stop",
    };
  });

  const task = await createTaskPlan({
    message: "Wylistuj, odczytaj i zapisz plik w katalogu agenta.",
    memory: { recentMessages: [], relevantNotes: [], preferences: [], projects: [] },
    idempotencyKey: `local-files-${randomUUID()}`,
  });
  cleanupPlanIds.push(task.planId);
  assert.equal(task.status, "WAITING_LOCAL", JSON.stringify(task));

  const server = testApp.listen(0);
  const port = await listen(server);
  const child = spawn(process.execPath, [clientPath], {
    env: {
      ...process.env,
      AGENT_LOCAL_ROOT: root,
      LOCAL_AGENT_BASE_URL: `http://127.0.0.1:${port}/api`,
      LOCAL_AGENT_DEVICE_ID: registered.device.deviceId,
      LOCAL_AGENT_TOKEN: registered.token,
      LOCAL_AGENT_IDLE_POLLS: "80",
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

  const waitForStatus = async (status: string) => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const snapshot = await getTaskSnapshot(task.planId);
      if (snapshot.status === status) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Task did not reach ${status}`);
  };

  try {
    const waitingApproval = await waitForStatus("WAITING_HUMAN");
    assert.equal(
      waitingApproval.failureInfo &&
        (waitingApproval.failureInfo as { kind?: string }).kind,
      "HUMAN_APPROVAL",
      JSON.stringify(waitingApproval),
    );
    const approved = await decideTask({
      planId: task.planId,
      decision: "APPROVE_ONCE",
      idempotencyKey: `local-files-approval-${randomUUID()}`,
      ttlMs: 60_000,
    });
    assert.equal(approved.status, "WAITING_LOCAL", JSON.stringify(approved));

    const exitCode = await new Promise<number>((resolve) =>
      child.once("exit", (code) => resolve(code ?? 1)),
    );
    assert.equal(exitCode, 0, `${stdout}\n${stderr}`);
    assert.match(stdout, /local\.files\.list/);
    assert.match(stdout, /local\.files\.read/);
    assert.match(stdout, /local\.files\.write/);
    assert.equal(await readFile(writtenPath, "utf8"), "written by local agent");
    const completed = await getTaskSnapshot(task.planId);
    assert.equal(completed.status, "COMPLETED", JSON.stringify(completed));
  } finally {
    if (!child.killed && child.exitCode === null) child.kill();
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});