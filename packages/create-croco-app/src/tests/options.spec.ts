import { existsSync, rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "../cli.js";
import { createCreateCrocoAppProgram } from "../cli-program.js";
import { createGenerationResult } from "../generation-result.js";
import { InvalidCliOptionProblem } from "../libs/problems/InvalidCliOptionProblem.js";
import { InvalidGoalOptionProblem } from "../libs/problems/InvalidGoalOptionProblem.js";
import { InvalidSaasPresetOptionProblem } from "../libs/problems/InvalidSaasPresetOptionProblem.js";
import { PnpmCommandProblem } from "../libs/problems/PnpmCommandProblem.js";
import {
  normalizeNonInteractiveOptions,
  parseCliOptions,
  validateCliOptions,
  validateResolvedOptions,
} from "../options.js";
import {
  assertSaasProviderProfileCapabilities,
  SAAS_PROVIDER_PROFILES,
} from "../saas-provider-profiles.js";
import { CREATE_CROCO_APP_COMPATIBILITY_CHOICES } from "../supported-options.js";
import type { GenerationRuntimePlatform, GeneratorOptions } from "../generator.js";

const generateMock = vi.hoisted(() => vi.fn());

vi.mock("../generator.js", () => ({
  generate: generateMock,
}));

describe("noninteractive CLI option validation", () => {
  beforeEach(() => {
    generateMock.mockReset();
    generateMock.mockImplementation((targetDir: string, options: GeneratorOptions) =>
      Promise.resolve(createGenerationResult(targetDir, options, resolveRuntimePlatform(options))),
    );
  });

  it("resolves the project name from a Windows drive path", () => {
    expect(parseCliOptions("C:\\Users\\runner admin\\generated-app", {}).projectName).toBe(
      "generated-app",
    );
  });

  it("documents the pnpm-only install contract in CLI help", () => {
    const help = createProgram().helpInformation();

    expect(help).toContain("Create a pnpm-based Croco application");
    expect(help).toContain("saas-api|spa-backend-split|worker|internal-tool");
    expect(help).toContain("croco.app.json");
    expect(help).toContain(
      "blank|ddd-api|ddd-fullstack|ddd-vike-fullstack|production-app|admin-console|saas|ai-saas",
    );
    expect(help).toContain("ddd-vike-fullstack is a legacy compatibility name");
    expect(help).toContain("--saas-profile");
    expect(help).toContain("saas-node-postgres|saas-cloudflare|saas-lambda");
    expect(help).toContain("--tenant-model");
    expect(help).toContain("single|org|workspace|shared-schema|rls-backed");
    expect(help).toContain("--ui <profile>");
    expect(help).toContain("none|astryx");
    expect(help).toContain("--no-install");
    expect(help).toContain("Skip pnpm dependency installation");
    expect(help).toContain("--json");
    expect(help).toContain("Print a machine-readable JSON result");
    expect(help).not.toContain("--package-manager");
  });

  it("scopes the API help to presets with configurable protocols", () => {
    const apiOption = createProgram().options.find((option) => option.long === "--api");

    expect(apiOption?.description).toContain("ddd-api");
    expect(apiOption?.description).toContain("ddd-fullstack");
  });

  it.each(["", "rest"])(
    "rejects invalid explicit Worker fullstack API value %j before prompting",
    (api) => {
      expect(() =>
        validateCliOptions(
          parseCliOptions("worker-app", {
            preset: "ddd-vike-fullstack",
            scope: "@test",
            api,
          }),
        ),
      ).toThrow(InvalidCliOptionProblem);
    },
  );

  it("parses the canonical documentation command through the action-free CLI contract", () => {
    const program = createCreateCrocoAppProgram().exitOverride();

    program.parse(
      ["my-saas-api", "--goal", "saas-api", "--scope", "@myorg", "--no-install", "--no-git"],
      { from: "user" },
    );

    expect(program.processedArgs).toEqual(["my-saas-api"]);
    expect(program.opts()).toMatchObject({
      goal: "saas-api",
      scope: "@myorg",
      install: false,
      git: false,
    });
  });

  it("marks retained Vike preset naming as meta-vite compatibility", () => {
    expect(CREATE_CROCO_APP_COMPATIBILITY_CHOICES.presets["ddd-vike-fullstack"]).toEqual({
      status: "legacy-compatibility-name",
      currentRuntime: "@croco/meta-vite",
      requiredFrontendDeploy: "cloudflare-meta-vite",
      migrationTarget: "Use the generated meta-vite Worker fullstack profile.",
    });
  });

  it("rejects ddd-api generation when --api is missing", () => {
    const cliOptions = parseCliOptions("my-api", {
      preset: "ddd-api",
      scope: "@test",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      "--api is required for ddd-api and ddd-fullstack",
    );
  });

  it.each(["graphql", "trpc"] as const)(
    "rejects explicit %s for noninteractive Worker fullstack generation",
    (api) => {
      const options = parseCliOptions("worker-app", {
        preset: "ddd-vike-fullstack",
        scope: "@test",
        api,
        frontendDeploy: "cloudflare-meta-vite",
        install: false,
        git: false,
      });

      expect(() => normalizeNonInteractiveOptions(options)).toThrow(
        "--api is not supported with the ddd-vike-fullstack preset",
      );
    },
  );

  it.each(["graphql", "trpc"] as const)(
    "rejects explicit %s in resolved Worker fullstack options",
    (api) => {
      expect(() =>
        validateResolvedOptions({
          projectName: "worker-app",
          scope: "@test",
          preset: "ddd-vike-fullstack",
          api,
          webApps: [],
          apiHosting: "standalone",
          frontendDeploy: "cloudflare-meta-vite",
          db: [],
          agentRules: false,
          installDeps: false,
          initGit: false,
        }),
      ).toThrow("--api is not supported with the ddd-vike-fullstack preset");
    },
  );

  it("rejects Worker fullstack --api before creating the target directory", async () => {
    const targetDir = `/tmp/croco-worker-api-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        createProgram().parseAsync(
          [
            targetDir,
            "--preset",
            "ddd-vike-fullstack",
            "--scope",
            "@test",
            "--api",
            "graphql",
            "--frontend-deploy",
            "cloudflare-meta-vite",
            "--no-install",
            "--no-git",
          ],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("--api is not supported with the ddd-vike-fullstack preset"),
      );
      expect(generateMock).not.toHaveBeenCalled();
      expect(existsSync(targetDir)).toBe(false);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("normalizes a goal-first SaaS API request without requiring stack flags", () => {
    const cliOptions = parseCliOptions("my-saas-api", {
      goal: "saas-api",
      scope: "@test",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-saas-api",
      scope: "@test",
      goal: "saas-api",
      preset: "saas",
      tenantModel: "org",
      webApps: [],
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("normalizes a worker goal to the supported Cloudflare Worker preset", () => {
    const cliOptions = parseCliOptions("my-worker", {
      goal: "worker",
      scope: "@test",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-worker",
      scope: "@test",
      goal: "worker",
      preset: "ddd-vike-fullstack",
      webApps: [],
      apiHosting: "standalone",
      frontendDeploy: "cloudflare-meta-vite",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("rejects goal-first requests mixed with stack flags before prompting", () => {
    const cliOptions = parseCliOptions(undefined, {
      goal: "saas-api",
      frontendDeploy: "vercel",
    });

    expect(() => validateCliOptions(cliOptions)).toThrow(
      "--frontend-deploy cannot be combined with --goal saas-api",
    );

    let error: unknown;
    try {
      validateCliOptions(cliOptions);
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(InvalidGoalOptionProblem);
    const problem = error as {
      readonly code: string;
      readonly extensions?: { readonly recovery?: string };
    };

    expect(problem.code).toBe("create-croco-app/invalid-goal-option");
    expect(problem.extensions?.recovery).toContain("Remove the stack option");
  });

  it("rejects invalid enum values with actionable messages", () => {
    const cliOptions = parseCliOptions("my-api", {
      preset: "ddd-api",
      scope: "@test",
      api: "rest",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      'Invalid --api value "rest". Expected graphql or trpc.',
    );
  });

  it.each([
    "../../outside",
    "/tmp/outside",
    "C:\\outside",
    "D:/outside",
    "\\\\server\\share",
    "nested/app",
    "nested\\app",
    ".",
    "..",
    "web\u0000app",
    "con",
    "node_modules",
    "Admin",
  ])("rejects unsafe or non-portable --web-apps name %j with a stable Problem", (webApp) => {
    const cliOptions = parseCliOptions("my-fullstack", {
      preset: "ddd-fullstack",
      scope: "@test",
      api: "trpc",
      webApps: webApp,
      install: false,
      git: false,
    });

    let error: unknown;
    try {
      validateCliOptions(cliOptions);
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(InvalidCliOptionProblem);
    expect(error).toMatchObject({
      code: "create-croco-app/invalid-cli-option",
      extensions: {
        option: "--web-apps",
        recovery: expect.stringContaining("lowercase"),
      },
    });
  });

  it.each([
    ["web,,admin", "Web app names cannot contain empty entries"],
    ["web, web", 'Duplicate web app name "web"'],
  ])("rejects invalid normalized --web-apps lists from %j", (webApps, detail) => {
    const cliOptions = parseCliOptions("my-fullstack", {
      preset: "ddd-fullstack",
      scope: "@test",
      api: "trpc",
      webApps,
      install: false,
      git: false,
    });

    expect(() => validateCliOptions(cliOptions)).toThrow(detail);
  });

  it("rejects unsafe resolved web app names before generation", () => {
    expect(() =>
      validateResolvedOptions({
        projectName: "my-fullstack",
        scope: "@test",
        preset: "ddd-fullstack",
        webApps: ["../../outside"],
        api: "trpc",
        apiHosting: "standalone",
        db: [],
        agentRules: false,
        installDeps: false,
        initGit: false,
      }),
    ).toThrow('Invalid web app name "../../outside"');
  });

  it.each([
    [[""], "Web app names cannot contain empty entries"],
    [["web", "web"], 'Duplicate web app name "web"'],
  ])("rejects invalid resolved web app lists %j", (webApps, detail) => {
    expect(() =>
      validateResolvedOptions({
        projectName: "my-fullstack",
        scope: "@test",
        preset: "ddd-fullstack",
        webApps,
        api: "trpc",
        apiHosting: "standalone",
        db: [],
        agentRules: false,
        installDeps: false,
        initGit: false,
      }),
    ).toThrow(detail);
  });

  it("normalizes an explicit Astryx profile for Vite SPA generation", () => {
    const options = normalizeNonInteractiveOptions(
      parseCliOptions("my-astryx-spa", {
        preset: "ddd-fullstack",
        scope: "@test",
        api: "graphql",
        apiHosting: "standalone",
        webApps: "web",
        frontendDeploy: "vite-spa",
        ui: "astryx",
        install: false,
        git: false,
      }),
    );

    expect(options.ui).toBe("astryx");
    expect(options.frontendDeploy).toBe("vite-spa");
  });

  it("rejects UI profiles outside the Vite SPA presentation runtime", () => {
    expect(() =>
      normalizeNonInteractiveOptions(
        parseCliOptions("my-next-app", {
          preset: "ddd-fullstack",
          scope: "@test",
          api: "graphql",
          apiHosting: "nextjs",
          webApps: "web",
          frontendDeploy: "vercel",
          ui: "astryx",
          install: false,
          git: false,
        }),
      ),
    ).toThrow("--ui is currently only supported with --frontend-deploy vite-spa");
  });

  it.each(["saas", "ai-saas", "production-app", "admin-console"] as const)(
    "rejects --ui for the %s preset before preset-specific normalization",
    (preset) => {
      expect(() =>
        normalizeNonInteractiveOptions(
          parseCliOptions("my-app", {
            preset,
            scope: "@test",
            ui: "astryx",
            install: false,
            git: false,
          }),
        ),
      ).toThrow("--ui is currently only supported with --preset ddd-fullstack");
    },
  );

  it("rejects goal-first requests mixed with a UI profile", () => {
    expect(() =>
      validateCliOptions(
        parseCliOptions(undefined, {
          goal: "worker",
          ui: "none",
        }),
      ),
    ).toThrow("--ui cannot be combined with --goal worker");
  });

  it("normalizes SaaS tenant model defaults and explicit choices", () => {
    const defaultOptions = normalizeNonInteractiveOptions(
      parseCliOptions("my-saas", {
        preset: "saas",
        scope: "@test",
        install: false,
        git: false,
      }),
    );
    const workspaceOptions = normalizeNonInteractiveOptions(
      parseCliOptions("my-saas-workspace", {
        preset: "saas",
        scope: "@test",
        saasProfile: "saas-cloudflare",
        tenantModel: "workspace",
        install: false,
        git: false,
      }),
    );

    expect(defaultOptions.tenantModel).toBe("org");
    expect(workspaceOptions).toMatchObject({
      saasProviderProfile: "saas-cloudflare",
      tenantModel: "workspace",
    });
  });

  it("rejects invalid and non-SaaS tenant model options", () => {
    expect(() =>
      normalizeNonInteractiveOptions(
        parseCliOptions("my-saas", {
          preset: "saas",
          scope: "@test",
          tenantModel: "custom",
          install: false,
          git: false,
        }),
      ),
    ).toThrow(
      'Invalid --tenant-model value "custom". Expected single, org, workspace, shared-schema or rls-backed.',
    );

    expect(() =>
      normalizeNonInteractiveOptions(
        parseCliOptions("my-api", {
          preset: "ddd-api",
          scope: "@test",
          api: "trpc",
          tenantModel: "org",
          install: false,
          git: false,
        }),
      ),
    ).toThrow("--tenant-model is only supported with the saas and ai-saas presets");
  });

  it("rejects empty scalar CLI values before prompt or generation", () => {
    const cliOptions = parseCliOptions("my-api", {
      preset: "ddd-api",
      scope: "",
      api: "trpc",
      install: false,
      git: false,
    });

    expect(() => validateCliOptions(cliOptions)).toThrow("Package scope is required");
  });

  const invalidScopes = [
    "@acme;echo",
    "@acme echo",
    "@acme&&echo",
    "@acme|echo",
    "@acme$(echo)",
    "@acme`echo`",
    "@acme\necho",
    "@acme/api",
    "@Acme",
    "@",
    "@.acme",
    "@_acme",
    "@-acme",
  ];

  it.each(invalidScopes)("rejects package scope %j on the CLI option path", (scope) => {
    const cliOptions = parseCliOptions("my-api", {
      preset: "ddd-api",
      scope,
      api: "trpc",
      install: false,
      git: false,
    });

    expect(() => validateCliOptions(cliOptions)).toThrow(
      expect.objectContaining({
        code: "create-croco-app/invalid-cli-option",
        extensions: expect.objectContaining({ option: "--scope" }),
      }),
    );
  });

  it.each(invalidScopes)("rejects package scope %j on the programmatic path", (scope) => {
    const options = {
      projectName: "my-api",
      scope,
      preset: "ddd-api",
      api: "trpc",
      installDeps: false,
      initGit: false,
    } as const;

    expect(() => normalizeNonInteractiveOptions(options)).toThrow(InvalidCliOptionProblem);
    expect(() =>
      validateResolvedOptions({
        ...options,
        webApps: [],
        apiHosting: "standalone",
        db: [],
        agentRules: false,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "create-croco-app/invalid-cli-option",
        extensions: expect.objectContaining({ option: "--scope" }),
      }),
    );
  });

  it.each(["@acme", "@my-org", "@my_org", "@org.2", "@1st", "@croco-smoke"])(
    "accepts npm package scope %j",
    (scope) => {
      expect(
        normalizeNonInteractiveOptions({
          projectName: "my-api",
          scope,
          preset: "ddd-api",
          api: "trpc",
          installDeps: false,
          initGit: false,
        }).scope,
      ).toBe(scope);
    },
  );

  it("rejects a package scope with shell syntax before generation", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        createProgram().parseAsync(
          [
            "scope-app",
            "--preset",
            "ddd-api",
            "--scope",
            "@acme;echo",
            "--api",
            "trpc",
            "--no-install",
            "--no-git",
          ],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error [create-croco-app/invalid-cli-option]"),
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"@acme;echo"'));
      expect(generateMock).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("rejects deployment flags for blank projects", () => {
    const cliOptions = parseCliOptions("my-blank", {
      preset: "blank",
      scope: "@test",
      frontendDeploy: "vercel",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      "--frontend-deploy is not supported with the blank preset",
    );
  });

  it("rejects Next.js API hosting for multiple web apps", () => {
    const cliOptions = parseCliOptions("my-fullstack", {
      preset: "ddd-fullstack",
      scope: "@test",
      api: "trpc",
      apiHosting: "nextjs",
      webApps: "web,admin",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      "--api-hosting nextjs requires exactly one web app",
    );
  });

  it.each(["graphql", "trpc"])(
    "rejects the Node RSC web app with Next.js %s API hosting",
    (api) => {
      const cliOptions = parseCliOptions("my-fullstack", {
        preset: "ddd-fullstack",
        scope: "@test",
        api,
        apiHosting: "nextjs",
        webApps: "web",
        frontendDeploy: "node-meta-vite-rsc",
        install: false,
        git: false,
      });

      expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
        "--frontend-deploy node-meta-vite-rsc replaces the web app and cannot host the Next.js API",
      );
    },
  );

  it("rejects invalid explicit --db values with actionable messages", () => {
    const cliOptions = parseCliOptions("my-api", {
      preset: "ddd-api",
      scope: "@test",
      api: "trpc",
      db: "mysql",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      'Invalid --db value "mysql". Expected postgres, mongodb or redis.',
    );
  });

  it("rejects prompt-resolved incompatible options before generation", () => {
    expect(() =>
      validateResolvedOptions({
        projectName: "my-api",
        scope: "@test",
        preset: "ddd-api",
        webApps: ["web"],
        api: "trpc",
        apiHosting: "standalone",
        db: [],
        agentRules: false,
        installDeps: false,
        initGit: false,
      }),
    ).toThrow("--web-apps is only supported with the ddd-fullstack preset");
  });

  it("rejects invalid project names before generation", async () => {
    const targetDir = `/tmp/croco-invalid-name-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const program = createProgram();

      await expect(
        program.parseAsync(
          [
            `${targetDir}/InvalidName`,
            "--preset",
            "ddd-api",
            "--scope",
            "@test",
            "--api",
            "trpc",
            "--no-install",
            "--no-git",
          ],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error [create-croco-app/invalid-cli-option]"),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Reason: Project name must contain only lowercase letters, numbers, hyphens, and underscores",
        ),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Recovery: Choose a project name"),
      );
      expect(existsSync(targetDir)).toBe(false);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("rejects missing noninteractive --api before creating the target directory", async () => {
    const targetDir = `/tmp/croco-missing-api-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const program = createProgram();

      await expect(
        program.parseAsync(
          [targetDir, "--preset", "ddd-api", "--scope", "@test", "--no-install", "--no-git"],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error [create-croco-app/invalid-cli-option]"),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Reason: --api is required for ddd-api and ddd-fullstack"),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Recovery: Pass --api graphql or --api trpc."),
      );
      expect(existsSync(targetDir)).toBe(false);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("prints goal diagnostics with code and recovery before creating the target directory", async () => {
    const targetDir = `/tmp/croco-invalid-goal-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const program = createProgram();

      await expect(
        program.parseAsync(
          [
            targetDir,
            "--goal",
            "saas-api",
            "--scope",
            "@test",
            "--frontend-deploy",
            "vercel",
            "--no-install",
            "--no-git",
          ],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Error [create-croco-app/invalid-goal-option]"),
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--frontend-deploy"));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Recovery: Remove the stack option"),
      );
      expect(existsSync(targetDir)).toBe(false);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("accepts omitted optional --db in noninteractive CLI generation", async () => {
    const targetDir = `/tmp/croco-no-db-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const program = createProgram();

    await program.parseAsync(
      [
        targetDir,
        "--preset",
        "ddd-api",
        "--scope",
        "@test",
        "--api",
        "trpc",
        "--no-install",
        "--no-git",
      ],
      { from: "user" },
    );

    expect(generateMock).toHaveBeenCalledWith(
      targetDir,
      expect.objectContaining({
        projectName: targetDir.split("/").at(-1),
        db: [],
      }),
      { outputMode: "human" },
    );
  });

  it("prints a JSON success result with next steps for noninteractive consumers", async () => {
    const targetDir = `/tmp/croco-json-success-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      const program = createProgram();

      await program.parseAsync(
        [targetDir, "--preset", "blank", "--scope", "@test", "--no-install", "--no-git", "--json"],
        { from: "user" },
      );

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({
        ok: true,
        code: "create-croco-app/project-created",
        targetDir,
        projectName: targetDir.split("/").at(-1),
        preset: "blank",
        packageManager: "pnpm",
        nodeRequirement: ">=24",
        nodeRecovery: "Run nvm install 24 && nvm use 24.",
        nextSteps: [
          { command: "pnpm", args: ["install"], cwd: targetDir },
          { command: "pnpm", args: ["dev"], cwd: targetDir },
        ],
        configuration: {
          projectName: targetDir.split("/").at(-1),
          scope: "@test",
          preset: "blank",
          runtimePlatform: "node",
        },
        postActions: {
          git: "skipped",
          dependencies: "skipped",
        },
      });
    } finally {
      logSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("prints a JSON diagnostic for invalid noninteractive options", async () => {
    const targetDir = `/tmp/croco-json-invalid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const program = createProgram();

      await expect(
        program.parseAsync(
          [
            targetDir,
            "--preset",
            "ddd-api",
            "--scope",
            "@test",
            "--api",
            "rest",
            "--no-install",
            "--no-git",
            "--json",
          ],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const result = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as {
        readonly ok: boolean;
        readonly code: string;
        readonly recovery: string;
        readonly diagnostic: {
          readonly code: string;
          readonly detail: string;
          readonly option: string;
        };
      };

      expect(result).toMatchObject({
        ok: false,
        code: "create-croco-app/invalid-cli-option",
        recovery: "Use one of: graphql, trpc.",
        diagnostic: {
          code: "create-croco-app/invalid-cli-option",
          detail: 'Invalid --api value "rest". Expected graphql or trpc.',
          option: "--api",
        },
      });
      expect(existsSync(targetDir)).toBe(false);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("prints retryable destination state for JSON generation failures", async () => {
    const targetDir = `/tmp/croco-json-retry-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    generateMock.mockRejectedValueOnce(
      new PnpmCommandProblem(
        "dependency-install",
        "pnpm install --no-frozen-lockfile",
        new Error(),
      ),
    );

    try {
      const program = createProgram();

      await expect(
        program.parseAsync(
          [targetDir, "--preset", "blank", "--scope", "@test", "--no-git", "--json"],
          { from: "user" },
        ),
      ).rejects.toThrow("process.exit: 1");

      const result = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(result).toMatchObject({
        ok: false,
        code: "create-croco-app/dependency-install-failed",
        destination: {
          targetDir,
          state: "absent",
          untouched: true,
        },
        retryCommand: {
          command: "create-croco-app",
          args: [targetDir, "--preset", "blank", "--scope", "@test", "--no-git", "--json"],
        },
        diagnosticCommand: {
          command: "create-croco-app",
          args: [targetDir, "--preset", "blank", "--scope", "@test", "--no-git"],
        },
      });
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it("normalizes safe noninteractive defaults for fullstack projects", () => {
    const cliOptions = parseCliOptions("my-fullstack", {
      preset: "ddd-fullstack",
      scope: "@test",
      api: "graphql",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-fullstack",
      scope: "@test",
      preset: "ddd-fullstack",
      webApps: ["web"],
      api: "graphql",
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("normalizes safe noninteractive defaults for SaaS projects", () => {
    const cliOptions = parseCliOptions("my-saas", {
      preset: "saas",
      scope: "@test",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-saas",
      scope: "@test",
      preset: "saas",
      saasProviderProfile: "saas-node-postgres",
      webApps: [],
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("normalizes safe noninteractive defaults for AI SaaS projects", () => {
    const cliOptions = parseCliOptions("my-ai-saas", {
      preset: "ai-saas",
      scope: "@test",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-ai-saas",
      scope: "@test",
      preset: "ai-saas",
      saasProviderProfile: "saas-node-postgres",
      webApps: [],
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("accepts an explicit SaaS provider profile for SaaS projects", () => {
    const cliOptions = parseCliOptions("my-saas", {
      preset: "saas",
      scope: "@test",
      saasProfile: "saas-cloudflare",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-saas",
      preset: "saas",
      saasProviderProfile: "saas-cloudflare",
    });
  });

  it("rejects invalid SaaS provider profile values with actionable messages", () => {
    const cliOptions = parseCliOptions("my-saas", {
      preset: "saas",
      scope: "@test",
      saasProfile: "custom",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      'Invalid --saas-profile value "custom". Expected saas-node-postgres, saas-cloudflare or saas-lambda.',
    );
  });

  it("rejects SaaS provider profiles outside SaaS presets", () => {
    const cliOptions = parseCliOptions("my-api", {
      preset: "ddd-api",
      scope: "@test",
      api: "trpc",
      saasProfile: "saas-lambda",
      install: false,
      git: false,
    });

    let error: unknown;
    try {
      normalizeNonInteractiveOptions(cliOptions);
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(InvalidCliOptionProblem);
    expect(error).toMatchObject({
      code: "create-croco-app/invalid-cli-option",
      detail: "--saas-profile is only supported with the saas and ai-saas presets",
      extensions: {
        option: "--saas-profile",
        recovery: "Remove --saas-profile or choose --preset saas or --preset ai-saas.",
      },
    });
  });

  it("fails before generation when a SaaS provider profile lacks a required capability", () => {
    expect(() =>
      assertSaasProviderProfileCapabilities({
        name: "custom",
        capabilities: {},
      }),
    ).toThrow("CROCO_SAAS_PROFILE_CAPABILITY_MISSING: custom lacks runtime");
  });

  it("keeps every documentation-only profile capability out of configured production state", () => {
    const documentationOnlyProfiles = Object.values(SAAS_PROVIDER_PROFILES).filter(
      (profile) => profile.plugins.length === 0,
    );

    expect(documentationOnlyProfiles.length).toBeGreaterThan(0);
    for (const profile of documentationOnlyProfiles) {
      expect(
        Object.values(profile.capabilities).every(
          ({ productionState }) => productionState !== "configured-production-plugin",
        ),
      ).toBe(true);
    }
  });

  it("normalizes safe noninteractive defaults for production app projects", () => {
    const cliOptions = parseCliOptions("my-production-app", {
      preset: "production-app",
      scope: "@test",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-production-app",
      scope: "@test",
      preset: "production-app",
      webApps: [],
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("normalizes safe noninteractive defaults for admin console projects", () => {
    const cliOptions = parseCliOptions("my-admin-console", {
      preset: "admin-console",
      scope: "@test",
      install: false,
      git: false,
      agentRules: false,
    });

    expect(normalizeNonInteractiveOptions(cliOptions)).toMatchObject({
      projectName: "my-admin-console",
      scope: "@test",
      preset: "admin-console",
      webApps: [],
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });
  });

  it("rejects configurable API flags for SaaS projects", () => {
    const cliOptions = parseCliOptions("my-saas", {
      preset: "saas",
      scope: "@test",
      api: "trpc",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      "--api is not supported with the saas preset",
    );
    let error: unknown;
    try {
      normalizeNonInteractiveOptions(cliOptions);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(InvalidSaasPresetOptionProblem);
    expect(error).toMatchObject({
      code: "create-croco-app/invalid-saas-preset-option",
      detail: "--api is not supported with the saas preset",
      extensions: {
        recovery:
          "Remove the unsupported SaaS option or choose a non-SaaS preset that supports it.",
      },
    });
  });

  it.each([
    [{ api: "trpc" }, "--api is not supported with the saas preset"],
    [{ webApps: "web" }, "--web-apps is not supported with the saas preset"],
    [{ db: "postgres" }, "--db is not supported with the saas preset"],
    [{ backendDeploy: "lambda" }, "--backend-deploy is not supported with the saas preset"],
    [{ frontendDeploy: "vercel" }, "--frontend-deploy is not supported with the saas preset"],
  ] as const)(
    "rejects partial interactive SaaS CLI options before prompting: %o",
    (rawOptions, expectedMessage) => {
      const cliOptions = parseCliOptions(undefined, {
        preset: "saas",
        ...rawOptions,
      });

      expect(() => validateCliOptions(cliOptions)).toThrow(expectedMessage);
    },
  );

  it.each([
    [{ api: "trpc" }, "--api is not supported with the production-app preset"],
    [{ webApps: "web" }, "--web-apps is not supported with the production-app preset"],
    [{ db: "postgres" }, "--db is not supported with the production-app preset"],
    [
      { backendDeploy: "docker" },
      "--backend-deploy is not supported with the production-app preset",
    ],
    [
      { frontendDeploy: "vercel" },
      "--frontend-deploy is not supported with the production-app preset",
    ],
  ] as const)(
    "rejects configurable production app CLI options before prompting: %o",
    (rawOptions, expectedMessage) => {
      const cliOptions = parseCliOptions(undefined, {
        preset: "production-app",
        ...rawOptions,
      });

      expect(() => validateCliOptions(cliOptions)).toThrow(expectedMessage);
    },
  );

  it.each([
    [{ api: "trpc" }, "--api is not supported with the admin-console preset"],
    [{ webApps: "web" }, "--web-apps is not supported with the admin-console preset"],
    [{ db: "postgres" }, "--db is not supported with the admin-console preset"],
    [
      { backendDeploy: "lambda" },
      "--backend-deploy is not supported with the admin-console preset",
    ],
    [
      { frontendDeploy: "vercel" },
      "--frontend-deploy is not supported with the admin-console preset",
    ],
  ] as const)(
    "rejects configurable admin console CLI options before prompting: %o",
    (rawOptions, expectedMessage) => {
      const cliOptions = parseCliOptions(undefined, {
        preset: "admin-console",
        ...rawOptions,
      });

      expect(() => validateCliOptions(cliOptions)).toThrow(expectedMessage);
    },
  );

  it("rejects configurable API flags for AI SaaS projects", () => {
    const cliOptions = parseCliOptions("my-ai-saas", {
      preset: "ai-saas",
      scope: "@test",
      api: "trpc",
      install: false,
      git: false,
    });

    expect(() => normalizeNonInteractiveOptions(cliOptions)).toThrow(
      "--api is not supported with the ai-saas preset",
    );
  });
});

function resolveRuntimePlatform(options: GeneratorOptions): GenerationRuntimePlatform {
  return options.saasProviderProfile === "saas-cloudflare" ||
    options.frontendDeploy === "cloudflare-meta-vite"
    ? "cloudflare-workers"
    : options.saasProviderProfile === "saas-lambda" || options.backendDeploy === "lambda"
      ? "lambda"
      : "node";
}
