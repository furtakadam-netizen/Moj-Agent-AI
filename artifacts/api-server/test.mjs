import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const dbEntry = fileURLToPath(new URL("../../lib/db/src/index.ts", import.meta.url));
const cacheDirectory = fileURLToPath(new URL("./node_modules/.cache", import.meta.url));
const output = `${cacheDirectory}/moj-agent-ai-runner.test.cjs`;
const orchestratorOutput = `${cacheDirectory}/moj-agent-ai-orchestrator.test.cjs`;
const webAccessOutput = `${cacheDirectory}/moj-agent-ai-web-access.test.cjs`;
const localAgentOutput = `${cacheDirectory}/moj-agent-ai-reference-client.mjs`;
const localAgentTestOutput = `${cacheDirectory}/moj-agent-ai-local-agent.test.cjs`;
const capabilityTestOutput = `${cacheDirectory}/moj-agent-ai-capability.test.cjs`;
const multiModelTestOutput = `${cacheDirectory}/moj-agent-ai-multi-model.test.cjs`;
const claudeProviderTestOutput = `${cacheDirectory}/moj-agent-ai-claude-provider.test.cjs`;
const modelConsultIntegrationTestOutput = `${cacheDirectory}/moj-agent-ai-model-consult-integration.test.cjs`;
const restartHelperOutput = `${cacheDirectory}/restart-helper.cjs`;
mkdirSync(cacheDirectory, { recursive: true });

await build({
  entryPoints: ["src/modules/runner/persistent-runner.test.ts"],
  outfile: output,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/modules/orchestrator/orchestrator.test.ts"],
  outfile: orchestratorOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/modules/web/web-access.test.ts"],
  outfile: webAccessOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/local-agent/reference-client.ts"],
  outfile: localAgentOutput,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  sourcemap: "inline",
});

await build({
  entryPoints: ["src/modules/local/local-agent.test.ts"],
  outfile: localAgentTestOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/modules/capabilities/capability-registry.test.ts"],
  outfile: capabilityTestOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/modules/ai/multi-model-gateway.test.ts"],
  outfile: multiModelTestOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/modules/ai/claude-provider.test.ts"],
  outfile: claudeProviderTestOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["src/modules/orchestrator/model-consult-integration.test.ts"],
  outfile: modelConsultIntegrationTestOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  sourcemap: "inline",
  alias: { "@workspace/db": dbEntry },
});

await build({
  entryPoints: ["test-support/restart-helper.ts"],
  outfile: restartHelperOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  alias: { "@workspace/db": dbEntry },
});

const testFiles = process.env.LOCAL_ONLY
  ? [localAgentTestOutput]
  : [
      output,
      orchestratorOutput,
      webAccessOutput,
      localAgentTestOutput,
      capabilityTestOutput,
      multiModelTestOutput,
      claudeProviderTestOutput,
      modelConsultIntegrationTestOutput,
    ];
const testEnv = { ...process.env };
delete testEnv.OPENAI_API_KEY;
delete testEnv.AI_INTEGRATIONS_OPENAI_API_KEY;
delete testEnv.ANTHROPIC_API_KEY;
delete testEnv.ANTHROPIC_MODEL;
delete testEnv.ANTHROPIC_BASE_URL;
delete testEnv.AI_INTEGRATIONS_ANTHROPIC_API_KEY;
delete testEnv.AI_INTEGRATIONS_ANTHROPIC_MODEL;
delete testEnv.AI_INTEGRATIONS_ANTHROPIC_BASE_URL;
for (const testFile of testFiles) {
  const test = spawnSync(process.execPath, ["--test", testFile], {
    stdio: "inherit",
    env: { ...testEnv, REFERENCE_CLIENT_PATH: localAgentOutput },
  });
  if ((test.status ?? 1) !== 0) {
    process.exit(test.status ?? 1);
  }
}