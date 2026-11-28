import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidCliOptionProblem } from "../libs/problems/InvalidCliOptionProblem.js";
import { runPrompts } from "../prompts.js";
import type { GeneratorOptions } from "../types.js";

const promptMocks = vi.hoisted(() => ({
  cancel: vi.fn(),
  intro: vi.fn(),
  isCancel: vi.fn(() => false),
  note: vi.fn(),
  outro: vi.fn(),
  text: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@clack/prompts", () => promptMocks);

describe("GeneratorOptions type", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    promptMocks.select.mockReset();
  });

  it("skips the API protocol prompt for the Worker fullstack preset", async () => {
    promptMocks.select.mockResolvedValue("graphql");

    const options = await runPrompts({
      projectName: "worker-app",
      scope: "@test",
      preset: "ddd-vike-fullstack",
      backendDeploy: "lambda",
      frontendDeploy: "cloudflare-meta-vite",
      db: ["postgres"],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });

    expect(promptMocks.select).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: "Select API type:" }),
    );
    expect(options.api).toBeUndefined();
  });

  it.each(["graphql", "trpc"] as const)(
    "rejects explicit %s in interactive Worker fullstack configuration",
    async (api) => {
      await expect(
        runPrompts({
          projectName: "worker-app",
          scope: "@test",
          preset: "ddd-vike-fullstack",
          api,
          backendDeploy: "lambda",
          frontendDeploy: "cloudflare-meta-vite",
          db: ["postgres"],
          agentRules: false,
          installDeps: false,
          initGit: false,
        }),
      ).rejects.toMatchObject({
        code: "create-croco-app/invalid-cli-option",
        extensions: { option: "--api" },
      });
    },
  );

  it("rejects an explicit protocol when Worker fullstack is selected from the preset prompt", async () => {
    promptMocks.select
      .mockResolvedValueOnce("custom-preset")
      .mockResolvedValueOnce("ddd-vike-fullstack");

    await expect(
      runPrompts({
        projectName: "worker-app",
        scope: "@test",
        api: "trpc",
        backendDeploy: "lambda",
        frontendDeploy: "cloudflare-meta-vite",
        db: ["postgres"],
        agentRules: false,
        installDeps: false,
        initGit: false,
      }),
    ).rejects.toMatchObject({
      code: "create-croco-app/invalid-cli-option",
      extensions: { option: "--api" },
    });
  });

  it.each(["ddd-api", "ddd-fullstack"] as const)(
    "retains API protocol selection for %s",
    async (preset) => {
      promptMocks.select.mockResolvedValueOnce("trpc");

      const options = await runPrompts({
        projectName: "protocol-app",
        scope: "@test",
        preset,
        webApps: preset === "ddd-fullstack" ? ["web"] : [],
        apiHosting: "standalone",
        backendDeploy: "lambda",
        ...(preset === "ddd-fullstack" ? { frontendDeploy: "vercel" as const } : {}),
        db: ["postgres"],
        agentRules: false,
        installDeps: false,
        initGit: false,
      });

      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Select API type:" }),
      );
      expect(options.api).toBe("trpc");
    },
  );

  it("should accept valid blank preset options", () => {
    const opts: GeneratorOptions = {
      projectName: "my-app",
      scope: "@myorg",
      preset: "blank",
      webApps: [],
      apiHosting: "standalone",
      db: [],
      agentRules: false,
      installDeps: true,
      initGit: true,
    };
    expect(opts.preset).toBe("blank");
  });

  it("should accept valid ddd-fullstack options", () => {
    const opts: GeneratorOptions = {
      projectName: "fullstack-app",
      scope: "@myorg",
      preset: "ddd-fullstack",
      webApps: ["web"],
      api: "graphql",
      apiHosting: "nextjs",
      frontendDeploy: "vercel",
      db: ["postgres"],
      agentRules: true,
      installDeps: true,
      initGit: true,
    };
    expect(opts.webApps).toHaveLength(1);
  });

  it("should accept an explicit Astryx UI profile", () => {
    const opts: GeneratorOptions = {
      projectName: "astryx-spa",
      scope: "@myorg",
      preset: "ddd-fullstack",
      webApps: ["web"],
      api: "graphql",
      apiHosting: "standalone",
      frontendDeploy: "vite-spa",
      ui: "astryx",
      db: [],
      agentRules: false,
      installDeps: true,
      initGit: true,
    };

    expect(opts.ui).toBe("astryx");
  });

  it("selects standalone hosting for a custom web app name before asking for hosting", async () => {
    const options = await runPrompts({
      projectName: "app",
      scope: "@acme",
      preset: "ddd-fullstack",
      webApps: ["admin"],
      api: "graphql",
      backendDeploy: "docker",
      frontendDeploy: "vercel",
      db: ["postgres"],
      agentRules: false,
      installDeps: false,
      initGit: false,
    });

    expect(options.apiHosting).toBe("standalone");
    expect(promptMocks.note).toHaveBeenCalledWith(
      "Custom web app name detected — API hosting forced to Standalone",
      "Auto-selected",
    );
  });

  it.each([
    ["web,,admin", "Web app names cannot contain empty entries"],
    ["", "Web app names cannot contain empty entries"],
  ])(
    "rejects invalid interactive web app input %j with a stable Problem",
    async (input, detail) => {
      promptMocks.text.mockResolvedValueOnce(input);

      const result = runPrompts({
        projectName: "interactive-app",
        scope: "@myorg",
        preset: "ddd-fullstack",
        api: "graphql",
        apiHosting: "standalone",
        backendDeploy: "lambda",
        frontendDeploy: "vercel",
        db: ["postgres"],
        agentRules: false,
        installDeps: false,
        initGit: false,
      });

      await expect(result).rejects.toBeInstanceOf(InvalidCliOptionProblem);
      await expect(result).rejects.toMatchObject({
        code: "create-croco-app/invalid-cli-option",
        detail,
        extensions: { option: "--web-apps" },
      });
    },
  );

  it("validates the interactive package scope with the npm scope rule", async () => {
    promptMocks.text.mockResolvedValueOnce("@acme");

    await runPrompts({
      projectName: "interactive-app",
      preset: "blank",
      agentRules: false,
      installDeps: false,
      initGit: false,
    });

    const scopePrompt = promptMocks.text.mock.calls
      .map(([options]) => options as { message: string; validate: (value: string) => unknown })
      .find((options) => options.message === "Package scope?");
    if (!scopePrompt) throw new Error("Package scope prompt was not shown");

    for (const scope of ["@acme;echo", "@acme echo", "@acme/api", "@Acme", "@", ""]) {
      expect(scopePrompt.validate(scope)).toEqual(expect.any(String));
    }
    for (const scope of ["@acme", "@my-org", "@org.2"]) {
      expect(scopePrompt.validate(scope)).toBeUndefined();
    }
  });

  it("should reject an explicit UI profile for an incompatible interactive runtime", async () => {
    await expect(
      runPrompts({
        projectName: "astryx-worker",
        scope: "@myorg",
        preset: "ddd-fullstack",
        webApps: ["web"],
        api: "graphql",
        apiHosting: "standalone",
        backendDeploy: "lambda",
        frontendDeploy: "cloudflare-meta-vite",
        ui: "astryx",
        db: [],
        agentRules: false,
        installDeps: false,
        initGit: false,
      }),
    ).rejects.toThrow("--ui is currently only supported with --frontend-deploy vite-spa");
  });
});
