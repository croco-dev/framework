import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PolicyTable, RuntimeCapabilityName } from "@croco/framework-context";
import { describe, expect, it, vi } from "vitest";
import { runRuntimePolicyCheck } from "../commands/runtimePolicy.js";
import { runCroco } from "../index.js";

describe("runtimePolicyCheck", () => {
  it.each([
    { args: ["policy.json"], fileName: "policy.json" },
    { args: ["--manifest=policy.json"], fileName: "policy.json" },
    { args: ["--manifest=-policy.json"], fileName: "-policy.json" },
    { args: ["--manifest", "-policy.json"], fileName: "-policy.json" },
    { args: ["--", "policy.json"], fileName: "policy.json" },
  ])("uses the inline target override with manifest argument $args", async ({ args, fileName }) => {
    const cwd = mkdtempSync(join(tmpdir(), "croco-cli-runtime-policy-"));
    const stdout: string[] = [];
    const stderr: string[] = [];

    try {
      writeFileSync(
        join(cwd, fileName),
        JSON.stringify({ runtime: { platform: "node" }, table: createPolicyTable(["nodeApi"]) }),
      );
      const result = await runCroco(
        ["runtime-policy", "check", "--target=cloudflare-workers", "--json", ...args],
        {
          cwd,
          stdout: (message) => stdout.push(message),
          stderr: (message) => stderr.push(message),
        },
      );

      expect(result).toEqual({ exitCode: 1 });
      expect(stderr).toEqual([]);
      expect(JSON.parse(stdout[0] ?? "{}")).toMatchObject({
        status: "fail",
        target: "cloudflare-workers",
        diagnostics: [
          { code: "framework-context/policy-capability-unavailable", capability: "nodeApi" },
        ],
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    { args: ["policy.json", "--platform", "cloudflare-workers"], diagnostic: "--platform" },
    { args: ["policy.json", "--target", "node", "--jsno"], diagnostic: "--jsno" },
    { args: ["policy.json", "-x"], diagnostic: "-x" },
    { args: ["policy.json", "--target="], diagnostic: "--target" },
    { args: ["policy.json", "--target", "--json"], diagnostic: "--target" },
    { args: ["policy.json", "--target", "-x"], diagnostic: "-x" },
    { args: ["policy.json", "--target=worker"], diagnostic: "worker" },
    {
      args: ["policy.json", "--target", "node", "--target=cloudflare-workers"],
      diagnostic: "--target",
    },
    { args: ["--manifest", "policy.json", "--manifest=other.json"], diagnostic: "--manifest" },
    { args: ["policy.json", "--json=false"], diagnostic: "--json" },
    { args: ["--manifest", "policy.json", "other.json"], diagnostic: "other.json" },
    { args: ["policy.json", "--", "--target=node"], diagnostic: "Unexpected positional argument" },
  ])("rejects $args before reading a manifest", async ({ args, diagnostic }) => {
    const readFile = vi.fn(() => JSON.stringify({ runtime: { platform: "node" }, plans: [] }));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runRuntimePolicyCheck(args, {
      io: {
        readFile,
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      },
    });

    expect(exitCode).toBe(1);
    expect(readFile).not.toHaveBeenCalled();
    expect(stderr).toEqual([expect.stringContaining(diagnostic)]);
    expect(stdout[0]).toContain("Usage: croco runtime-policy check");
  });

  it("fails a Cloudflare Workers manifest that requires nodeApi", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runRuntimePolicyCheck(
      ["--manifest", "policy.json", "--target", "cloudflare-workers"],
      {
        io: {
          cwd: "/workspace/app",
          readFile: () => JSON.stringify({ table: createPolicyTable(["nodeApi"]) }),
          stdout: (message) => stdout.push(message),
          stderr: (message) => stderr.push(message),
        },
      },
    );

    expect(exitCode).toBe(1);
    expect(stderr).toEqual([]);
    expect(stdout).toEqual([
      "ERROR framework-context/policy-capability-unavailable route 'WorkersController#create': Policy 'retry' for route 'WorkersController#create' requires runtime capability 'nodeApi'. Target runtime 'cloudflare-workers' does not provide it.",
      "Runtime policy check failed with 1 error(s).",
    ]);
  });

  it("prints a JSON failure report for a Lambda manifest that requires shutdown", async () => {
    const stdout: string[] = [];

    const exitCode = await runRuntimePolicyCheck(["policy.json", "--json"], {
      io: {
        cwd: "/workspace/app",
        readFile: () =>
          JSON.stringify({
            runtime: { platform: "lambda" },
            table: createPolicyTable(["shutdown"]),
          }),
        stdout: (message) => stdout.push(message),
      },
    });

    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout[0] ?? "{}")).toMatchObject({
      status: "fail",
      target: "lambda",
      planCount: 1,
      diagnostics: [
        {
          code: "framework-context/policy-capability-unavailable",
          targetRuntime: "lambda",
          capability: "shutdown",
        },
      ],
    });
  });

  it("passes when the target runtime supports all required capabilities", async () => {
    const stdout: string[] = [];

    const exitCode = await runRuntimePolicyCheck(
      ["--manifest", "policy.json", "--target", "lambda"],
      {
        io: {
          cwd: "/workspace/app",
          readFile: () => JSON.stringify({ table: createPolicyTable(["flush", "waitUntil"]) }),
          stdout: (message) => stdout.push(message),
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["Runtime policy check passed for 1 plan(s) against target 'lambda'."]);
  });

  it("reports invalid manifest JSON with a stable diagnostic message", async () => {
    const stderr: string[] = [];

    const exitCode = await runRuntimePolicyCheck(["--manifest", "policy.json"], {
      io: {
        cwd: "/workspace/app",
        readFile: () => "{invalid",
        stderr: (message) => stderr.push(message),
      },
    });

    expect(exitCode).toBe(1);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain("Unable to read JSON '/workspace/app/policy.json':");
  });
});

function createPolicyTable(requiredCapabilities: readonly RuntimeCapabilityName[]): PolicyTable {
  const target = {
    kind: "route",
    id: "WorkersController",
    operation: "create",
  } as const;

  return {
    plans: [
      {
        target,
        executionOrder: ["retry"],
        failurePropagation: [{ kind: "retry", failurePropagation: "retryable-operation-error" }],
        entries: [
          {
            target,
            policy: { kind: "retry", maxAttempts: 3 },
            order: 30,
            requiredCapabilities,
            failurePropagation: "retryable-operation-error",
          },
        ],
      },
    ],
  };
}
