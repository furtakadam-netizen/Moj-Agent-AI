import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import type {
  ExternalModelProvider,
  ModelConsultRequest,
} from "../capabilities/execution-contracts";
import {
  ConfiguredClaudeExternalModelProvider,
} from "./provider";
import {
  createDefaultModelProviderRegistry,
  ModelProviderRegistry,
  MultiModelGateway,
} from "./multi-model-gateway";
import {
  effectiveModelConsultTimeoutMs,
  ModelGateway,
} from "./model-gateway";
import { toMultiModelConsultObservation } from "./model-consult-observation";

const claudeEnvKeys = [
  "AI_INTEGRATIONS_ANTHROPIC_API_KEY",
  "AI_INTEGRATIONS_ANTHROPIC_BASE_URL",
  "AI_INTEGRATIONS_ANTHROPIC_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
] as const;

const withClaudeEnv = async (
  values: Partial<Record<(typeof claudeEnvKeys)[number], string | undefined>>,
  callback: () => Promise<void>,
): Promise<void> => {
  const saved = Object.fromEntries(
    claudeEnvKeys.map((key) => [key, process.env[key]]),
  ) as Record<string, string | undefined>;
  for (const key of claudeEnvKeys) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await callback();
  } finally {
    for (const key of claudeEnvKeys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const withFetch = async (
  fetchImplementation: typeof fetch,
  callback: () => Promise<void>,
): Promise<void> => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImplementation;
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
};

const request: ModelConsultRequest = {
  id: "claude-focused-test",
  task: "Compare the evidence",
  goal: "Find a material blind spot",
  context: { candidate: "A" },
  constraints: ["Do not use peer responses"],
  responseContract: "Return JSON with answer",
  evidence: { source: "bound-evidence" },
  budget: { timeoutMs: 250, maxTokens: 1234 },
};

const claudeResponse = (text: string, status = 200): Response =>
  new Response(
    status === 200
      ? JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text }],
        })
      : JSON.stringify({
          type: "error",
          error: {
            type: "authentication_error",
            message: "secret-api-key-must-not-leak",
            config: {
              headers: { Authorization: "Bearer secret-api-key-must-not-leak" },
            },
          },
        }),
    { status, headers: { "Content-Type": "application/json" } },
  );

const successfulProvider = (
  output: unknown,
  onRequest?: (providerRequest: ModelConsultRequest) => void,
): ExternalModelProvider => ({
  async consult(providerRequest) {
    onRequest?.(providerRequest);
    return { status: "completed", output };
  },
});

test("Claude is registered and usable only with credentials and an explicit model", async () => {
  await withClaudeEnv(
    {
      AI_INTEGRATIONS_ANTHROPIC_API_KEY: "test-claude-key",
      AI_INTEGRATIONS_ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      const claude = createDefaultModelProviderRegistry().get("claude");
      assert.ok(claude);
      assert.equal(claude.model, "claude-sonnet-5");
      assert.equal(claude.isUsable?.(), true);
    },
  );

  await withClaudeEnv({}, async () => {
    const registry = createDefaultModelProviderRegistry();
    const claude = registry.get("claude");
    assert.ok(claude);
    assert.equal(claude.isUsable?.(), false);
    const result = await new MultiModelGateway(registry).consult({
      task: "No Claude configuration",
      providers: ["claude"],
    });
    assert.equal(result.status, "failed");
    assert.equal(result.results[0]?.status, "unavailable");
    assert.equal(result.results[0]?.error, "MODEL_UNAVAILABLE");
  });
});

