import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compileDiGraph, writeDiGraph } from "@croco/esbuild-plugin";
import type { CloudflareCronManifest } from "@croco/preset-cloudflare/scheduled";
import { parse } from "smol-toml";
import { ProblemFactory } from "@croco/problems-core";
import { unstable_dev, unstable_readConfig } from "wrangler";
import { workerDiOptions } from "../worker.di.config";
import { generatedSaasProviderProfileManifest } from "../src/generatedSaasProviderProfile";

/** Keep the owned-config diagnostic at one canonical factory. */
function invalidConfig(detail: string): never {
  throw ProblemFactory.badRequest("CLOUDFLARE_CRON_CONFIG_INVALID", detail);
}

/** Keep all generated-output drift failures at one canonical diagnostic factory. */
function outputDrift(detail = "Run pnpm worker:crons:write and review the output."): never {
  throw ProblemFactory.badRequest("CLOUDFLARE_CRON_OUTPUT_DRIFT", detail);
}

/** Read decorators in workerd without initializing the application or invoking its providers. */
async function collectManifest(config: ReturnType<typeof parse>): Promise<CloudflareCronManifest> {
  const entry = ".croco/worker-crons.inspect.ts";
  const toolingConfig = ".croco/worker-crons.inspect.toml";
  writeFileSync(
    entry,
    `
    import { generatedDiGraph } from './worker-di.generated';
    import { compileCloudflareCrons } from '@croco/preset-cloudflare/scheduled';
    import { Problem } from '@croco/problems-core';
    import { createWorkerQueueRegistry } from '../src/workerTasks';
    export default {
      fetch() {
        try {
          const manifest = compileCloudflareCrons(generatedDiGraph);
          createWorkerQueueRegistry();
          return Response.json({ manifest });
        } catch (error) {
          if (error instanceof Problem) return Response.json({ problem: error.toJSON() }, { status: 400 });
          throw error;
        }
      }
    };
  `,
  );
  writeFileSync(
    toolingConfig,
    [
      'name = "croco-cron-metadata"',
      `compatibility_date = ${JSON.stringify(config.compatibility_date)}`,
      `compatibility_flags = ${JSON.stringify(config.compatibility_flags ?? [])}`,
    ].join("\n"),
  );
  // A separate local configuration never attaches application resources, secrets or remote bindings.
  const worker = await unstable_dev(entry, {
    config: toolingConfig,
    local: true,
    persist: false,
    logLevel: "error",
    experimental: {
      forceLocal: true,
      disableExperimentalWarning: true,
      disableDevRegistry: true,
      watch: false,
    },
  });
  try {
    const response = await worker.fetch("http://metadata.local");
    const result = (await response.json()) as {
      manifest?: CloudflareCronManifest;
      problem?: { code: string; detail?: string };
    };
    if (!response.ok || !result.manifest) {
      if (result.problem) {
        throw ProblemFactory.badRequest(
          result.problem.code,
          result.problem.detail ?? result.problem.code,
        );
      }
      invalidConfig("Unable to collect Worker Cron metadata.");
    }
    return result.manifest;
  } finally {
    await worker.stop();
  }
}

/** Refuse named-environment overrides that would deploy schedules absent from this graph. */
function validateEnvironments(config: ReturnType<typeof parse>, manifest: CloudflareCronManifest) {
  const environments = config.env as Record<string, { triggers?: { crons?: unknown } }> | undefined;
  for (const [name, environment] of Object.entries(environments ?? {})) {
    if (
      environment.triggers !== undefined &&
      JSON.stringify(environment.triggers?.crons) !== JSON.stringify(manifest.crons)
    ) {
      outputDrift(`Wrangler environment '${name}' overrides the compiled Cron schedules.`);
    }
  }
}

function validCloudflareResourceName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

function invalidQueueConfig(detail: string): never {
  throw ProblemFactory.badRequest("CLOUDFLARE_TASK_QUEUE_CONFIG_INVALID", detail);
}

