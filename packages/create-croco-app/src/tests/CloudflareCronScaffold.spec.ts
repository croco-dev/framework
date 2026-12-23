// croco-test-clock: controlled
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import type { MiniflareOptions, Request as MiniflareRequest } from "miniflare";
import { parse } from "smol-toml";
import { expect, it } from "vitest";
import { unstable_readConfig } from "wrangler";
import { generate } from "../generator.js";
import { normalizeNonInteractiveOptions } from "../options.js";

const require = createRequire(import.meta.url);

async function scaffold(root: string, projectName = "app") {
  const target = join(root, "app");
  await generate(
    target,
    normalizeNonInteractiveOptions({
      projectName,
      scope: "@fixture",
      preset: "saas",
      saasProviderProfile: "saas-cloudflare",
      installDeps: false,
      initGit: false,
    }),
  );
  const api = join(target, "apps/api-server");
  const nodeModules = join(api, "node_modules");
  mkdirSync(join(nodeModules, "@croco"), { recursive: true });
  const repositoryPackages = resolve(import.meta.dirname, "../../..");
  const packages = new Set([
    "framework-context",
    "framework-module",
    "preset-cloudflare",
    "triggers-core",
    "tasks-core",
    "execution-core",
    "esbuild-plugin",
    "problems-core",
  ]);
  const pending = [...packages];
  while (pending.length > 0) {
    const name = pending.pop();
    if (!name) continue;
    const source = join(repositoryPackages, name);
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      publishConfig?: Record<string, unknown>;
    };
    const installed = join(nodeModules, "@croco", name);
    mkdirSync(installed);
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ ...manifest, ...manifest.publishConfig }),
    );
    cpSync(join(source, "dist"), join(installed, "dist"), { recursive: true });
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith("@croco/")) {
        const sibling = dependency.slice("@croco/".length);
        if (!packages.has(sibling)) {
          packages.add(sibling);
          pending.push(sibling);
        }
      } else {
        const link = join(nodeModules, dependency);
        if (!existsSync(link)) {
          mkdirSync(resolve(link, ".."), { recursive: true });
          symlinkSync(join(source, "node_modules", dependency), link, "dir");
        }
      }
    }
  }
  // The compiler's peer dependencies belong to the generated toolchain.
  for (const dependency of ["typescript", "esbuild"]) {
    if (!existsSync(join(nodeModules, dependency)))
      symlinkSync(
        join(repositoryPackages, "esbuild-plugin/node_modules", dependency),
        join(nodeModules, dependency),
        "dir",
      );
  }
  const smolToml = resolve(repositoryPackages, "create-croco-app/node_modules/smol-toml");
  // The Cron check below runs against this link, so it must be the exact version the app pins.
  const generatedManifest = JSON.parse(readFileSync(join(api, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const linkedManifest = JSON.parse(readFileSync(join(smolToml, "package.json"), "utf8")) as {
    version: string;
  };
  expect(generatedManifest.devDependencies?.["smol-toml"]).toBe(linkedManifest.version);
  symlinkSync(smolToml, join(nodeModules, "smol-toml"), "dir");
  symlinkSync(
    resolve(require.resolve("wrangler/package.json"), ".."),
    join(nodeModules, "wrangler"),
    "dir",
  );
  return { api, nodeModules, repositoryPackages };
}

it.each(["environment", "crlf", "native-module"] as const)(
  "validates Cron metadata and Wrangler output across the %s boundary",
  async (boundary) => {
    const root = mkdtempSync(join(tmpdir(), "croco-worker-cron-boundary-"));
    try {
      const { api } = await scaffold(root);
      writeFileSync(
        join(api, "src/worker/MetadataOnly.ts"),
        `
        import { Component } from '@croco/framework-context';
        import { Cron } from '@croco/triggers-core';
        ${boundary === "native-module" ? "import { connect } from 'cloudflare:sockets';" : ""}
        @Component()
        export class MetadataOnly {
          constructor() { throw new Error('metadata-constructor-executed'); }
          @Cron('*/5 * * * *', { name: 'metadata-only' })
          run() {
            ${boundary === "native-module" ? "void connect;" : ""}
            throw new Error('metadata-method-executed');
          }
        }
      `,
      );
      const run = (...args: string[]) =>
        spawnSync(
          process.execPath,
          ["--import", require.resolve("tsx"), "scripts/worker-crons.ts", ...args],
          { cwd: api, encoding: "utf8", timeout: 30_000 },
        );
      const written = run("--write");
      expect(written.status, written.stderr).toBe(0);
      const wranglerFile = join(api, "wrangler.toml");
      const config = readFileSync(wranglerFile, "utf8");
      const declarationFile = join(api, "worker-crons.manifest.json");
      const declaration = readFileSync(declarationFile, "utf8");
      if (boundary === "environment") {
        writeFileSync(
          wranglerFile,
          `${config}\n[env.production.triggers]\ncrons = ["0 1 * * *"]\n`,
        );
        const drift = run();
        expect(drift.status, drift.stderr).toBe(1);
        expect(drift.stderr).toContain("CLOUDFLARE_CRON_OUTPUT_DRIFT");
        const refusedWrite = run("--write");
        expect(refusedWrite.status, refusedWrite.stderr).toBe(1);
        expect(readFileSync(declarationFile, "utf8")).toBe(declaration);
        writeFileSync(wranglerFile, `${config}\n[env.production]\nname = "production-worker"\n`);
      } else if (boundary === "crlf") {
        writeFileSync(wranglerFile, config.replace(/\n/g, "\r\n"));
        const rewritten = run("--write");
        expect(rewritten.status, rewritten.stderr).toBe(0);
        expect(readFileSync(wranglerFile, "utf8")).toBe(config.replace(/\n/g, "\r\n"));
      } else {
        const nodeImport = spawnSync(
          process.execPath,
          [
            "--import",
            require.resolve("tsx"),
            "--input-type=module",
            "-e",
            "await import('./.croco/worker-di.generated.ts')",
          ],
          { cwd: api, encoding: "utf8", timeout: 30_000 },
        );
        expect(nodeImport.status).toBe(1);
        expect(nodeImport.stderr).toContain("cloudflare:");
      }
      const checked = run();
      expect(checked.status, checked.stderr).toBe(0);
      expect(readFileSync(declarationFile, "utf8")).toBe(declaration);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);

it("compiles published Cron services into Wrangler and invokes the same DI graph in workerd", async () => {
  const root = mkdtempSync(join(tmpdir(), "croco-worker-crons-"));
  let mf: Miniflare | undefined;
  try {
    const { api, repositoryPackages } = await scaffold(root);
    const serviceFile = join(api, "src/worker/Report.ts");
    const service = `
      import { Component, Inject } from '@croco/framework-context';
      import { CLOUDFLARE_ENV_TOKEN } from '@croco/preset-cloudflare/application';
      import { Cron } from '@croco/triggers-core';
      @Component()
      export class Report {
        constructor(@Inject(CLOUDFLARE_ENV_TOKEN) private readonly env: Record<string, unknown>) {}
        @Cron('*/5 * * * *', { name: 'fixture-report', timezone: 'UTC' })
        async run(input: unknown) {
          await fetch('https://scheduled-observer.test/report', { method:'POST', body: JSON.stringify({ binding:this.env.PRIVATE_SENTINEL,input }) });
        }
      }
    `;
    writeFileSync(serviceFile, service);
    const store = resolve(
      repositoryPackages,
      "preset-cloudflare/src/tests/fixtures/MemoryExecutionStore.ts",
    );
    writeFileSync(
      join(api, "src/workerScheduling.ts"),
      `
      import { ExecutionManagerImpl } from '@croco/execution-core';
      import { MemoryExecutionStore } from ${JSON.stringify(store)};
      export const workerApplicationId = 'fixture-app';
      export const createWorkerExecutionManager = () => new ExecutionManagerImpl(new MemoryExecutionStore());
    `,
    );
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", require.resolve("tsx"), "scripts/worker-crons.ts", ...args],
        { cwd: api, encoding: "utf8", timeout: 30_000 },
      );
    const stale = run();
    expect(stale.status, stale.stderr).toBe(1);
    expect(stale.stderr).toContain("CLOUDFLARE_CRON_OUTPUT_DRIFT");
    const written = run("--write");
    expect(written.status, written.stderr).toBe(0);
    const check = run();
    expect(check.status, check.stderr).toBe(0);
    const declarationFile = join(api, "worker-crons.manifest.json");
    const declaration = readFileSync(declarationFile, "utf8");
    expect(JSON.parse(declaration)).toMatchObject({
      crons: ["*/5 * * * *"],
      bindings: [{ id: "fixture-report", methodName: "run" }],
    });
    const wranglerFile = join(api, "wrangler.toml");
    const config = readFileSync(wranglerFile, "utf8");
    writeFileSync(wranglerFile, config.replace("*/5 * * * *", "*/10 * * * *"));
    const drift = run();
    expect(drift.status, drift.stderr).toBe(1);
    expect(drift.stderr).toContain("CLOUDFLARE_CRON_OUTPUT_DRIFT");
    expect(readFileSync(declarationFile, "utf8")).toBe(declaration);
    writeFileSync(wranglerFile, config);
    writeFileSync(serviceFile, service.replace("timezone: 'UTC'", "timezone: 'Asia/Seoul'"));
    const unsupported = run("--write");
    expect(unsupported.status, unsupported.stderr).toBe(1);
    expect(unsupported.stderr).toContain("CLOUDFLARE_CRON_UNSUPPORTED");
    expect(readFileSync(declarationFile, "utf8")).toBe(declaration);
    writeFileSync(serviceFile, service);
    const restored = run();
    expect(restored.status, restored.stderr).toBe(0);

    const bundle = await build({
      entryPoints: [join(api, "src/worker.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      external: ["node:*"],
      // Match Wrangler's nodejs_compat resolution of Node-built package artifacts.
      alias: { async_hooks: "node:async_hooks", crypto: "node:crypto" },
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire('/');",
      },
      conditions: ["worker", "browser"],
      tsconfig: join(api, "tsconfig.json"),
    });
    const output = bundle.outputFiles.at(0);
    if (!output) throw new Error("Missing generated Worker bundle");
    const observations: unknown[] = [];
    mf = new Miniflare({
      modules: true,
      script: output.text,
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings: { PRIVATE_SENTINEL: "worker-fixture-binding" },
      outboundService: async (request: MiniflareRequest) => {
        observations.push(await request.json());
        return new Response(null, { status: 204 });
      },
    });
    const worker = (await mf.getWorker()) as unknown as {
      scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }>;
    };
    const firing = { cron: "*/5 * * * *", scheduledTime: new Date(1_800_000_000_000) };
    expect(await worker.scheduled(firing)).toMatchObject({ outcome: "ok" });
    expect(await worker.scheduled(firing)).toMatchObject({ outcome: "ok" });
    expect(observations).toEqual([
      {
        binding: "worker-fixture-binding",
        input: { cron: firing.cron, scheduledTime: firing.scheduledTime.getTime() },
      },
    ]);
    const health = await mf.dispatchFetch("https://worker.test/ops/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ scope: "bootstrap-only", fullSaas: false });
  } finally {
    await mf?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

it("keeps Worker-only bindings out of the advertised Node tooling graph", async () => {
  const root = mkdtempSync(join(tmpdir(), "croco-worker-tooling-"));
  try {
    const { api, nodeModules } = await scaffold(root);
    // The advertised tooling command must exclude native services, while the Worker graph includes them.
    const tooling = join(root, "tooling");
    mkdirSync(join(tooling, "src/worker"), { recursive: true });
    mkdirSync(join(tooling, "scripts"));
    symlinkSync(nodeModules, join(tooling, "node_modules"), "dir");
    writeFileSync(join(tooling, "package.json"), '{"type":"commonjs"}');
    writeFileSync(
      join(tooling, "tsconfig.json"),
      '{"compilerOptions":{"experimentalDecorators":true,"moduleResolution":"Bundler","module":"ESNext"},"include":["src/**/*.ts"]}',
    );
    writeFileSync(
      join(tooling, "di.config.ts"),
      "export const diOptions = { modules: [], moduleProviders: [] };",
    );
    writeFileSync(
      join(tooling, "src/worker/Report.ts"),
      `import { Component, Inject } from '@croco/framework-context'; import { CLOUDFLARE_ENV_TOKEN } from '@croco/preset-cloudflare/application'; @Component() export class Report { constructor(@Inject(CLOUDFLARE_ENV_TOKEN) readonly env: unknown) {} }`,
    );
    writeFileSync(
      join(tooling, "src/Service.ts"),
      'import { Component } from "@croco/framework-context"; @Component() export class Service {}',
    );
    copyFileSync(join(api, "scripts/generate-di.ts"), join(tooling, "scripts/generate-di.ts"));
    const unscoped = spawnSync(
      process.execPath,
      ["--import", require.resolve("tsx"), "scripts/generate-di.ts"],
      { cwd: tooling, encoding: "utf8", timeout: 30_000 },
    );
    expect(unscoped.status).not.toBe(0);
    expect(unscoped.stderr).toContain("CLOUDFLARE_ENV_TOKEN");
    const apiPackage = JSON.parse(readFileSync(join(api, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const toolingArguments = apiPackage.scripts["di:generate"].split(" && ")[0].split(" ").slice(1);
    const scoped = spawnSync(
      process.execPath,
      ["--import", require.resolve("tsx"), ...toolingArguments],
      { cwd: tooling, encoding: "utf8", timeout: 30_000 },
    );
    expect(scoped.status, scoped.stderr).toBe(0);
    expect(
      JSON.parse(readFileSync(join(tooling, ".croco/di.manifest.json"), "utf8")).providers.map(
        (provider: { exportName: string }) => provider.exportName,
      ),
    ).toEqual(["Service"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

it("consumes native task deliveries through the generated Worker and Wrangler queue binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "croco-worker-queues-"));
  let mf: Miniflare | undefined;
  try {
    const { api, repositoryPackages } = await scaffold(root, "my_app_" + "x".repeat(56));
    writeFileSync(
      join(api, "src/worker/QueuedReport.ts"),
      `
      import { Component, Context, Inject, InjectOptional } from '@croco/framework-context';
      import { CLOUDFLARE_ENV_TOKEN } from '@croco/preset-cloudflare/application';
      import { Task, TASK_DISPATCHER_TOKEN } from '@croco/tasks-core';
      import type { TaskDispatcher } from '@croco/tasks-core';
      import { Cron } from '@croco/triggers-core';
      @Component({ scope: 'request' })
      export class QueuedReport {
        constructor(
          @Inject(CLOUDFLARE_ENV_TOKEN) private readonly env: Record<string, unknown>,
          @InjectOptional(TASK_DISPATCHER_TOKEN) private readonly dispatcher: TaskDispatcher | undefined,
        ) {}
        @Task({ name: 'forward-report' })
        forward(payload: unknown) {
          if (!this.dispatcher) throw new Error('Generated Queue dispatcher is missing');
          return this.dispatcher.execute('queued-report', payload);
        }
        @Task({ name: 'queued-report' })
        async run(payload: unknown) {
          await fetch('https://queue-observer.test/report', {
            method:'POST', body: JSON.stringify({ payload, binding: this.env.CROCO_TASK_QUEUE_NAME, tenant: Context.getTenantId() }),
          });
        }
        @Cron('*/5 * * * *', { name: 'cron-only', enabled: false })
        @Task({ name: 'cron-only', timeout: 1000 })
        async runScheduled() {
          await fetch('https://queue-observer.test/unexpected-cron', { method: 'POST', body: '{"cronOnly":true}' });
        }
      }
    `,
    );
    const store = resolve(
      repositoryPackages,
      "preset-cloudflare/src/tests/fixtures/MemoryExecutionStore.ts",
    );
    writeFileSync(
      join(api, "src/workerScheduling.ts"),
      `
      import { ExecutionManagerImpl } from '@croco/execution-core';
      import { MemoryExecutionStore } from ${JSON.stringify(store)};
      export const workerApplicationId = 'fixture-app';
      let remainingFailures = 2;
      export const createWorkerExecutionManager = () => {
        if (remainingFailures > 0) {
          remainingFailures--;
          throw new Error('private-store-bootstrap-cause');
        }
        return new ExecutionManagerImpl(new MemoryExecutionStore());
      };
    `,
    );
    const configPath = join(api, "wrangler.toml");
    const initialConfig = readFileSync(configPath, "utf8");
    const defaults = unstable_readConfig({ config: configPath, env: "" });
    const effective = unstable_readConfig(
      { config: configPath, env: "task_queue" },
      { hideWarnings: true },
    );
    const { vars, queues } = effective;
    const [producer] = queues.producers ?? [];
    const [consumer] = queues.consumers ?? [];
    if (!effective.main || !producer || !consumer)
      throw new Error("Missing effective Worker Queue configuration");

    const resourceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    expect(effective.name).toMatch(resourceName);
    expect(effective.name).toBe(defaults.name);
    expect(effective.main).toBe(defaults.main);
    expect(effective.compatibility_flags).toContain("nodejs_compat");
    expect(producer.queue).toMatch(resourceName);
    expect(consumer.dead_letter_queue).toMatch(resourceName);
    expect(defaults.queues.producers ?? []).toEqual([]);
    expect(defaults.queues.consumers ?? []).toEqual([]);
    expect(producer).toMatchObject({
      binding: "CROCO_TASK_QUEUE",
      queue: vars.CROCO_TASK_QUEUE_NAME,
    });
    expect(consumer.queue).toBe(producer.queue);
    expect(consumer.dead_letter_queue).toBe(producer.queue + "-dlq");
    expect(vars.CROCO_TASK_QUEUE_TENANT).toBe("");

    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", require.resolve("tsx"), "scripts/worker-crons.ts", ...args],
        {
          cwd: api,
          env: { ...process.env, CLOUDFLARE_ENV: "task_queue" },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
    const expectConfigRejected = (substitute: string) => {
      expect(substitute).not.toBe(initialConfig);
      writeFileSync(configPath, substitute);
      const result = run("--write");
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("CLOUDFLARE_TASK_QUEUE_CONFIG_INVALID");
    };
    expectConfigRejected(
      initialConfig.replace(
        'dead_letter_queue = "' + consumer.dead_letter_queue + '"',
        'dead_letter_queue = "' + producer.queue + '"',
      ),
    );
    expectConfigRejected(
      initialConfig.replace(
        "[[env.task_queue.queues.consumers]]",
        '[[env.task_queue.queues.consumers]]\ntype = "http_pull"',
      ),
    );
    expectConfigRejected(
      initialConfig.replace('main = "src/worker.ts"', 'main = "src/workerTasks.ts"'),
    );
    const environment = "[env.task_queue]";
    expectConfigRejected(initialConfig.slice(0, initialConfig.indexOf(environment)));
    for (const override of [
      'main = "src/workerTasks.ts"',
      "compatibility_flags = []",
      'account_id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"',
    ]) {
      expectConfigRejected(initialConfig.replace(environment, environment + "\n" + override));
    }
    writeFileSync(configPath, initialConfig);

    const duplicate = join(api, "src/worker/DuplicateReport.ts");
    writeFileSync(
      duplicate,
      `
      import { Component } from '@croco/framework-context';
      import { Task } from '@croco/tasks-core';
      @Component()
      export class DuplicateReport {
        @Task({ name: 'queued-report' })
        run() {}
      }
    `,
    );
    const duplicateRegistration = run("--write");
    expect(duplicateRegistration.status, duplicateRegistration.stderr).toBe(1);
    expect(duplicateRegistration.stderr).toContain("tasks-core/duplicate-task-registration");
    rmSync(duplicate);
    const generated = run();
    expect(generated.status, generated.stderr).toBe(0);

    const bundle = await build({
      entryPoints: [resolve(api, effective.main)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      external: ["node:*"],
      alias: { async_hooks: "node:async_hooks", crypto: "node:crypto" },
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire('/');",
      },
      conditions: ["worker", "browser"],
      tsconfig: join(api, "tsconfig.json"),
    });
    const output = bundle.outputFiles.at(0);
    if (!output) throw new Error("Missing generated Worker bundle");
    const observations: unknown[] = [];
    let runtimeLogs = "";
    const workerOptions = {
      handleRuntimeStdio(stdout: Readable, stderr: Readable) {
        stdout.on("data", (data: Buffer) => {
          runtimeLogs += data.toString();
        });
        stderr.on("data", (data: Buffer) => {
          runtimeLogs += data.toString();
        });
      },
      modules: true,
      script: output.text,
      compatibilityDate: effective.compatibility_date,
      compatibilityFlags: effective.compatibility_flags,
      bindings: { ...vars, CROCO_TASK_QUEUE_TENANT: "tenant-a" },
    } satisfies MiniflareOptions;
    const missingBinding = new Miniflare({
      ...workerOptions,
      queueProducers: { OTHER_QUEUE: producer.queue },
    });
    try {
      const unavailable = await missingBinding.dispatchFetch("https://fixture.test/ops/health");
      expect(unavailable.status).toBe(500);
      expect(await unavailable.json()).toMatchObject({
        code: "CROCO_SAAS_PROFILE_BOOTSTRAP_FAILED",
      });
      await expect.poll(() => runtimeLogs).toContain("CLOUDFLARE_TASK_QUEUE_BINDING_INVALID");
    } finally {
      await missingBinding.dispose();
    }

    mf = new Miniflare({
      ...workerOptions,
      queueProducers: { [producer.binding]: producer.queue },
      queueConsumers: {
        [consumer.queue]: {
          maxBatchSize: consumer.max_batch_size,
          maxBatchTimeout: consumer.max_batch_timeout,
          maxRetries: consumer.max_retries,
          deadLetterQueue: consumer.dead_letter_queue,
        },
      },
      outboundService: async (request: MiniflareRequest) => {
        observations.push(await request.json());
        return new Response(null, { status: 204 });
      },
    });
    const worker = (await mf.getWorker()) as unknown as {
      scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }>;
    };
    await expect(
      worker.scheduled({ cron: "*/5 * * * *", scheduledTime: new Date(1_800_000_000_000) }),
    ).resolves.toMatchObject({ outcome: "exception", noRetry: false });
    const transport = await mf.getQueueProducer<string>(producer.binding);
    const packet = (taskId: string, payload: unknown) => ({
      body: JSON.stringify({
        version: 1,
        tenantId: "tenant-a",
        taskId,
        dispatchId: crypto.randomUUID(),
        payload,
      }),
      contentType: "text" as const,
    });
    await transport.sendBatch([
      packet("forward-report", { day: "2030-01-01" }),
      packet("cron-only", { day: "should-never-execute" }),
    ]);
    await expect
      .poll(() => observations, { timeout: 20_000 })
      .toEqual([{ payload: { day: "2030-01-01" }, binding: producer.queue, tenant: "tenant-a" }]);
    await expect.poll(() => runtimeLogs, { timeout: 5_000 }).toMatch(/invalid:\s*1/);
    expect(runtimeLogs).not.toContain("private-store-bootstrap-cause");
    expect((await mf.dispatchFetch("https://fixture.test/ops/health")).status).toBe(200);
  } finally {
    await mf?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
