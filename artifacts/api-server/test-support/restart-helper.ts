import {
  runPersistentAction,
  type EvidenceVerifier,
} from "../src/modules/runner/persistent-runner";

const [key, mode] = process.argv.slice(2);
if (!key || !mode) throw new Error("Expected idempotency key and mode");

const verifier: EvidenceVerifier<{ value: string }, { digest: string }> = {
  capture: (result) => ({ digest: result.value }),
  verify: (result, evidence) => ({ valid: evidence.digest === result.value }),
};

async function main() {
  const multiFieldResult =
    mode === "multi"
      ? {
          value: "before-restart",
          nested: { z: 3, a: 1 },
          items: ["one", "two"],
          occurredAt: new Date("2026-09-04T00:00:00.000Z"),
        }
      : undefined;
  const run = await runPersistentAction(
    key!,
    "test.restart",
    async () => {
      if (mode === "replay" || mode === "multi-replay") {
        throw new Error("execution bypassed persisted replay");
      }
      return multiFieldResult ?? { value: "before-restart" };
    },
    verifier,
  );

  process.stdout.write(JSON.stringify({ replayed: run.replayed, result: run.result }));
  process.exit(0);
}

void main().catch((error) => {
  process.stderr.write(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});