function validateTaskQueue(configPath: string, config: ReturnType<typeof parse>): void {
  const profile = generatedSaasProviderProfileManifest.cloudflareTaskQueue;
  const environments = config.env as
    | Record<
        string,
        {
          name?: unknown;
          vars?: Record<string, unknown>;
          queues?: {
            producers?: { binding?: unknown; queue?: unknown }[];
            consumers?: {
              type?: unknown;
              queue?: unknown;
              dead_letter_queue?: unknown;
              max_retries?: unknown;
            }[];
          };
        }
      >
    | undefined;
  const environment = environments?.[profile.environment];
  const vars = environment?.vars;
  const queues = environment?.queues;
  const name = vars?.[profile.queueNameVariable];
  const producer = queues?.producers?.[0];
  const consumer = queues?.consumers?.[0];
  if (
    !validCloudflareResourceName(environment?.name) ||
    environment.name !== config.name ||
    !validCloudflareResourceName(name) ||
    typeof vars?.[profile.tenantVariable] !== "string" ||
    queues?.producers?.length !== 1 ||
    producer?.binding !== profile.binding ||
    producer.queue !== name ||
    queues.consumers?.length !== 1 ||
    consumer?.queue !== name ||
    (consumer.type !== undefined && consumer.type !== "worker") ||
    !validCloudflareResourceName(consumer.dead_letter_queue) ||
    consumer.dead_letter_queue === name ||
    typeof consumer.max_retries !== "number" ||
    !Number.isInteger(consumer.max_retries) ||
    consumer.max_retries < 0 ||
    consumer.max_retries > 100
  ) {
    invalidQueueConfig(
      "Keep the task_queue environment on the same Worker and configure the profile's Queue binding, consumer, dead-letter queue and bounded retries.",
    );
  }
  // An explicit empty environment keeps CLOUDFLARE_ENV from redirecting this read.
  const defaults = unstable_readConfig({ config: configPath, env: "" }, { hideWarnings: true });
  const selected = unstable_readConfig(
    { config: configPath, env: profile.environment },
    { hideWarnings: true },
  );
  const configDirectory = dirname(configPath);
  const workerEntry = resolve(configDirectory, "src/worker.ts");
  if (
    !defaults.main ||
    !selected.main ||
    resolve(configDirectory, defaults.main) !== workerEntry ||
    resolve(configDirectory, selected.main) !== workerEntry ||
    defaults.account_id !== selected.account_id ||
    !defaults.compatibility_flags.includes("nodejs_compat") ||
    !selected.compatibility_flags.includes("nodejs_compat")
  ) {
    invalidQueueConfig(
      "Deploy the generated src/worker.ts in the same account for both configurations, with nodejs_compat enabled.",
    );
  }
}

/** Write reviewed declarations or check both their manifest and effective Wrangler schedules. */
async function main() {
  const configFile = "wrangler.toml";
  const config = readFileSync(configFile, "utf8");
  const parsed = parse(config);
  validateTaskQueue(configFile, parsed);
  writeDiGraph(compileDiGraph({ baseDir: process.cwd(), ...workerDiOptions }));
  const manifest = await collectManifest(parsed);
  validateEnvironments(parsed, manifest);
  const manifestFile = "worker-crons.manifest.json";
  const declaration = {
    schemaVersion: manifest.schemaVersion,
    crons: manifest.crons,
    bindings: manifest.bindings,
  };
  const source = `// Generated by worker:crons:write.\nexport const workerCronManifest = ${JSON.stringify(manifest, null, 2)} as const;\n`;
  const triggers = parsed.triggers as { crons?: unknown } | undefined;
  if (process.argv.includes("--write")) {
    const ownedBlock = /# croco-crons:start(\r?\n)[\s\S]*?# croco-crons:end/.exec(config);
    if (!ownedBlock) {
      invalidConfig("Missing Croco Cron ownership markers in wrangler.toml.");
    }
    writeFileSync(manifestFile, `${JSON.stringify(declaration, null, 2)}\n`);
    writeFileSync(
      configFile,
      config.replace(
        ownedBlock[0],
        [
          "# croco-crons:start",
          "[triggers]",
          `crons = ${JSON.stringify(manifest.crons)}`,
          "# croco-crons:end",
        ].join(ownedBlock[1]),
      ),
    );
  } else if (
    JSON.stringify(JSON.parse(readFileSync(manifestFile, "utf8"))) !==
      JSON.stringify(declaration) ||
    JSON.stringify(triggers?.crons) !== JSON.stringify(manifest.crons)
  ) {
    outputDrift();
  }
  writeFileSync(".croco/worker-crons.generated.ts", source);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
