import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  ChangedTestPlanProblem,
  createExecutableAssuranceGraph,
  createTestEvidenceBundle,
  createTestEvidenceRecord,
  serializeExecutableAssurance,
  serializeTestEvidence,
} from "@croco/testing/executable-assurance";

import { parseTestPlanArgs, runTestPlan } from "../commands/testPlan.js";
import { runCroco } from "../commands/root.js";

describe("test plan", () => {
  it.each([
    { command: ["test", "plan", "--enforce=true"], message: "--enforce" },
    { command: ["test", "plan", "--enforced"], message: "--enforced" },
    { command: ["test", "--enforce=true", "plan"], message: "after 'test plan'" },
    { command: ["--enforced", "test", "plan"], message: "after 'test plan'" },
  ])("reports invalid CLI arguments for $command", async ({ command, message }) => {
    const stdout = vi.fn();
    const stderr = vi.fn();

    const result = await runCroco([...command, "--changed", "HEAD"], { stdout, stderr });

    expect(result).toEqual({ exitCode: 1 });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(stdout).not.toHaveBeenCalledWith(expect.stringContaining('"mode": "shadow"'));
  });

  it.each([
    { args: ["--out"], message: "--out" },
    { args: ["--out", "--enforce"], message: "--out" },
    { args: ["--baseline-out="], message: "--baseline-out" },
    { args: ["--cwd="], message: "--cwd" },
    { args: ["--budget-ms=invalid"], message: "--budget-ms" },
    { args: ["--budget-ms", "15", "--budget-ms=invalid"], message: "--budget-ms" },
    { args: ["--budget-ms=15", "--budget-ms= "], message: "--budget-ms" },
    {
      args: ["--observation-window=2", "--observation-window", "0"],
      message: "--observation-window",
    },
    { args: ["--miss-threshold=0.1", "--miss-threshold=2"], message: "--miss-threshold" },
    { args: ["unexpected"], message: "unexpected" },
  ])("rejects $args before reading artifacts or invoking Git", ({ args, message }) => {
    const git = vi.fn(() => "");
    const exists = vi.fn(() => false);
    const writeFile = vi.fn();
    const stderr = vi.fn();

    const exitCode = runTestPlan(["--changed", "HEAD", ...args], {
      stdout: vi.fn(),
      stderr,
      git,
      exists,
      writeFile,
    });

    expect(exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(git).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it.each([
    { options: ["--out", "ci-reports/changed-test-plan/plan.json", "--budget-ms", "15"] },
    { options: ["--out=ci-reports/changed-test-plan/plan.json", "--budget-ms=15"] },
  ])("writes a budgeted plan with $options", ({ options }) => {
    const writes = new Map<string, string>();
    const stdout: string[] = [];
    const baseGraph = serializeExecutableAssurance(graph("GET /users"));
    const headGraph = serializeExecutableAssurance(graph("POST /users"));
    const evidence = serializeTestEvidence(
      createTestEvidenceBundle([testEvidence("users.create.success")]),
    );
    const files = new Map([
      ["/workspace/executable-assurance.graph.json", headGraph],
      ["/workspace/ci-reports/test-evidence/bundle.json", evidence],
    ]);

    const exitCode = runTestPlan(["--changed", "origin/trunk", ...options], {
      cwd: "/workspace",
      exists: (path) => files.has(path),
      readFile: (path) => files.get(path) ?? "",
      mkdir: () => {},
      writeFile: (path, content) => writes.set(path, content),
      stdout: (message) => stdout.push(message),
      git: (args) => {
        if (args[0] === "show") return baseGraph;
        if (args[0] === "diff") return "packages/users/src/UsersController.ts\n";
        if (args[0] === "rev-parse") return "abc123\n";
        throw new Error(`Unexpected git command: ${args.join(" ")}`);
      },
    });

    expect(exitCode).toBe(0);
    expect(stdout).toEqual([
      "Wrote changed test plan artifact to /workspace/ci-reports/changed-test-plan/plan.json.",
    ]);
    expect(
      JSON.parse(writes.get("/workspace/ci-reports/changed-test-plan/plan.json") ?? "{}"),
    ).toMatchObject({
      base: "origin/trunk",
      head: "abc123",
      changedContracts: ["route:UsersController.create"],
      selectedTests: ["users.create.success"],
      fallbacks: [{ profile: "full" }],
      budget: { limitMs: 15 },
    });
  });

  it.each([
    { source: "the injected working directory", args: [], nested: false },
    { source: "--cwd <dir>", args: ["--cwd", "../selected/app"], nested: true },
    { source: "--cwd=<dir>", args: ["--cwd=../selected"], nested: false },
  ])(
    "uses one repository for artifacts and Git when selected by $source",
    async ({ args, nested }) => {
      const root = mkdtempSync(join(tmpdir(), "opencode-test-plan-cwd-"));
      try {
        const env: NodeJS.ProcessEnv = { ...process.env };
        const gitLocalVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], {
          encoding: "utf8",
        });
        for (const name of gitLocalVariables.trim().split(/\s+/)) delete env[name];
        env.GIT_CONFIG_GLOBAL = devNull;
        env.GIT_CONFIG_NOSYSTEM = "1";
        const other = join(root, "other");
        const selected = join(root, "selected");
        const directory = nested ? join(selected, "app") : selected;
        commitPlanFixture(other, other, "other.config", "POST /users", env);
        const head = commitPlanFixture(selected, directory, "selected.config", "GET /users", env);
        const stderr: string[] = [];

        const result = await runCroco(
          ["test", "plan", "--changed", "HEAD^", "--out", "plan.json", ...args],
          {
            cwd: args.length === 0 ? selected : other,
            env: { ...env, GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other },
            stderr: (message) => stderr.push(message),
            stdout: () => {},
          },
        );

        expect({ ...result, stderr }).toEqual({ exitCode: 0, stderr: [] });
        expect(JSON.parse(readFileSync(join(directory, "plan.json"), "utf8"))).toMatchObject({
          head,
          changedContracts: ["route:UsersController.create"],
          fallbacks: [
            {
              paths: [
                nested ? "app/executable-assurance.graph.json" : "executable-assurance.graph.json",
                "selected.config",
              ],
            },
          ],
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("falls back to the full profile when graph history is unavailable", () => {
    const stdout: string[] = [];
    const exitCode = runTestPlan(["--changed", "origin/trunk"], {
      cwd: "/workspace",
      exists: () => false,
      stdout: (message) => stdout.push(message),
      git: (args) => {
        if (args[0] === "show") {
          throw new Error(
            "fatal: path 'executable-assurance.graph.json' does not exist in 'origin/trunk'",
          );
        }
        if (args[0] === "diff") return "unknown.config\n";
        return "abc123\n";
      },
    });

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout[0] ?? "{}")).toMatchObject({
      commands: [["pnpm", "test"]],
      fallbacks: expect.arrayContaining([expect.objectContaining({ profile: "full" })]),
    });
  });

  it.each([
    ["an invalid revision", new Error("fatal: invalid object name 'missing-revision'")],
    ["a Git execution failure", new Error("spawn git EACCES")],
  ])("reports %s instead of treating the base graph as missing", (_label, gitError) => {
    expect(() =>
      runTestPlan(["--changed", "missing-revision"], {
        cwd: "/workspace",
        exists: () => false,
        git: (args) => {
          if (args[0] === "show") throw gitError;
          return "";
        },
      }),
    ).toThrow(/CROCO_CHANGED_TEST_PLAN_INVALID: Unable to read base assurance graph/);
  });

  it.each([
    ["malformed JSON", "{"],
    ["an invalid schema", "{}"],
  ])("reports a base graph with %s", (_label, baseGraph) => {
    expect(() =>
      runTestPlan(["--changed", "origin/trunk"], {
        cwd: "/workspace",
        exists: () => false,
        git: (args) => {
          if (args[0] === "show") return baseGraph;
          return "";
        },
      }),
    ).toThrow(ChangedTestPlanProblem);
  });

  it("preserves a malformed base graph parse failure as the problem cause", () => {
    try {
      runTestPlan(["--changed", "origin/trunk"], {
        cwd: "/workspace",
        exists: () => false,
        git: () => "{",
      });
      throw new Error("Expected changed-test planning to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ChangedTestPlanProblem);
      expect((error as ChangedTestPlanProblem).cause).toBeInstanceOf(SyntaxError);
    }
  });

  it("preserves the Git failure as the changed-test problem cause", () => {
    const gitError = new Error("spawn git EACCES");

    expect(() =>
      runTestPlan(["--changed", "origin/trunk"], {
        cwd: "/workspace",
        exists: () => false,
        git: () => {
          throw gitError;
        },
      }),
    ).toThrow(
      expect.objectContaining({
        cause: gitError,
        code: "CROCO_CHANGED_TEST_PLAN_INVALID",
      }),
    );
  });

  it.each(["diff", "rev-parse"])(
    "reports a %s failure with the Git command and original cause",
    (failedCommand) => {
      const gitError = new Error(`${failedCommand} failed`);

      expect(() =>
        runTestPlan(["--changed", "origin/trunk"], {
          cwd: "/workspace",
          exists: () => false,
          git: (args) => {
            if (args[0] === "show") {
              throw new Error(
                "fatal: path 'executable-assurance.graph.json' does not exist in 'origin/trunk'",
              );
            }
            if (args[0] === failedCommand) throw gitError;
            return "abc123\n";
          },
        }),
      ).toThrow(
        expect.objectContaining({
          cause: gitError,
          message: expect.stringContaining(`git ${failedCommand}`),
        }),
      );
    },
  );

  it("keeps shadow mode advisory and rejects premature enforcement", () => {
    const baseGraph = serializeExecutableAssurance(graph("GET /users"));
    const headGraph = serializeExecutableAssurance(graph("POST /users"));
    const selected = serializeTestEvidence(
      createTestEvidenceBundle([testEvidence("users.create.success")]),
    );
    const full = serializeTestEvidence(
      createTestEvidenceBundle([testEvidence("users.create.success")]),
    );
    const files = new Map([
      ["/workspace/executable-assurance.graph.json", headGraph],
      ["/workspace/ci-reports/test-evidence/bundle.json", selected],
      ["/workspace/full.json", full],
    ]);

    expect(() =>
      runTestPlan(
        [
          "--changed",
          "origin/trunk",
          "--full-evidence",
          "full.json",
          "--observation-window",
          "2",
          "--enforce",
        ],
        {
          cwd: "/workspace",
          exists: (path) => files.has(path),
          readFile: (path) => files.get(path) ?? "",
          mkdir: () => {},
          writeFile: () => {},
          stdout: () => {},
          git: (args) => {
            if (args[0] === "show") return baseGraph;
            if (args[0] === "diff") return "packages/users/src/UsersController.ts\n";
            return "abc123\n";
          },
        },
      ),
    ).toThrow("Enforcement requires 2 observed run(s)");
  });

  it("rejects an invalid persisted baseline before updating it", () => {
    const baseGraph = serializeExecutableAssurance(graph("GET /users"));
    const full = serializeTestEvidence(
      createTestEvidenceBundle([testEvidence("users.create.success")]),
    );
    const files = new Map([
      ["/workspace/full.json", full],
      ["/workspace/baseline.json", JSON.stringify({ observedRuns: "1", runs: [] })],
    ]);

    expect(() =>
      runTestPlan(
        [
          "--changed",
          "origin/trunk",
          "--full-evidence",
          "full.json",
          "--baseline",
          "baseline.json",
        ],
        {
          cwd: "/workspace",
          exists: (path) => files.has(path),
          readFile: (path) => files.get(path) ?? "",
          stdout: () => {},
          git: (args) => {
            if (args[0] === "show") return baseGraph;
            if (args[0] === "diff") return "packages/users/src/UsersController.ts\n";
            return "abc123\n";
          },
        },
      ),
    ).toThrow(/CROCO_CHANGED_TEST_PLAN_INVALID: Invalid changed-test baseline/);
  });

  it("writes incomplete full-suite evidence and rejects enforcement when a test was skipped", () => {
    const full = serializeTestEvidence(
      createTestEvidenceBundle([
        testEvidence("croco.changed-test-full-suite-status"),
        testEvidence("users.create.success", "skipped"),
      ]),
    );
    const writes = new Map<string, string>();

    expect(() =>
      runTestPlan(
        [
          "--changed",
          "origin/trunk",
          "--full-evidence",
          "full.json",
          "--baseline-out=baseline.json",
          "--observation-window",
          "1",
          "--enforce",
        ],
        {
          cwd: "/workspace",
          exists: (path) => path === "/workspace/full.json",
          readFile: () => full,
          mkdir: () => {},
          writeFile: (path, content) => writes.set(path, content),
          stdout: () => {},
          git: (args) => {
            if (args[0] === "show") {
              throw new Error(
                "fatal: path 'executable-assurance.graph.json' does not exist in 'origin/trunk'",
              );
            }
            if (args[0] === "diff") return "";
            return "abc123\n";
          },
        },
      ),
    ).toThrow("only 0 are recorded");
    expect(JSON.parse(writes.get("/workspace/baseline.json") ?? "{}")).toMatchObject({
      eligibleForEnforcement: false,
      observedRuns: 0,
      runs: [{ complete: false, fullTests: 0 }],
    });
  });

  it.each([
    "C:\\outside\\graph.json",
    "C:outside\\graph.json",
    "..\\outside\\graph.json",
    "\\\\server\\graph.json",
  ])("rejects unsafe Windows graph path %s", (graphPath) => {
    expect(() =>
      runTestPlan(["--changed", "origin/trunk", "--graph", graphPath], {
        cwd: "/workspace",
        exists: () => false,
      }),
    ).toThrow(/--graph must be a repository-relative path/);
  });

  it("requires the explicit changed base", () => {
    expect(parseTestPlanArgs([])).toEqual({
      kind: "invalid",
      message: "Missing base revision. Pass --changed <base>.",
    });
  });

  it("preserves single-hyphen values and the first supplied value", () => {
    expect(
      parseTestPlanArgs([
        "--changed",
        "HEAD",
        "--out",
        "-plan.json",
        "--out=other.json",
        "--budget-ms",
        "-0",
        "--budget-ms=2",
      ]),
    ).toMatchObject({ kind: "run", options: { out: "-plan.json", budgetMs: -0 } });
  });
});

function commitPlanFixture(
  repo: string,
  directory: string,
  changedPath: string,
  baseRoute: string,
  env: NodeJS.ProcessEnv,
): string {
  mkdirSync(directory, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", env });
  git("init", "--quiet", "--template=");
  git("config", "diff.relative", "true");
  const graphPath = join(directory, "executable-assurance.graph.json");
  const commit = (message: string) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--quiet",
      "--no-gpg-sign",
      "-m",
      message,
    );
  };
  writeFileSync(graphPath, serializeExecutableAssurance(graph(baseRoute)));
  commit("base");
  writeFileSync(graphPath, serializeExecutableAssurance(graph("POST /users")));
  writeFileSync(join(repo, changedPath), "true\n");
  commit("head");
  return git("rev-parse", "HEAD").trim();
}

function graph(label: string) {
  return createExecutableAssuranceGraph({
    projectMap: {
      version: "croco.project-map.manifest.v1",
      routeGraph: {
        routes: [
          {
            id: "UsersController.create",
            method: label.startsWith("GET") ? "GET" : "POST",
            path: "/users",
            source: { path: "src/UsersController.ts", line: 10 },
          },
        ],
      },
      problems: { responses: [] },
    },
  });
}

function testEvidence(id: string, outcome: "passed" | "skipped" = "passed") {
  return createTestEvidenceRecord({
    id,
    runner: "vitest",
    intent: { contractIds: ["route:UsersController.create"], description: id },
    observed: {
      contractIds: ["route:UsersController.create#response"],
      routeIds: ["UsersController.create"],
    },
    fidelity: {
      boot: "application",
      dependency: "local-real",
      isolation: "commit",
      runtime: "node",
      validation: "production",
    },
    replay: { command: `pnpm vitest run -t "${id}"` },
    attempts: [{ attempt: 1, outcome }],
    resources: { leaks: [], status: "clean" },
  });
}