test("Claude maps the shared request, normalizes text JSON, and respects maxTokens", async () => {
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  await withClaudeEnv(
    {
      AI_INTEGRATIONS_ANTHROPIC_API_KEY: "test-claude-key",
      AI_INTEGRATIONS_ANTHROPIC_MODEL: "claude-sonnet-5",
      AI_INTEGRATIONS_ANTHROPIC_BASE_URL: "https://anthropic.integration.test/v1",
    },
    async () => {
      await withFetch(
        (async (input, init) => {
          capturedUrl = String(input);
          capturedInit = init;
          return claudeResponse('{"answer":"claude"}');
        }) as typeof fetch,
        async () => {
          const result = await new ConfiguredClaudeExternalModelProvider().consult(
            request,
          );
          assert.deepEqual(result, {
            status: "completed",
            output: { answer: "claude" },
          });
        },
      );
    },
  );

  assert.equal(capturedUrl, "https://anthropic.integration.test/v1/messages");
  const body = JSON.parse(String(capturedInit?.body)) as {
    model: string;
    max_tokens: number;
    messages: Array<{ content: string }>;
  };
  assert.equal(body.model, "claude-sonnet-5");
  assert.equal(body.max_tokens, 1234);
  assert.deepEqual(JSON.parse(body.messages[0]?.content ?? "{}"), {
    task: request.task,
    goal: request.goal,
    context: request.context,
    constraints: request.constraints,
    responseContract: request.responseContract,
    evidence: request.evidence,
  });
  assert.equal(
    (capturedInit?.headers as Record<string, string>)["x-api-key"],
    "test-claude-key",
  );
});

test("OpenAI success plus Claude success is completed and provider inputs stay isolated", async () => {
  const openAiRequests: ModelConsultRequest[] = [];
  await withClaudeEnv(
    {
      AI_INTEGRATIONS_ANTHROPIC_API_KEY: "test-claude-key",
      AI_INTEGRATIONS_ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async () => claudeResponse('{"from":"claude"}')) as typeof fetch,
        async () => {
          const providers = new ModelProviderRegistry();
          providers.register({
            providerId: "openai",
            model: "gpt-test",
            provider: successfulProvider(
              { from: "openai-private-output" },
              (providerRequest) => openAiRequests.push(providerRequest),
            ),
          });
          providers.register({
            providerId: "claude",
            model: "claude-sonnet-5",
            provider: new ConfiguredClaudeExternalModelProvider(),
            isUsable: () => true,
          });

          const result = await new MultiModelGateway(providers).consult({
            ...request,
            providers: ["openai", "claude"],
          });
          assert.equal(result.status, "completed");
          assert.deepEqual(
            result.results.map((providerResult) => providerResult.output),
            [{ from: "openai-private-output" }, { from: "claude" }],
          );
          const claudeBody = JSON.stringify(result.results[1]);
          assert.equal(claudeBody.includes("openai-private-output"), false);
        },
      );
    },
  );
  assert.equal(openAiRequests.length, 1);
});

test("OpenAI success plus Claude failure is partial", async () => {
  await withClaudeEnv(
    {
      ANTHROPIC_API_KEY: "test-claude-key",
      ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async () => claudeResponse("", 500)) as typeof fetch,
        async () => {
          const providers = new ModelProviderRegistry();
          providers.register({
            providerId: "openai",
            provider: successfulProvider("openai"),
          });
          providers.register({
            providerId: "claude",
            provider: new ConfiguredClaudeExternalModelProvider(),
            isUsable: () => true,
          });
          const result = await new MultiModelGateway(providers).consult({
            ...request,
            providers: ["openai", "claude"],
          });
          assert.equal(result.status, "partial");
          assert.equal(result.results[0]?.status, "completed");
          assert.equal(result.results[1]?.status, "failed");
        },
      );
    },
  );
});

