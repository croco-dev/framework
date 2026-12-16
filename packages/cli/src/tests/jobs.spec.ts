import {
  type CreateExecutionParams,
  createExecutionJobsOperations,
  type Execution,
  type ExecutionLogEntry,
  type ExecutionLogStore,
  ExecutionManagerImpl,
  ExecutionProblems,
  type ExecutionStore,
  type ListExecutionsOptions,
} from "@croco/execution-core";
import { Problem } from "@croco/problems-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobsCommandClient, JobsStatusFetch } from "../commands/jobs.js";
import {
  formatJobDetails,
  formatJobLogs,
  formatJobsListReport,
  getJobExitCode,
  getJobsListExitCode,
  jobs,
  runJobsCancel,
  runJobsList,
  runJobsLogs,
  runJobsReplay,
  runJobsShow,
} from "../commands/jobs.js";
import { runCroco } from "../commands/root.js";
import { CLI_DIAGNOSTIC_CODES, CLI_LEGACY_DIAGNOSTIC_CODES } from "../libs/diagnosticCodes.js";

class TestExecutionStore implements ExecutionStore, ExecutionLogStore {
  private readonly executions = new Map<string, Execution>();
  private idCounter = 0;

  async create(params: CreateExecutionParams): Promise<Execution> {
    const execution: Execution = {
      id: `exec-${++this.idCounter}`,
      type: params.type,
      status: "pending",
      payload: params.payload,
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 1,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      idempotencyKey: params.idempotencyKey,
      replayOf: params.replayOf,
      logs: params.logs,
      metadata: params.metadata,
      parentId: params.parentId,
      scheduledFor: params.scheduledFor,
      timeout: params.timeout,
    };

    this.executions.set(execution.id, execution);
    return execution;
  }

  async findById(id: string): Promise<Execution | null> {
    return this.executions.get(id) ?? null;
  }

  async findByIdempotencyKey(key: string): Promise<Execution | null> {
    return (
      [...this.executions.values()].find((execution) => execution.idempotencyKey === key) ?? null
    );
  }

  async update(id: string, data: Partial<Execution>): Promise<Execution> {
    const execution = this.executions.get(id);
    if (!execution) {
      throw new Error(`Execution with id '${id}' not found`);
    }

    const updated = { ...execution, ...data };
    this.executions.set(id, updated);
    return updated;
  }

  async mergeCheckpoint(id: string, key: string, value: unknown): Promise<Execution> {
    const execution = this.executions.get(id);
    if (!execution) {
      throw ExecutionProblems.notFound(`Execution with id '${id}' not found`);
    }
    return this.update(id, {
      checkpoints: { ...execution.checkpoints, [key]: value },
    });
  }

  async updateIfStatus(
    id: string,
    expectedStatus: Execution["status"],
    data: Partial<Execution>,
  ): Promise<Execution | null> {
    const execution = this.executions.get(id);
    return execution?.status === expectedStatus ? this.update(id, data) : null;
  }

  async listRunning(options: { afterId?: string; limit: number }): Promise<Execution[]> {
    return [...this.executions.values()]
      .filter(
        (execution) =>
          execution.status === "running" &&
          (options.afterId === undefined || execution.id > options.afterId),
      )
      .sort((left, right) => left.id.localeCompare(right.id))
      .slice(0, options.limit);
  }

  async appendLog(id: string, entry: ExecutionLogEntry): Promise<Execution> {
    const execution = await this.findById(id);
    if (!execution) {
      throw new Error(`Execution with id '${id}' not found`);
    }

    return this.update(id, {
      logs: [...(execution.logs ?? []), entry],
    });
  }

  async list(options: ListExecutionsOptions = {}): Promise<Execution[]> {
    let executions = [...this.executions.values()];
    if (options.status) {
      executions = executions.filter((execution) => execution.status === options.status);
    }
    if (options.type) {
      executions = executions.filter((execution) => execution.type === options.type);
    }

    const offset = options.offset ?? 0;
    return executions.slice(offset, options.limit ? offset + options.limit : undefined);
  }

