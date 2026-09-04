import os from "node:os";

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
  let deviceId = process.env.LOCAL_AGENT_DEVICE_ID;
  let token = process.env.LOCAL_AGENT_TOKEN;
  if (!deviceId || !token) {
    const registered = await request("/agent/devices/register", {
      method: "POST",
      body: JSON.stringify({
        name: process.env.LOCAL_AGENT_NAME ?? "Mój Agent — klient referencyjny",
        platform: `${process.platform}/${process.arch}`,
        capabilities: ["local.echo", "local.system_info"],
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
      capabilities: ["local.echo", "local.system_info"],
    }),
  });

  for (let attempt = 0; attempt < 24; attempt += 1) {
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
      await sleep(250);
      continue;
    }

    let result: unknown;
    let status: "COMPLETED" | "FAILED" = "COMPLETED";
    let error: string | undefined;
    if (action.capability === "local.echo") {
      result = { value: action.input.value };
    } else if (action.capability === "local.system_info") {
      result = {
        platform: process.platform,
        architecture: process.arch,
        hostname: os.hostname(),
      };
    } else {
      status = "FAILED";
      error = `Unsupported capability: ${action.capability}`;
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
    return;
  }
  throw new Error("No local action arrived before polling timeout");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Reference client failed");
  process.exitCode = 1;
});