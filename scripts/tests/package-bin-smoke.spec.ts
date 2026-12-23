import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import {
  copyWorkspaceLockfile,
  replaceInstalledPackageFile,
  restoreInstalledPackageFile,
  trackSmokeFixture,
  writeConsumerPackageJson,
} from "../package-bin-smoke.mts";

const scriptPath = resolve(__dirname, "../package-bin-smoke.mts");
const tempRoots: string[] = [];
const spawnTimeoutMs = 180_000;

type ScriptResult = {
  readonly stdout: string;
  readonly stderr: string;
  readonly status: number | null;
};

describe("package-bin-smoke.mts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("preserves packed overrides when pinned pnpm writes project config", () => {
    const root = createTempRoot();
    const consumerRoot = join(root, "consumer");
    mkdirSync(consumerRoot);
    const packageName = "@croco/bin-helper";
    const tarballPath = join(root, "packed packages", 'helper "quoted".tgz');
    writeConsumerPackageJson(consumerRoot, [
      {
        packageName,
        packageDir: root,
        packagePath: join(root, "package.json"),
        sourceManifest: {},
        publishManifest: {},
        packedManifest: {},
        tarballPath,
      },
    ]);
    const manifestPath = join(consumerRoot, "package.json");
    const { packageManager } = JSON.parse(
      readFileSync(resolve(__dirname, "../../package.json"), "utf8"),
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(manifestPath, "utf8")),
        packageManager,
      }),
    );

    const result = spawnSync(
      "pnpm",
      [
        "config",
        "set",
        "minimumReleaseAgeExclude",
        '["example@1.0.0"]',
        "--json",
        "--location=project",
      ],
      {
        cwd: consumerRoot,
        encoding: "utf8",
        timeout: 30_000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(parse(readFileSync(join(consumerRoot, "pnpm-workspace.yaml"), "utf8"))).toEqual({
      packages: [],
      overrides: { [packageName]: `file:${tarballPath}` },
      minimumReleaseAgeExclude: ["example@1.0.0"],
    });
  }, 45_000);

  it.each(["commit.gpgsign", "core.hooksPath"])(
    "isolates fixture commits from inherited %s",
    (key) => {
      const root = createTempRoot();
      const hooksPath = join(root, "host hooks");
      mkdirSync(hooksPath);
      writeFileSync(join(hooksPath, "pre-commit"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
      mkdirSync(join(root, "bin smoke"));
      writeFileSync(join(root, "bin smoke", "graph.json"), "{}\n");
      vi.stubEnv("GIT_CONFIG_COUNT", "2");
      vi.stubEnv("GIT_CONFIG_KEY_0", key);
      vi.stubEnv("GIT_CONFIG_VALUE_0", key === "commit.gpgsign" ? "true" : hooksPath);
      vi.stubEnv("GIT_CONFIG_KEY_1", "gpg.program");
      vi.stubEnv("GIT_CONFIG_VALUE_1", join(root, "missing-signing-program"));

      expect(() => trackSmokeFixture(root)).not.toThrow();
      const tracked = spawnSync("git", ["show", "HEAD:bin smoke/graph.json"], {
        cwd: root,
        encoding: "utf8",
      });
      expect(tracked.status, tracked.stderr).toBe(0);
      expect(tracked.stdout).toBe("{}\n");
    },
  );

  it("copies workspace resolutions with the consumer overrides and workspace catalogs", () => {
    const root = createTempRoot();
    const workspaceRoot = join(root, "workspace");
    const consumerRoot = join(root, "consumer");
    mkdirSync(workspaceRoot);
    mkdirSync(consumerRoot);
    writeFileSync(
      join(workspaceRoot, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\ncatalog:\n  drizzle-orm: ^0.45.2\noverrides:\n  undici: 7.30.5\n",
    );
    writeFileSync(
      join(workspaceRoot, "pnpm-lock.yaml"),
      [
        "---",
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  .:",
        "    packageManagerDependencies:",
        "      pnpm:",
        "        specifier: 12.30.1",
        "        version: 12.30.1",
        "",
        "---",
        "lockfileVersion: '9.0'",
        "",
        "catalogs:",
        "  default:",
        "    drizzle-orm:",
        "      specifier: ^0.45.2",
        "      version: 0.45.4",
        "",
        "overrides:",
        "  undici: 7.30.5",
        "",
        "importers:",
        "",
        "  packages/absent:",
        "    dependencies:",
        "      drizzle-orm:",
        "        specifier: 'catalog:'",
        "        version: 0.45.4",
        "",
      ].join("\n"),
    );
    const tarballPath = join(root, "packed", "cli.tgz");
    writeConsumerPackageJson(consumerRoot, [
      {
        packageName: "@croco/cli",
        packageDir: root,
        packagePath: join(root, "package.json"),
        sourceManifest: {},
        publishManifest: {},
        packedManifest: {},
        tarballPath,
      },
    ]);

    copyWorkspaceLockfile(workspaceRoot, consumerRoot);

    const consumerOverrides = { "@croco/cli": `file:${tarballPath}` };
    expect(parse(readFileSync(join(consumerRoot, "pnpm-workspace.yaml"), "utf8"))).toEqual({
      packages: [],
      overrides: consumerOverrides,
      catalog: { "drizzle-orm": "^0.45.2" },
    });
    const [packageManagerDocument, projectDocument] = parseAllDocuments(
      readFileSync(join(consumerRoot, "pnpm-lock.yaml"), "utf8"),
    ).map((document) => document.toJS() as Record<string, unknown>);
    expect(packageManagerDocument?.importers).toEqual({
      ".": { packageManagerDependencies: { pnpm: { specifier: "12.30.1", version: "12.30.1" } } },
    });
    expect(projectDocument?.overrides).toEqual(consumerOverrides);
    expect(projectDocument?.catalogs).toEqual({
      default: { "drizzle-orm": { specifier: "^0.45.2", version: "0.45.4" } },
    });
    expect(Object.keys(projectDocument?.importers ?? {})).toEqual(["packages/absent"]);
  });

  it("replaces an installed fixture without mutating a hardlinked source file", () => {
    const root = createTempRoot();
    const sourcePath = join(root, "source-cli.js");
    const installedPath = join(root, "installed-cli.js");
    writeFileSync(sourcePath, "original\n");
    linkSync(sourcePath, installedPath);

    const replacement = replaceInstalledPackageFile(root, installedPath, "stub\n");

    expect(readFileSync(sourcePath, "utf8")).toBe("original\n");
    expect(readFileSync(installedPath, "utf8")).toBe("stub\n");
    expect(readFileSync(`${installedPath}.croco-bin-smoke-original`, "utf8")).toBe("original\n");

    restoreInstalledPackageFile(replacement);

    expect(readFileSync(sourcePath, "utf8")).toBe("original\n");
    expect(readFileSync(installedPath, "utf8")).toBe("original\n");
    expect(existsSync(`${installedPath}.croco-bin-smoke-original`)).toBe(false);
  });

  it(
    "installs packed bins with transitive internal peer tarball overrides",
    () => {
      const root = createTempRoot();
      writeHelperPackage(root);
      writeBridgePackage(root);
      writeBinPackage(root, {
        commandName: "croco-openapi-spec",
        dependencies: {
          "@croco/bin-bridge": "0.0.0",
        },
        script: [
          "#!/usr/bin/env node",
          'import dgram from "node:dgram";',
          'import dns from "node:dns";',
          'import { readFileSync } from "node:fs";',
          'import net from "node:net";',
          'import { Worker } from "node:worker_threads";',
          'import { message } from "@croco/bin-bridge";',
          'if (process.argv.slice(2).join(" ") !== "--controllers bin-smoke/SmokeController.ts --tsconfig bin-smoke/tsconfig.json --check --compatibility-problems --compatibility-schemas") {',
          '  console.error("unexpected command");',
          "  process.exit(1);",
          "}",
          "if (process.env.CROCO_BIN_SMOKE_SENTINEL_CREDENTIAL !== undefined) process.exit(8);",
          'if (!readFileSync("bin-smoke/SmokeController.ts", "utf8").includes("SmokeController")) process.exit(7);',
          "let networkBlocked = false;",
          "try {",
          '  net.connect({ host: "127.0.0.1", port: 9 });',
          "} catch (error) {",
          '  networkBlocked = String(error).includes("package-bin-smoke/network-disabled");',
          "}",
          "if (!networkBlocked) process.exit(6);",
          "let resolverBlocked = false;",
          "try {",
          '  new dns.Resolver().resolve4("example.invalid", () => undefined);',
          "} catch (error) {",
          '  resolverBlocked = String(error).includes("package-bin-smoke/network-disabled");',
          "}",
          "if (!resolverBlocked) process.exit(5);",
          "let promiseResolverBlocked = false;",
          "try {",
          '  new dns.promises.Resolver().resolve4("example.invalid");',
          "} catch (error) {",
          '  promiseResolverBlocked = String(error).includes("package-bin-smoke/network-disabled");',
          "}",
          "if (!promiseResolverBlocked) process.exit(4);",
          "let workerBlocked = false;",
          "try {",
          '  new Worker("", { eval: true });',
          "} catch (error) {",
          '  workerBlocked = String(error).includes("package-bin-smoke/network-disabled");',
          "}",
          "if (!workerBlocked) process.exit(3);",
          "let datagramBlocked = false;",
          "try {",
          '  new dgram.Socket("udp4");',
          "} catch (error) {",
          '  datagramBlocked = String(error).includes("package-bin-smoke/network-disabled");',
          "}",
          "if (!datagramBlocked) process.exit(2);",
          "console.log(`Contract graph check passed for 1 route(s) across 1 controller(s). ${message}`);",
          "",
        ].join("\n"),
      });

      const result = runScript(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        "package-bin-smoke: @croco/bin-tool croco-openapi-spec --controllers bin-smoke/SmokeController.ts --tsconfig bin-smoke/tsconfig.json --check --compatibility-problems --compatibility-schemas",
      );
      expect(result.stdout).toContain("summary checkedPackages=1 checkedBins=1");
    },
    spawnTimeoutMs,
  );

  it(
    "rejects a packed bin target without a Node shebang",
    () => {
      const root = createTempRoot();
      writeBinPackage(root, {
        script: 'console.log("Usage: smoke-bin");\n',
      });

      const result = runScript(root);

      expect(result.status).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        "@croco/bin-tool: bin smoke-bin is missing the Node shebang",
      );
    },
    spawnTimeoutMs,
  );

  it(
    "reports the package and command when a packed bin fails",
    () => {
      const root = createTempRoot();
      writeBinPackage(root, {
        commandName: "croco-openapi-spec",
        script: [
          "#!/usr/bin/env node",
          'console.error("startup failed");',
          "process.exit(9);",
          "",
        ].join("\n"),
      });

      const result = runScript(root);

      expect(result.status).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        "@croco/bin-tool: croco-openapi-spec --controllers bin-smoke/SmokeController.ts --tsconfig bin-smoke/tsconfig.json --check --compatibility-problems --compatibility-schemas",
      );
      expect(`${result.stdout}\n${result.stderr}`).toContain("startup failed");
    },
    spawnTimeoutMs,
  );

  it(
    "accepts expected nonzero migration diagnostics in packed bin smoke",
    () => {
      const root = createTempRoot();
      writeBinPackage(root, {
        commandName: "migrate",
        script: [
          "#!/usr/bin/env node",
          "const args = process.argv.slice(2);",
          'if (args.length === 1 && args[0] === "--help") {',
          '  console.log("Drizzle migration runner");',
          "  process.exit(0);",
          "}",
          'if (args.length === 1 && args[0] === "status") {',
          '  console.error("migration-runner/database-url-required");',
          "  process.exit(1);",
          "}",
          'if (args.join(" ") === "down --count abc") {',
          '  console.error("migration-runner/invalid-count");',
          "  process.exit(1);",
          "}",
          'console.error(`unexpected args: ${args.join(" ")}`);',
          "process.exit(9);",
          "",
        ].join("\n"),
      });

      const result = runScript(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("package-bin-smoke: @croco/bin-tool migrate status");
      expect(result.stdout).toContain(
        "package-bin-smoke: @croco/bin-tool migrate down --count abc",
      );
    },
    spawnTimeoutMs,
  );

  it.each([
    { failure: "none", command: "" },
    { failure: "stdout", command: "call listCapabilities {}" },
    { failure: "stdout", command: "stdio" },
    { failure: "diagnostic", command: "call listCapabilities {}" },
    { failure: "diagnostic", command: "stdio" },
  ])(
    "checks packed croco-agent no-application behavior: $failure $command",
    ({ failure, command }) => {
      const root = createTempRoot();
      writeBinPackage(root, {
        commandName: "croco-agent",
        script: [
          "#!/usr/bin/env node",
          'const args = process.argv.slice(2).join(" ");',
          'if (args !== "call listCapabilities {}" && args !== "stdio") process.exit(9);',
          `const faulty = args === ${JSON.stringify(command)};`,
          ...(failure === "stdout"
            ? ['if (faulty) console.log("unexpected protocol output");']
            : []),
          failure === "diagnostic"
            ? 'console.error(faulty ? "WRONG_DIAGNOSTIC" : "CROCO_CLI_AGENT_READ_007");'
            : 'console.error("CROCO_CLI_AGENT_READ_007");',
          "process.exit(1);",
          "",
        ].join("\n"),
      });

      const result = runScript(root);

      if (failure !== "none") {
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
        expect(result.stderr).toContain(`@croco/bin-tool: croco-agent ${command}`);
        expect(result.stderr).toContain(
          failure === "stdout" ? "stdout" : "did not print expected output",
        );
        return;
      }
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(
        "package-bin-smoke: @croco/bin-tool croco-agent call listCapabilities {}",
      );
      expect(result.stdout).toContain("package-bin-smoke: @croco/bin-tool croco-agent stdio");
      expect(result.stdout).toContain("summary checkedPackages=1 checkedBins=1");
    },
    spawnTimeoutMs,
  );

  it.each([false, true])(
    "executes create-croco-app, croco, and RPC contracts and catches removed desktop output: %s",
    (createsDesktopOutput) => {
      const root = createTempRoot();
      writeBinPackage(root, {
        commandName: "create-croco-app",
        directoryName: "create-croco-app",
        packageName: "create-croco-app",
        script: [
          "#!/usr/bin/env node",
          'import { mkdirSync, writeFileSync } from "node:fs";',
          'const args = process.argv.slice(2).join(" ");',
          'if (args !== "bin-smoke-app --preset blank --scope @croco-smoke --no-install --no-git --json") process.exit(9);',
          'mkdirSync("bin-smoke-app", { recursive: true });',
          'writeFileSync("bin-smoke-app/package.json", "{}\\n");',
          'console.log(JSON.stringify({ code: "create-croco-app/project-created" }, null, 2));',
          "",
        ].join("\n"),
      });
      writeBinPackage(root, {
        commandName: "croco",
        dependencies: {
          zod: "3.25.75",
        },
        directoryName: "cli",
        packageName: "@croco/cli",
        script: [
          "#!/usr/bin/env node",
          'import { mkdirSync, writeFileSync } from "node:fs";',
          'const args = process.argv.slice(2).join(" ");',
          'if (args === "doctor --json") {',
          '  console.log(JSON.stringify({ version: "croco.doctor.v1" }, null, 2));',
          "  process.exit(0);",
          "}",
          'if (args === "migrate up --help") {',
          '  console.log("--cwd=<path>\\n--dir=<path>\\n--dryRun");',
          "  process.exit(0);",
          "}",
          'if (args === "--cwd bin-smoke/migration-workspace --dryRun migrate up -d -migrations --target -1 --connection postgres://db --dry-run") {',
          '  console.log("croco-migrate-wrapper-contract-ok");',
          "  process.exit(0);",
          "}",
          'if (args === "--overwrite migrate up") {',
          '  console.error("Unknown option: --overwrite");',
          "  process.exit(1);",
          "}",
          'if (args === "--cwd migrate --bogus up") {',
          '  console.error("Unknown option: --bogus");',
          "  process.exit(1);",
          "}",
          'if (JSON.stringify(process.argv.slice(2)) === JSON.stringify(["desktop", "generate", "--config", "bin smoke/croco desktop.config.ts", "--out-dir", "bin smoke/generated desktop", "--strict", "--json"])) {',
          ...(createsDesktopOutput
            ? ['  writeFileSync("bin smoke/unexpected-desktop-output.json", "{}");']
            : []),
          '  console.error("CROCO_DESKTOP_REMOVED");',
          "  process.exit(1);",
          "}",
          "process.exit(9);",
          "",
        ].join("\n"),
      });
      const splitPathResult = spawnSync(
        process.execPath,
        [
          join(root, "packages", "cli", "dist", "cli.js"),
          "desktop",
          "generate",
          "--config",
          "bin",
          "smoke/croco",
          "desktop.config.ts",
          "--out-dir",
          "bin smoke/generated desktop",
          "--strict",
          "--json",
        ],
        { cwd: root, encoding: "utf8" },
      );
      expect(splitPathResult.status, splitPathResult.stderr).toBe(9);

      writeBinPackage(root, {
        commandName: "croco-rpc-codegen",
        directoryName: "rpc-codegen",
        packageName: "@croco/rpc-codegen",
        script: [
          "#!/usr/bin/env node",
          'import { readFileSync } from "node:fs";',
          'if (process.argv.slice(2).join(" ") !== "--controllers bin-smoke/SmokeController.ts --tsconfig bin-smoke/tsconfig.json --check --compatibility-problems --compatibility-schemas") process.exit(9);',
          "if (process.env.CROCO_BIN_SMOKE_SENTINEL_CREDENTIAL !== undefined) process.exit(8);",
          'if (!readFileSync("bin-smoke/SmokeController.ts", "utf8").includes("SmokeController")) process.exit(7);',
          'console.log("Contract graph check passed for 1 route(s) across 1 controller(s).");',
          "",
        ].join("\n"),
      });

      const result = runScript(root);

      if (createsDesktopOutput) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("changed the fixture");
        expect(result.stderr).toContain("unexpected-desktop-output.json");
        return;
      }

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(
        "package-bin-smoke: create-croco-app create-croco-app bin-smoke-app --preset blank --scope @croco-smoke --no-install --no-git --json",
      );
      expect(result.stdout).toContain("package-bin-smoke: @croco/cli croco doctor --json");
      expect(result.stdout).toContain(
        "package-bin-smoke: @croco/cli croco --cwd bin-smoke/migration-workspace --dryRun migrate up -d -migrations --target -1 --connection postgres://db --dry-run",
      );
      expect(result.stdout).toContain(
        "package-bin-smoke: @croco/cli croco desktop generate --config bin smoke/croco desktop.config.ts --out-dir bin smoke/generated desktop --strict --json",
      );
      expect(result.stdout).toContain(
        "package-bin-smoke: @croco/rpc-codegen croco-rpc-codegen --controllers bin-smoke/SmokeController.ts --tsconfig bin-smoke/tsconfig.json --check --compatibility-problems --compatibility-schemas",
      );
      expect(result.stdout).toContain("summary checkedPackages=3 checkedBins=3");
    },
    spawnTimeoutMs,
  );

  it(
    "rejects a published bin without an explicit functional smoke contract",
    () => {
      const root = createTempRoot();
      writeBinPackage(root, {
        script: ["#!/usr/bin/env node", 'console.log("help-only shim");', ""].join("\n"),
      });

      const result = runScript(root);

      expect(result.status).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        "@croco/bin-tool: bin smoke-bin is missing a functional smoke command contract",
      );
    },
    spawnTimeoutMs,
  );

  it.each([
    { dependencies: undefined, diagnostic: "packed manifest must declare an exact zod dependency" },
    { dependencies: { zod: "^3.25.75" }, diagnostic: "expected installed zod ^3.25.75" },
  ])(
    "rejects a CLI without an exact owned Zod dependency: $diagnostic",
    ({ dependencies, diagnostic }) => {
      const root = createTempRoot();
      writeBinPackage(root, {
        commandName: "croco",
        directoryName: "cli",
        packageName: "@croco/cli",
        dependencies,
        script: "#!/usr/bin/env node\nprocess.exit(0);\n",
      });
      const result = runScript(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(diagnostic);
    },
    spawnTimeoutMs,
  );

  it("rejects a package fixture path outside the disposable smoke root", () => {
    const root = createTempRoot();
    const packageSmokeRoot = join(root, "consumer");
    const externalPath = join(root, "external-cli.js");
    mkdirSync(packageSmokeRoot);
    writeFileSync(externalPath, "original\n");

    expect(() => replaceInstalledPackageFile(packageSmokeRoot, externalPath, "stub\n")).toThrow(
      "package-bin-smoke/fixture-path-escaped",
    );
    expect(readFileSync(externalPath, "utf8")).toBe("original\n");
  });
});

function createTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "croco-package-bin-smoke-test-"));
  tempRoots.push(root);
  mkdirSync(join(root, "packages"));
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify(
      {
        name: "package-bin-smoke-workspace",
        packageManager: "pnpm@11.9.0",
        private: true,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");

  return root;
}

function writeHelperPackage(root: string): void {
  const packageDir = join(root, "packages", "bin-helper");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(join(packageDir, "dist", "index.js"), 'export const message = "helper-ok";\n');
  writeFileSync(
    join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@croco/bin-helper",
        version: "0.0.0",
        exports: {
          ".": "./dist/index.js",
        },
        files: ["dist"],
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
}

function writeBridgePackage(root: string): void {
  const packageDir = join(root, "packages", "bin-bridge");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(
    join(packageDir, "dist", "index.js"),
    'export { message } from "@croco/bin-helper";\n',
  );
  writeFileSync(
    join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@croco/bin-bridge",
        version: "0.0.0",
        exports: {
          ".": "./dist/index.js",
        },
        files: ["dist"],
        peerDependencies: {
          "@croco/bin-helper": "0.0.0",
        },
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
}

function writeBinPackage(
  root: string,
  options: {
    readonly additionalFiles?: Readonly<Record<string, string>>;
    readonly commandName?: string;
    readonly dependencies?: Record<string, string>;
    readonly directoryName?: string;
    readonly packageName?: string;
    readonly script: string;
  },
): void {
  const packageDir = join(root, "packages", options.directoryName ?? "bin-tool");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(join(packageDir, "dist", "cli.js"), options.script);
  for (const [path, contents] of Object.entries(options.additionalFiles ?? {})) {
    const filePath = join(packageDir, "dist", path);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, contents);
  }
  writeFileSync(
    join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: options.packageName ?? "@croco/bin-tool",
        version: "0.0.0",
        bin: {
          [options.commandName ?? "smoke-bin"]: "./dist/cli.js",
        },
        dependencies: options.dependencies,
        files: ["dist"],
        type: "module",
      },
      null,
      2,
    )}\n`,
  );
}

function runScript(root: string): ScriptResult {
  const result = spawnSync("node", ["--experimental-strip-types", scriptPath, "--root", root], {
    encoding: "utf-8",
    env: { ...process.env, CROCO_BIN_SMOKE_SENTINEL_CREDENTIAL: "must-not-reach-bin" },
    timeout: spawnTimeoutMs,
  });

  return {
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  };
}