  async delete(id: string): Promise<void> {
    this.executions.delete(id);
  }
}

describe("jobs command", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("registers Jobs v1 subcommands", () => {
    expect(Object.keys(jobs.subCommands ?? {})).toEqual([
      "list",
      "show",
      "logs",
      "cancel",
      "replay",
    ]);
  });

  it("lists, shows, logs, cancels, and replays jobs against ExecutionManagerImpl", async () => {
    const manager = new ExecutionManagerImpl(new TestExecutionStore());
    const healthy = await manager.create({
      type: "workflow",
      metadata: { workflowName: "onboarding.flow" },
    });
    await manager.start(healthy.id);
    await manager.complete(healthy.id);

    const failed = await manager.create({
      type: "billing-sync",
      payload: { tenantId: "tenant_1" },
      maxAttempts: 1,
    });
    await manager.start(failed.id);
    await manager.recordLog(failed.id, { message: "Billing sync failed" });
    await manager.fail(failed.id, {
      message: "provider unavailable",
      retryable: true,
    });

    const running = await manager.create({ type: "usage-rollup" });
    await manager.start(running.id);

    const operations = createExecutionJobsOperations(manager);
    const client: JobsCommandClient = {
      list: (options) => operations.list(options as ListExecutionsOptions),
      show: operations.show,
      logs: operations.logs,
      cancel: operations.cancel,
      replay: operations.replay,
    };
    const report = await runJobsList("", { client }, { type: "billing-sync" });
    const shown = await runJobsShow(failed.id, "", { client });
    const logs = await runJobsLogs(failed.id, "", { client });
    const cancelled = await runJobsCancel(running.id, "", { client }, { reason: "operator stop" });
    const replayed = await runJobsReplay(
      failed.id,
      "",
      { client },
      { reason: "provider restored" },
    );

    expect(report.summary).toBe("attention");
    expect(report.jobs).toEqual([
      expect.objectContaining({
        id: failed.id,
        failurePolicy: expect.objectContaining({
          state: "retry_exhausted",
          needsAttention: true,
        }),
      }),
    ]);
    expect(formatJobsListReport(report)).toContain("Croco jobs: attention");
    expect(getJobsListExitCode(report)).toBe(1);
    expect(shown.payload).toEqual({ tenantId: "tenant_1" });
    expect(formatJobDetails(shown)).toContain("policy=retry_exhausted");
    expect(getJobExitCode(shown)).toBe(1);
    expect(logs).toEqual([
      expect.objectContaining({
        message: "Billing sync failed",
        level: "info",
      }),
    ]);
    expect(formatJobLogs(logs)).toContain("INFO Billing sync failed");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.failurePolicy.needsAttention).toBe(false);
    expect(replayed.status).toBe("pending");
    expect(replayed.replayOf).toBe(failed.id);
  });

  it("calls the conventional HTTP jobs endpoints", async () => {
    const calls: FetchCall[] = [];
    const fetchJobs: JobsStatusFetch = async (input, init) => {
      calls.push({ input, init });

      if (input.endsWith("/jobs?status=failed&replayOf=exec-1&limit=10")) {
        return Response.json({
          summary: "attention",
          generatedAt: "2026-01-01T00:00:00.000Z",
          total: 1,
          attentionCount: 1,
          jobs: [],
        });
      }
      if (input.endsWith("/jobs/exec-1")) {
        return Response.json(createHttpJob("exec-1"));
      }
      if (input.endsWith("/jobs/exec-1/logs")) {
        return Response.json([
          {
            timestamp: "2026-01-01T00:00:00.000Z",
            level: "info",
            message: "started",
          },
        ]);
      }
      if (input.endsWith("/jobs/exec-1/cancel")) {
        return Response.json(createHttpJob("exec-1", "cancelled"));
      }
      if (input.endsWith("/jobs/exec-1/replay")) {
        return Response.json(createHttpJob("exec-2", "pending"));
      }

      return Response.json({ detail: "not found" }, { status: 404 });
    };

    await expect(
      runJobsList(
        "https://api.example.test/ops",
        {
          fetch: fetchJobs,
          token: "secret",
        },
        {
          status: "failed",
          replayOf: "exec-1",
          limit: 10,
        },
      ),
    ).resolves.toMatchObject({
      summary: "attention",
    });
    await expect(
      runJobsShow("exec-1", "https://api.example.test/ops", {
        fetch: fetchJobs,
      }),
    ).resolves.toMatchObject({
      id: "exec-1",
    });
    await expect(
      runJobsLogs("exec-1", "https://api.example.test/ops", {
        fetch: fetchJobs,
      }),
    ).resolves.toHaveLength(1);
    await expect(
      runJobsCancel(
        "exec-1",
        "https://api.example.test/ops",
        { fetch: fetchJobs },
        { reason: "stop" },
      ),
    ).resolves.toMatchObject({
      status: "cancelled",
    });
    await expect(
      runJobsReplay(
        "exec-1",
        "https://api.example.test/ops",
        { fetch: fetchJobs },
        { reason: "retry" },
      ),
    ).resolves.toMatchObject({
      id: "exec-2",
    });

    expect(calls[0].input).toBe(
      "https://api.example.test/ops/jobs?status=failed&replayOf=exec-1&limit=10",
    );
    expect(new Headers(calls[0].init?.headers).get("X-Diagnostics-Token")).toBe("secret");
    expect(calls[3].input).toBe("https://api.example.test/ops/jobs/exec-1/cancel");
    expect(calls[3].init?.method).toBe("POST");
    expect(calls[3].init?.body).toBe(JSON.stringify({ reason: "stop" }));
    expect(calls[4].input).toBe("https://api.example.test/ops/jobs/exec-1/replay");
    expect(calls[4].init?.method).toBe("POST");
  });

  it("surfaces invalid targets and HTTP failures as Problem details", async () => {
    await expect(runJobsList("not-a-url")).rejects.toMatchObject({
      code: CLI_DIAGNOSTIC_CODES.jobsInvalidTargetUrl,
      extensions: {
        legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.jobsInvalidTargetUrl,
      },
      status: 400,
    });

    await expect(
      runJobsShow("missing", "https://api.example.test", {
        fetch: async () => Response.json({ detail: "missing job" }, { status: 404 }),
      }),
    ).rejects.toMatchObject({
      code: CLI_DIAGNOSTIC_CODES.jobsEndpointNotFound,
      extensions: {
        legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.jobsEndpointNotFound,
      },
      status: 404,
    });

    await expect(
      runJobsShow("unavailable", "https://api.example.test", {
        fetch: async () => Response.json({ detail: "jobs unavailable" }, { status: 503 }),
      }),
    ).rejects.toMatchObject({
      code: CLI_DIAGNOSTIC_CODES.jobsHttpError,
      extensions: {
        legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.jobsHttpError,
      },
      status: 409,
    });
  });

  describe("jobs list limit", () => {
    const list = ["jobs", "list", "--url", "https://api.example.test"];

    it.each([
      ["--limit"],
      ["--limit", "--json"],
      ["--limit", ""],
      ["--limit="],
      ["--limit=", "5"],
      ["--limit", "-1"],
      ["--limit", "0"],
      ["--limit", "1e2"],
      ["--limit", "9007199254740993"],
    ])("rejects invalid limit arguments before sending a request (case %#)", async (...args) => {
      const fetchJobs = vi.fn<JobsStatusFetch>(async () =>
        Response.json({
          summary: "healthy",
          generatedAt: "2026-01-01T00:00:00.000Z",
          total: 0,
          attentionCount: 0,
          jobs: [],
        }),
      );
      vi.stubGlobal("fetch", fetchJobs);
      const stdout = vi.fn();
      const stderr = vi.fn();
      const result = await runCroco([...list, ...args], { stdout, stderr });
      expect(result.exitCode).toBe(1);
      expect(fetchJobs).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("InvalidJobsNumberProblem: Invalid limit:"),
      );
    });

    it.each([
      { args: [], query: "" },
      { args: ["--limit", "1", "--offset", "0"], query: "?limit=1&offset=0" },
      { args: ["--limit=5"], query: "?limit=5" },
      { args: ["--limit=5", "--", "--limit="], query: "?limit=5" },
    ])("preserves the request and failed job exit status for $args", async ({ args, query }) => {
      const manager = new ExecutionManagerImpl(new TestExecutionStore());
      const job = await manager.create({ type: "workflow" });
      await manager.start(job.id);
      await manager.fail(job.id, { message: "sync failed", retryable: false });
      const report = await createExecutionJobsOperations(manager).list();
      const fetchJobs = vi.fn<JobsStatusFetch>(async () => Response.json(report));
      vi.stubGlobal("fetch", fetchJobs);
      const stdout = vi.fn();
      const result = await runCroco([...list, "--json", ...args], { stdout, stderr: vi.fn() });
      expect(fetchJobs.mock.calls[0]?.[0]).toBe(`https://api.example.test/jobs${query}`);
      expect(stdout).toHaveBeenCalledWith(expect.stringContaining(job.id));
      expect(result.exitCode).toBe(1);
    });
  });

  describe("HTTP response contract", () => {
    const invalidCode = "CROCO_CLI_JOBS_007";
    const validReport = () => ({
      summary: "healthy",
      generatedAt: "2026-01-01T00:00:00.000Z",
      total: 1,
      attentionCount: 0,
      jobs: [createHttpJob("exec-1")],
    });

    it("returns success for a healthy report with a positive limit", async () => {
      const fetchJobs = vi.fn<JobsStatusFetch>(async () => Response.json(validReport()));
      vi.stubGlobal("fetch", fetchJobs);
      const stdout = vi.fn();
      const stderr = vi.fn();
      const result = await runCroco(
        ["jobs", "list", "--url", "https://api.example.test", "--limit", "5", "--json"],
        { stdout, stderr },
      );
      expect(fetchJobs.mock.calls[0]?.[0]).toBe("https://api.example.test/jobs?limit=5");
      expect(JSON.parse(stdout.mock.calls[0]?.[0])).toMatchObject({ summary: "healthy", total: 1 });
      expect(stderr).not.toHaveBeenCalled();
      expect(result.exitCode).toBe(0);
    });

    it.each([
      ["missing fields", { summary: "healthy" }],
      ["invalid summary", { ...validReport(), summary: "ok" }],
      ["wrong counter type", { ...validReport(), total: "1" }],
      ["negative counter", { ...validReport(), attentionCount: -1 }],
      ["invalid timestamp", { ...validReport(), generatedAt: false }],
      ["missing job fields", { ...validReport(), jobs: [{ id: "exec-1" }] }],
      [
        "invalid policy",
        {
          ...validReport(),
          jobs: [{ ...createHttpJob("exec-1"), failurePolicy: { needsAttention: false } }],
        },
      ],
      [
        "wrong boolean",
        {
          ...validReport(),
          jobs: [
            {
              ...createHttpJob("exec-1"),
              failurePolicy: { ...createHttpJob("exec-1").failurePolicy, needsAttention: "false" },
            },
          ],
        },
      ],
    ])("rejects a list with %s", async (_name, body) => {
      await expect(
        runJobsList("https://api.example.test", {
          fetch: async () => Response.json(body),
        }),
      ).rejects.toMatchObject({ code: invalidCode, status: 500 });
    });

    it.each([
      ["show", runJobsShow],
      ["cancel", runJobsCancel],
      ["replay", runJobsReplay],
    ] as const)(
      "validates %s details including optional structured fields and logs",
      async (_name, run) => {
        for (const body of [
          { ...createHttpJob("exec-1"), logs: undefined },
          { ...createHttpJob("exec-1"), metadata: [] },
          { ...createHttpJob("exec-1"), checkpoints: "bad" },
          { ...createHttpJob("exec-1"), workflowName: 42 },
          { ...createHttpJob("exec-1"), logs: [{ timestamp: "now", level: "info" }] },
        ]) {
          await expect(
            run("exec-1", "https://api.example.test", {
              fetch: async () => Response.json(body),
            }),
          ).rejects.toMatchObject({ code: invalidCode });
        }
      },
    );

    it.each(
      [
        { logs: [] },
        [null],
        [{ timestamp: 5, level: "info", message: "started" }],
        [{ timestamp: "2026-01-01T00:00:00.000Z", level: "info", message: "started", data: [] }],
      ].map((body) => ({ body })),
    )("rejects malformed logs $body", async ({ body }) => {
      await expect(
        runJobsLogs("exec-1", "https://api.example.test", {
          fetch: async () => Response.json(body),
        }),
      ).rejects.toMatchObject({ code: invalidCode });
    });

    it.each(["<html>credential-marker</html>", "", '{"summary":"healthy",', "null"])(
      "rejects an invalid success body without exposing it: %j",
      async (body) => {
        const result = runJobsList("https://api.example.test", {
          fetch: async () => new Response(body),
          token: "token-marker",
        });
        await expect(result).rejects.toMatchObject({ code: invalidCode });
        try {
          await result;
        } catch (error) {
          expect(error).toBeInstanceOf(Problem);
          expect(JSON.stringify(error)).not.toContain("credential-marker");
          expect(JSON.stringify(error)).not.toContain("token-marker");
        }
      },
    );

    it("rejects a failed success-body read without exposing the thrown error", async () => {
      await expect(
        runJobsList("https://api.example.test", {
          fetch: async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error("private-stream-marker"));
                },
              }),
            ),
        }),
      ).rejects.toMatchObject({
        code: invalidCode,
        detail: expect.not.stringContaining("private-stream-marker"),
      });
    });

    it.each([
      "<html>private-error-marker</html>",
      JSON.stringify({ credential: "private-error-marker" }),
    ])("does not echo an unrecognized HTTP error body", async (body) => {
      const result = runJobsList("https://api.example.test", {
        fetch: async () => new Response(body, { status: 503 }),
      });
      await expect(result).rejects.toMatchObject({
        code: CLI_DIAGNOSTIC_CODES.jobsHttpError,
        detail: expect.not.stringContaining("private-error-marker"),
      });
    });

    it("accepts serialized reports from the actual backend operations", async () => {
      const manager = new ExecutionManagerImpl(new TestExecutionStore());
      const operations = createExecutionJobsOperations(manager);
      const job = await manager.create({ type: "workflow" });
      const healthy = await runJobsList("https://api.example.test", {
        fetch: async () => Response.json(await operations.list()),
      });
      expect(getJobsListExitCode(healthy)).toBe(0);
      await manager.start(job.id);
      await manager.fail(job.id, { message: "retry exhausted", retryable: true });
      const attention = await runJobsList("https://api.example.test", {
        fetch: async () => Response.json(await operations.list()),
      });
      expect(attention.attentionCount).toBe(1);
      expect(getJobsListExitCode(attention)).toBe(1);
      const details = await runJobsShow(job.id, "https://api.example.test", {
        fetch: async () => Response.json(await operations.show(job.id)),
      });
      expect(getJobExitCode(details)).toBe(1);
    });

    it.each([false, true])(
      "returns the same failed command result in JSON mode %s",
      async (json) => {
        vi.stubGlobal("fetch", async () =>
          Response.json({ summary: "healthy", credential: "private-marker" }),
        );
        const stdout: string[] = [];
        const stderr: string[] = [];
        const result = await runCroco(
          ["jobs", "list", "--url", "https://api.example.test", ...(json ? ["--json"] : [])],
          {
            stdout: (message) => stdout.push(message),
            stderr: (message) => stderr.push(message),
          },
        );
        expect(result.exitCode).toBe(1);
        expect(stdout).toEqual([]);
        expect(stderr).toHaveLength(1);
        expect(stderr[0]).toContain(invalidCode);
        expect(stderr[0]).not.toContain("private-marker");
      },
    );
  });

  describe.each([
    { command: "show", run: runJobsShow, suffix: "" },
    { command: "logs", run: runJobsLogs, suffix: "/logs" },
    { command: "cancel", run: runJobsCancel, suffix: "/cancel" },
    { command: "replay", run: runJobsReplay, suffix: "/replay" },
  ])("$command job ID boundary", ({ command, run, suffix }) => {
    it.each(["", ".", ".."])("rejects unsafe ID %j before authenticated fetch", async (id) => {
      const fetchJobs = vi.fn<JobsStatusFetch>(async () =>
        Response.json(command === "logs" ? [] : createHttpJob(id)),
      );

      const result = run(id, "https://api.example.test/ops", {
        fetch: fetchJobs,
        token: "secret",
      });

      await expect(result).rejects.toBeInstanceOf(Problem);
      await expect(result).rejects.toMatchObject({
        code: CLI_DIAGNOSTIC_CODES.jobsInvalidId,
        status: 400,
        extensions: { legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.jobsInvalidId },
        detail: expect.stringContaining(command),
      });
      await expect(result).rejects.toMatchObject({
        detail: id === "" ? expect.stringMatching(/empty|""|''/i) : expect.stringContaining(id),
      });
      expect(fetchJobs).not.toHaveBeenCalled();
    });

    it.each(["", ".", ".."])(
      "rejects unsafe ID %j before calling an injected client",
      async (id) => {
        const dispatch = vi.fn(async () => {
          throw new Error("The invalid ID reached the injected client");
        });
        const client: JobsCommandClient = {
          list: dispatch,
          show: dispatch,
          logs: dispatch,
          cancel: dispatch,
          replay: dispatch,
        };

        await expect(run(id, "", { client })).rejects.toMatchObject({
          code: CLI_DIAGNOSTIC_CODES.jobsInvalidId,
          status: 400,
          extensions: { legacyCode: CLI_LEGACY_DIAGNOSTIC_CODES.jobsInvalidId },
          detail: expect.stringContaining(command),
        });
        expect(dispatch).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["exec-1", "exec-1"],
      ["a/b", "a%2Fb"],
      ["...", "..."],
      [".a", ".a"],
      ["%2e", "%252e"],
      ["%2e%2e", "%252e%252e"],
      ["../", "..%2F"],
      ["/", "%2F"],
      ["a?b#c", "a%3Fb%23c"],
    ])("preserves ID %j as one encoded path segment", async (id, encodedId) => {
      const fetchJobs = vi.fn<JobsStatusFetch>(async () =>
        Response.json(command === "logs" ? [] : createHttpJob(id)),
      );

      await run(id, "https://api.example.test/ops", { fetch: fetchJobs, token: "secret" });

      expect(fetchJobs).toHaveBeenCalledOnce();
      const [url, init] = fetchJobs.mock.calls[0];
      expect(url).toBe(`https://api.example.test/ops/jobs/${encodedId}${suffix}`);
      expect(new URL(url).pathname).toBe(`/ops/jobs/${encodedId}${suffix}`);
      expect(new Headers(init?.headers).get("X-Diagnostics-Token")).toBe("secret");
    });
  });
});

function createHttpJob(id: string, status = "completed") {
  return {
    id,
    type: "workflow",
    status,
    attempts: 1,
    maxAttempts: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    logCount: 0,
    logs: [],
    failurePolicy: {
      state: status === "cancelled" ? "cancelled" : "succeeded",
      needsAttention: false,
      retryable: false,
      replayable: false,
      recoveryAction: "none",
      reason: "ok",
    },
  };
}

type FetchCall = {
  readonly input: string;
  readonly init?: RequestInit;
};
