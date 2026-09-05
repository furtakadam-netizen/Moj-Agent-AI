import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExternalModelProvider,
  ModelConsultRequest,
} from "../capabilities/execution-contracts";
import {
  ModelProviderRegistry,
  MultiModelGateway,
} from "./multi-model-gateway";

const registration = (
  providerId: string,
  provider: ExternalModelProvider,
  isUsable = true,
) => ({
  providerId,
  provider,
  isUsable: () => isUsable,
});

const successfulProvider = (
  output: unknown,
  onRequest?: (request: ModelConsultRequest) => void,
): ExternalModelProvider => ({
  async consult(request) {
    onRequest?.(request);
    return { status: "completed", output };
  },
});

test("MultiModelGateway returns two independent successful results", async () => {
  const providers = new ModelProviderRegistry();
  providers.register(registration("first", successfulProvider({ from: "first" })));
  providers.register(registration("second", successfulProvider({ from: "second" })));

  const result = await new MultiModelGateway(providers).consult({
    task: "Compare the evidence",
    providers: ["first", "second"],
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(
    result.results.map((providerResult) => providerResult.output),
    [{ from: "first" }, { from: "second" }],
  );
});

test("MultiModelGateway returns partial when one provider is unavailable", async () => {
  const providers = new ModelProviderRegistry();
  providers.register(registration("available", successfulProvider("ok")));
  providers.register(registration("offline", successfulProvider("never"), false));

  const result = await new MultiModelGateway(providers).consult({
    task: "Consult independently",
    providers: ["available", "offline"],
  });

  assert.equal(result.status, "partial");
  assert.deepEqual(
    result.results.map((providerResult) => providerResult.status),
    ["completed", "unavailable"],
  );
});

test("MultiModelGateway returns partial when one provider times out", async () => {
  const providers = new ModelProviderRegistry();
  providers.register(registration("available", successfulProvider("ok")));
  providers.register(registration("slow", {
    async consult() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: "completed", output: "late" };
    },
  }));

  const result = await new MultiModelGateway(providers).consult({
    task: "Consult with a short budget",
    providers: ["available", "slow"],
    budget: { timeoutMs: 1 },
  });

  assert.equal(result.status, "partial");
  assert.equal(result.results[1]?.status, "failed");
});

test("MultiModelGateway returns failed when every provider is unavailable", async () => {
  const providers = new ModelProviderRegistry();
  providers.register(registration("first", successfulProvider("never"), false));
  providers.register(registration("second", successfulProvider("never"), false));

  const result = await new MultiModelGateway(providers).consult({
    task: "No provider can answer",
    providers: ["first", "second"],
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(
    result.results.map((providerResult) => providerResult.status),
    ["unavailable", "unavailable"],
  );
});

test("MultiModelGateway sends the same request to every provider", async () => {
  const received: ModelConsultRequest[] = [];
  const providers = new ModelProviderRegistry();
  providers.register(registration(
    "first",
    successfulProvider("first", (request) => received.push(request)),
  ));
  providers.register(registration(
    "second",
    successfulProvider("second", (request) => received.push(request)),
  ));

  await new MultiModelGateway(providers).consult({
    task: "Same task",
    context: { candidate: "A" },
    constraints: ["Do not use peer responses"],
    responseContract: "Return one answer",
    evidence: { source: "bound-evidence" },
    providers: ["first", "second"],
  });

  assert.equal(received.length, 2);
  assert.deepEqual(received[0], received[1]);
});

test("MultiModelGateway does not pass one provider response to another", async () => {
  let secondRequest: ModelConsultRequest | undefined;
  const providers = new ModelProviderRegistry();
  providers.register(registration("first", successfulProvider("private-first-output")));
  providers.register(registration(
    "second",
    successfulProvider("second", (request) => {
      secondRequest = request;
    }),
  ));

  await new MultiModelGateway(providers).consult({
    task: "Independent consultation",
    context: { original: true },
    providers: ["first", "second"],
  });

  assert.deepEqual(secondRequest?.context, { original: true });
  assert.equal(
    JSON.stringify(secondRequest).includes("private-first-output"),
    false,
  );
});

test("MultiModelGateway validates the request before starting fan-out", async () => {
  let calls = 0;
  const providers = new ModelProviderRegistry();
  providers.register(
    registration("first", {
      async consult() {
        calls += 1;
        return { status: "completed", output: "must not run" };
      },
    }),
  );

  await assert.rejects(
    new MultiModelGateway(providers).consult({
      task: "   ",
      providers: ["first", "first"],
    }),
    /Invalid multi-model consultation request/,
  );
  assert.equal(calls, 0);
});