test("Claude success plus OpenAI failure is partial", async () => {
  await withClaudeEnv(
    {
      ANTHROPIC_API_KEY: "test-claude-key",
      ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async () => claudeResponse('{"from":"claude"}')) as typeof fetch,
        async () => {
          const providers = new ModelProviderRegistry();
          providers.register({
            providerId: "openai",
            provider: {
              async consult() {
                return {
                  status: "failed",
                  error: "MODEL_UNAVAILABLE",
                  retryable: true,
                };
              },
            },
          });
          providers.register({
            providerId: "claude",
            provider: new ConfiguredClaudeExternalModelProvider(),
            isUsable: () => true,
          });
          const result = await new MultiModelGateway(providers).consult({
            ...request,
            providers: ["openai", "claude"],
          });
          assert.equal(result.status, "partial");
          assert.equal(result.results[0]?.status, "failed");
          assert.equal(result.results[1]?.status, "completed");
        },
      );
    },
  );
});

test("Claude timeout aborts its request and uses the shared effective timeout semantics", async () => {
  let aborted = false;
  await withClaudeEnv(
    {
      ANTHROPIC_API_KEY: "test-claude-key",
      ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async (_input, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          })) as typeof fetch,
        async () => {
          const result = await new ConfiguredClaudeExternalModelProvider().consult({
            ...request,
            budget: { timeoutMs: 10, maxTokens: 1234 },
          });
          assert.equal(result.status, "failed");
          assert.equal(result.error, "MODEL_UNAVAILABLE");
        },
      );
    },
  );
  assert.equal(aborted, true);
  assert.equal(effectiveModelConsultTimeoutMs(10), 10);
  assert.equal(effectiveModelConsultTimeoutMs(100_000), 20_000);
});

test("Claude malformed content and invalid JSON use MODEL_INVALID_OUTPUT, never completed", async () => {
  await withClaudeEnv(
    {
      ANTHROPIC_API_KEY: "test-claude-key",
      ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async () =>
          new Response(
            JSON.stringify({
              content: [{ type: "tool_use", id: "tool_1", input: {} }],
            }),
            { status: 200 },
          )) as typeof fetch,
        async () => {
          const result = await new ModelGateway(
            new ConfiguredClaudeExternalModelProvider(),
          ).consult({
            task: request.task,
            responseSchema: z.object({ answer: z.string() }),
          });
          assert.equal(result.status, "failed");
          assert.equal(result.code, "MODEL_INVALID_OUTPUT");
        },
      );
    },
  );
});

test("Claude failure results are sanitized before they become provider results", async () => {
  await withClaudeEnv(
    {
      ANTHROPIC_API_KEY: "test-claude-key",
      ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async () => claudeResponse("", 401)) as typeof fetch,
        async () => {
          const result = await new ConfiguredClaudeExternalModelProvider().consult(
            request,
          );
          assert.deepEqual(result, {
            status: "failed",
            error: "MODEL_REQUEST_FAILED: 401",
            retryable: false,
          });
          assert.equal(JSON.stringify(result).includes("secret-api-key"), false);
          assert.equal(JSON.stringify(result).includes("Authorization"), false);
        },
      );
    },
  );
});

test("Claude output uses the shared bounded observation without provider-specific truncation", async () => {
  const longAnswer = "c".repeat(500);
  await withClaudeEnv(
    {
      ANTHROPIC_API_KEY: "test-claude-key",
      ANTHROPIC_MODEL: "claude-sonnet-5",
    },
    async () => {
      await withFetch(
        (async () =>
          claudeResponse(JSON.stringify({ answer: longAnswer }))) as typeof fetch,
        async () => {
          const providers = new ModelProviderRegistry();
          providers.register({
            providerId: "claude",
            provider: new ConfiguredClaudeExternalModelProvider(),
            isUsable: () => true,
          });
          const result = await new MultiModelGateway(providers).consult({
            ...request,
            providers: ["claude"],
          });
          assert.equal(result.status, "completed");
          const observation = toMultiModelConsultObservation(result);
          assert.equal(observation.providers[0]?.providerId, "claude");
          assert.equal(observation.providers[0]?.outputPreview?.length, 300);
          assert.equal(observation.providers[0]?.truncated, true);
          assert.equal(
            observation.providers[0]?.outputPreview?.includes(longAnswer),
            false,
          );
        },
      );
    },
  );
});