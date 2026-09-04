import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const dbEntry = fileURLToPath(new URL("../../lib/db/src/index.ts", import.meta.url));
const cacheDirectory = fileURLToPath(new URL("./node_modules/.cache", import.meta.url));
const output = `${cacheDirectory}/moj-agent-ai-runner.test.cjs`;
const orchestratorOutput = `${cacheDirectory}/moj-agent-ai-orchestrator.test.cjs`;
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
  entryPoints: ["test-support/restart-helper.ts"],
  outfile: restartHelperOutput,
  bundle: true,
  platform: "node",
  format: "cjs",
  alias: { "@workspace/db": dbEntry },
});

const test = spawnSync(process.execPath, ["--test", output, orchestratorOutput], {
  stdio: "inherit",
  env: process.env,
});

process.exit(test.status ?? 1);