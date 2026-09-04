import {
  executeLocalCapability,
  getSupportedLocalCapabilities,
} from "./capability-handlers";

const baseUrl = (process.env.LOCAL_AGENT_BASE_URL ?? "http://127.0.0.1:8080/api").replace(/\/$/, "");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof body.error === "string" ? body.error : `HTTP ${response.status}`);
  }
  return body;
}

async function main() {
  const capabilities = await getSupportedLocalCapabilities();
  let deviceId = process.env.LOCAL_AGENT_DEVICE_ID;
  let token = process.env.LOCAL_AGENT_TOKEN;
  if (!deviceId || !token) {
    const registered = await request("/agent/devices/register", {
      method: "POST",
      body: JSON.stringify({
        name: process.env.LOCAL_AGENT_NAME ?? "Mój Agent — klient referencyjny",
        platform: `${process.platform}/${process.arch}`,
        capabilities,
      }),
    });
    const device = registered.device as { deviceId: string };
    deviceId = device.deviceId;
    token = registered.token as string;
    console.log(`registered device ${deviceId}`);
  }
  const authorization = { Authorization: `Bearer ${token}` };
  await request(`/agent/devices/${deviceId}/heartbeat`, {
    method: "POST",
    headers: authorization,
    body: JSON.stringify({
      platform: `${process.platform}/${process.arch}`,
      capabilities,
    }),
  });

  let completedActions = 0;
  let idlePolls = 0;
  const maxIdlePolls = Number(process.env.LOCAL_AGENT_IDLE_POLLS ?? 24);
  while (idlePolls < maxIdlePolls) {
    const next = await request(`/agent/devices/${deviceId}/actions/next`, {
      headers: authorization,
    });
    const action = next.action as
      | {
          actionId: string;
          capability: string;
          input: Record<string, unknown>;
          claimToken: string;
        }
      | null;
    if (!action) {
      idlePolls += 1;
      await sleep(250);
      continue;
    }
    idlePolls = 0;

    let result: unknown;
    let status: "COMPLETED" | "FAILED" = "COMPLETED";
    let error: string | undefined;
    try {
      result = await executeLocalCapability(action.capability, action.input);
    } catch (capabilityError) {
      status = "FAILED";
      error =
        capabilityError instanceof Error
          ? capabilityError.message
          : `Capability failed: ${action.capability}`;
    }

    await request(`/agent/devices/${deviceId}/actions/${action.actionId}/result`, {
      method: "POST",
      headers: authorization,
      body: JSON.stringify({
        claimToken: action.claimToken,
        status,
        ...(result === undefined ? {} : { result }),
        ...(error ? { error } : {}),
      }),
    });
    console.log(`completed action ${action.actionId} (${action.capability})`);
    completedActions += 1;
  }
  if (completedActions === 0) {
    throw new Error("No local action arrived before polling timeout");
  }
  console.log(`completed ${completedActions} local action(s)`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Reference client failed");
  process.exitCode = 1;
});