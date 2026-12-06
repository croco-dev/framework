import { Problem, ProblemCategory, ProblemFactory } from "@croco/problems-core";
import { describe, expect, it } from "vitest";

import {
  createScenarioRuntime,
  duplicateDelivery,
  failExporter,
  interruptProcess,
  loseResponse,
  replayScenarioRuntime,
  retryableFailure,
  SCENARIO_REPORT_SCHEMA_VERSION,
  ScenarioContractProblem,
  serializeScenarioReport,
  terminalFailure,
  timeout,
} from "../index";

describe("ScenarioRuntime", () => {
  it("preserves idempotency across commit success, response loss, and retry", async () => {
    const committed = new Map<string, string>();
    const events: string[] = [];
    const scenario = createScenarioRuntime({
      scenarioId: "checkout-response-loss",
      seed: "checkout",
    })
      .at(
        "billing.checkout",
        "transaction",
        loseResponse(
          ProblemFactory.internalServerError(
            "billing/checkout-pending",
            "Checkout committed but its response was lost.",
          ),
        ),
      )
      .expectProblem("billing/checkout-pending")
      .expectEventOnce("subscription.activated")
      .expectEvidence("audit", "checkout.recovered")
      .expectEvidence("recovery", "retry.checkout");

    const checkout = async (): Promise<string> => {
      const existing = committed.get("checkout-1");
      if (existing) return existing;
      committed.set("checkout-1", "subscription-1");
      events.push("subscription.activated");
      scenario.recordEvidence("event", "subscription.activated");
      return "subscription-1";
    };

    const report = await scenario.run(async () => {
      await expect(
        scenario.execute("billing.checkout", "transaction", checkout),
      ).rejects.toMatchObject({
        code: "billing/checkout-pending",
      });
      const result = await scenario.execute("billing.checkout", "transaction", checkout);
      expect(result).toBe("subscription-1");
      scenario.recordEvidence("audit", "checkout.recovered");
      scenario.recordEvidence("recovery", "retry.checkout");
    });

    expect(committed.size).toBe(1);
    expect(events).toEqual(["subscription.activated"]);
    expect(report.schemaVersion).toBe(SCENARIO_REPORT_SCHEMA_VERSION);
    expect(report.replay).toMatchObject({
      scenarioId: "checkout-response-loss",
      seed: "checkout",
      virtualTime: "2026-01-01T00:00:00.000Z",
    });
  });

  it("models duplicate webhook delivery without duplicating the app side effect", async () => {
    const deliveries: string[] = [];
    const handled = new Set<string>();
    const scenario = createScenarioRuntime({ scenarioId: "duplicate-webhook" })
      .at("webhook.receive", "trigger", duplicateDelivery(2))
      .expectEvidence("audit", "webhook.delivery", 2)
      .expectEventOnce("subscription.activated");

    const report = await scenario.run(async () => {
      await scenario.execute("webhook.receive", "trigger", () => {
        deliveries.push("delivery-1");
        scenario.recordEvidence("audit", "webhook.delivery");
        if (!handled.has("delivery-1")) {
          handled.add("delivery-1");
          scenario.recordEvidence("event", "subscription.activated");
        }
      });
    });

    expect(deliveries).toHaveLength(2);
    expect(handled.size).toBe(1);
    expect(report.evidence.filter(({ kind }) => kind === "event")).toHaveLength(1);
  });

  it("composes every supported failure kind across Croco boundary names", async () => {
    const retryProblem = ProblemFactory.internalServerError("qstash/timeout", "QStash timed out.");
    const scenario = createScenarioRuntime({ scenarioId: "boundary-catalog", seed: "catalog" })
      .at("provider.call", "provider", terminalFailure(retryProblem))
      .at("retry.wait", "retry", retryableFailure(retryProblem))
      .at("task.publish", "task", timeout(retryProblem, "30s"))
      .at("event.publish", "event", interruptProcess(retryProblem))
      .at("telemetry.flush", "telemetry", failExporter(retryProblem))
      .expectProblem("qstash/timeout", 5)
      .expectTask("task.retry")
      .expectEvidence("diagnostic", "telemetry.flush.failed")
      .expectEvidence("telemetry", "scenario.failed");

    const report = await scenario.run(async () => {
      for (const [point, boundary] of [
        ["provider.call", "provider"],
        ["retry.wait", "retry"],
        ["task.publish", "task"],
        ["event.publish", "event"],
        ["telemetry.flush", "telemetry"],
      ] as const) {
        await expect(scenario.execute(point, boundary, () => undefined)).rejects.toMatchObject({
          code: "qstash/timeout",
        });
      }
      scenario.recordEvidence("task", "task.retry");
      scenario.recordEvidence("diagnostic", "telemetry.flush.failed");
      scenario.recordEvidence("telemetry", "scenario.failed");
    });

    expect(report.replay.virtualTime).toBe("2026-01-01T00:00:30.000Z");
    expect(report.replay.timeline.map(({ kind }) => kind)).toEqual([
      "terminal-failure",
      "retryable-failure",
      "timeout",
      "process-interruption",
      "exporter-failure",
    ]);
  });

  it("reports monotonic virtual time when two timed boundaries run concurrently", async () => {
    const problem = ProblemFactory.internalServerError("task/timeout", "Task timed out.");
    const scenario = createScenarioRuntime({
      scenarioId: "concurrent-boundary-timeouts",
      initialTime: "2026-01-01T00:00:00.000Z",
    })
      .at("task.long", "task", timeout(problem, 500))
      .at("task.short", "task", timeout(problem, 100))
      .expectProblem("task/timeout", 2);

    const report = await scenario.run(async () => {
      const results = await Promise.allSettled([
        scenario.execute("task.long", "task", () => undefined),
        scenario.execute("task.short", "task", () => undefined),
      ]);
      expect(results).toEqual([
        { status: "rejected", reason: problem },
        { status: "rejected", reason: problem },
      ]);
    });

    expect(report.replay.virtualTime).toBe("2026-01-01T00:00:00.500Z");
    expect(report.timeline.filter(({ kind }) => kind === "time")).toMatchObject([
      { name: "advance:500", at: "2026-01-01T00:00:00.500Z" },
      { name: "advance:100", at: "2026-01-01T00:00:00.500Z" },
    ]);
  });

  it("keeps a planned timeout available when a concurrent drain rejects the advance", async () => {
    const problem = ProblemFactory.internalServerError("task/timeout", "Task timed out.");
    const scenario = createScenarioRuntime({ scenarioId: "timeout-during-drain" })
      .at("task.publish", "task", timeout(problem, 100))
      .expectProblem("task/timeout");
    const clock = scenario.controls.clock;
    let ranOperation = false;
    const operation = () => {
      ranOperation = true;
    };

    const report = await scenario.run(async () => {
      const draining = clock.drain();
      try {
        await expect(scenario.execute("task.publish", "task", operation)).rejects.toMatchObject({
          code: "testing/test-clock-overlap",
        });
      } finally {
        await draining;
      }

      await expect(scenario.execute("task.publish", "task", operation)).rejects.toBe(problem);
    });

    expect(ranOperation).toBe(false);
    expect(report.replay.virtualTime).toBe("2026-01-01T00:00:00.100Z");
  });

  it("lets a timed lost-response operation finish an active drain before advancing", async () => {
    const problem = ProblemFactory.internalServerError("task/response-lost", "Response was lost.");
    const scenario = createScenarioRuntime({ scenarioId: "lost-response-after-drain" })
      .at("task.publish", "task", { ...loseResponse(problem), virtualTimeAdvance: 100 })
      .expectProblem(problem.code);
    let operations = 0;

    const report = await scenario.run(async () => {
      const draining = scenario.controls.clock.drain();
      try {
        await expect(
          scenario.execute("task.publish", "task", async () => {
            operations += 1;
            await draining;
          }),
        ).rejects.toBe(problem);
      } finally {
        await draining;
      }
    });

    expect(operations).toBe(1);
    expect(report.replay.virtualTime).toBe("2026-01-01T00:00:00.100Z");
  });

  it("resumes a timed lost-response injection without repeating its completed operation", async () => {
    const problem = ProblemFactory.internalServerError("task/response-lost", "Response was lost.");
    const nextProblem = ProblemFactory.internalServerError(
      "task/next-failure",
      "Another task failed.",
    );
    const scenario = createScenarioRuntime({ scenarioId: "lost-response-during-drain" })
      .at("task.publish", "task", { ...loseResponse(problem), virtualTimeAdvance: 100 })
      .at("task.next", "task", terminalFailure(nextProblem))
      .expectProblem(problem.code)
      .expectProblem(nextProblem.code);
    let operations = 0;
    let completeOperation = () => {};
    const operationGate = new Promise<void>((resolve) => {
      completeOperation = resolve;
    });
    let releaseDrain = () => {};
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const operation = async () => {
      operations += 1;
      await operationGate;
    };

    const report = await scenario.run(async () => {
      const clock = scenario.controls.clock;
      const executing = scenario.execute("task.publish", "task", operation);
      clock.schedule(() => drainGate, 0);
      const draining = clock.drain();
      try {
        completeOperation();
        await expect(executing).rejects.toMatchObject({ code: "testing/test-clock-overlap" });
      } finally {
        releaseDrain();
        await draining;
      }

      await expect(scenario.execute("task.next", "task", () => undefined)).rejects.toThrow(
        "before ordered failure point 'task.publish'",
      );
      await expect(scenario.execute("task.publish", "task", operation)).rejects.toBe(problem);
      await expect(scenario.execute("task.next", "task", () => undefined)).rejects.toBe(
        nextProblem,
      );
    });

    expect(operations).toBe(1);
    expect(report.replay.virtualTime).toBe("2026-01-01T00:00:00.100Z");
  });

  it("replays the same seed and failure timeline into an identical report", async () => {
    const original = createScenarioRuntime({ scenarioId: "replayable", seed: "stable-seed" }).at(
      "task.publish",
      "task",
      retryableFailure(
        ProblemFactory.businessRuleViolation("task/rejected", "retry later", {
          instance: "/tasks/task-1",
          extensions: { authorization: "Bearer secret-token", reason: "policy" },
        }),
      ),
    );
    const first = await original.run(async (runtime) => {
      await expect(runtime.execute("task.publish", "task", () => undefined)).rejects.toMatchObject({
        code: "task/rejected",
      });
    });
    const replay = replayScenarioRuntime(first.replay);
    const second = await replay.run(async (runtime) => {
      const replayFailure = runtime.execute("task.publish", "task", () => undefined);
      await expect(replayFailure).rejects.toBeInstanceOf(Problem);
      await expect(replayFailure).rejects.toMatchObject({
        category: ProblemCategory.BusinessRuleViolation,
        code: "task/rejected",
        extensions: { authorization: "[Redacted]", reason: "policy" },
        instance: "/tasks/task-1",
      });
    });

    expect(first.problems[0]).toMatchObject({
      instance: "/tasks/task-1",
      reason: "policy",
      status: 422,
      title: "Business Rule Violation",
    });
    expect(serializeScenarioReport(first)).not.toContain("secret-token");
    expect(second).toEqual(first);
    expect(serializeScenarioReport(second)).toBe(serializeScenarioReport(first));
  });

  it("canonicalizes timeout replay and records nested injected Problems once", async () => {
    const failure = ProblemFactory.internalServerError("provider/timeout", "Provider timed out.");
    const original = createScenarioRuntime({ scenarioId: "nested-timeout" })
      .at("provider.call", "provider", timeout(failure, "30s"))
      .expectProblem("provider/timeout");
    const first = await original.run((runtime) =>
      runtime.execute("transaction.commit", "transaction", () =>
        runtime.execute("provider.call", "provider", () => undefined),
      ),
    );
    const replay = replayScenarioRuntime(first.replay).expectProblem("provider/timeout");
    const second = await replay.run((runtime) =>
      runtime.execute("transaction.commit", "transaction", () =>
        runtime.execute("provider.call", "provider", () => undefined),
      ),
    );

    expect(first.problems).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it("counts concurrent nested injected Problems once per occurrence", async () => {
    const a = ProblemFactory.internalServerError("sample/a", "A");
    const b = ProblemFactory.internalServerError("sample/b", "B");
    const scenario = createScenarioRuntime({ scenarioId: "overlap", seed: "fixed" })
      .at("a", "provider", retryableFailure(a))
      .at("b", "provider", retryableFailure(b))
      .expectProblem("sample/a", 1)
      .expectProblem("sample/b", 1);

    const report = await scenario.run(async (runtime) => {
      const results = await Promise.allSettled([
        runtime.execute("outer-a", "task", () => runtime.execute("a", "provider", () => 1)),
        runtime.execute("outer-b", "task", () => runtime.execute("b", "provider", () => 2)),
      ]);
      expect(results).toEqual([
        { status: "rejected", reason: a },
        { status: "rejected", reason: b },
      ]);
    });

    expect(report.problems.map(({ code }) => code)).toEqual(["sample/a", "sample/b"]);
    expect(
      report.timeline.filter(({ kind }) => kind === "failure").map(({ name }) => name),
    ).toEqual(["a", "b"]);
  });

  it.each([
    ["direct", false],
    ["async", false],
    ["all", false],
    ["chain", false],
    ["direct", true],
    ["async", true],
    ["all", true],
    ["chain", true],
  ] as const)(
    "recognizes a delayed injected Promise forwarded through %s (nested: %s)",
    async (forwarding, nested) => {
      const problem = ProblemFactory.internalServerError("sample/forwarded", "Forwarded");
      const scenario = createScenarioRuntime({ scenarioId: "forwarded-promise" })
        .at("injected", "provider", loseResponse(problem))
        .expectProblem("sample/forwarded");
      const report = await scenario.run((runtime) => {
        const operation = async () => {
          const pending = runtime.execute("injected", "provider", async () => 1);
          const chained = forwarding === "chain" ? pending.then((value) => value) : pending;
          await runtime.execute("wrapper", "task", () => {
            if (forwarding === "all") {
              return Promise.all([pending, Promise.resolve("other")]).then(([value]) => value);
            }
            if (forwarding === "async") return (async () => await pending)();
            return chained;
          });
        };
        return nested ? runtime.execute("outer", "task", operation) : operation();
      });
      expect(report.problems.map(({ code }) => code)).toEqual(["sample/forwarded"]);
    },
  );

  it.each(["sync", "async"] as const)(
    "treats a nested %s rethrow as propagation after prior injections",
    async (mode) => {
      const a = ProblemFactory.internalServerError("sample/nested-a", "A");
      const b = ProblemFactory.internalServerError("sample/nested-b", "B");
      const scenario = createScenarioRuntime({ scenarioId: "nested-rethrow" })
        .at("a", "provider", retryableFailure(a))
        .at("b", "provider", retryableFailure(b))
        .expectProblem(a.code)
        .expectProblem(b.code);
      const report = await scenario.run((runtime) =>
        runtime.execute("outer", "task", async () => {
          await expect(runtime.execute("a", "provider", () => 1)).rejects.toBe(a);
          await expect(runtime.execute("b", "provider", () => 2)).rejects.toBe(b);
          const actual =
            mode === "sync"
              ? () => {
                  throw a;
                }
              : async () => {
                  throw a;
                };
          await expect(runtime.execute("real", "provider", actual)).rejects.toBe(a);
        }),
      );
      expect(report.problems.map(({ code }) => code)).toEqual([a.code, b.code]);
    },
  );

  it.each(["resolve", "all", "race"] as const)(
    "preserves propagation after native Promise.%s conversion",
    async (conversion) => {
      const problem = ProblemFactory.internalServerError("sample/native", "Native");
      const scenario = createScenarioRuntime({ scenarioId: "native-promise" })
        .at("injected", "provider", retryableFailure(problem))
        .expectProblem(problem.code);
      const report = await scenario.run(async (runtime) => {
        const injected = runtime.execute("injected", "provider", () => 1);
        const pending =
          conversion === "resolve"
            ? Promise.resolve(injected)
            : conversion === "all"
              ? Promise.all([injected, Promise.resolve("other")])
              : Promise.race([injected, Promise.resolve("other")]);
        await runtime.execute("wrapper", "task", async () => await pending);
      });
      expect(report.problems.map(({ code }) => code)).toEqual([problem.code]);
    },
  );

  it("carries an injection introduced by a Promise continuation into its consumer", async () => {
    const problem = ProblemFactory.internalServerError("sample/chained", "Chained");
    const scenario = createScenarioRuntime({ scenarioId: "chained-injection" })
      .at("injected", "provider", retryableFailure(problem))
      .expectProblem(problem.code);
    const report = await scenario.run(async (runtime) => {
      const pending = runtime
        .execute("initial", "task", () => 1)
        .then(() => runtime.execute("injected", "provider", () => 2));
      await runtime.execute("wrapper", "task", async () => await pending);
    });
    expect(report.problems.map(({ code }) => code)).toEqual([problem.code]);
  });

  it.each(["sync", "async"] as const)(
    "accepts an uncaught %s rethrow of the same injected object",
    async (mode) => {
      const problem = ProblemFactory.internalServerError("sample/unhandled", "Unhandled");
      const scenario = createScenarioRuntime({ scenarioId: "uncaught-rethrow" })
        .at("injected", "provider", retryableFailure(problem))
        .expectProblem(problem.code);
      await expect(
        scenario.run(async (runtime) => {
          await expect(runtime.execute("injected", "provider", () => 1)).rejects.toBe(problem);
          const actual =
            mode === "sync"
              ? () => {
                  throw problem;
                }
              : async () => {
                  throw problem;
                };
          await runtime.execute("real", "provider", actual);
        }),
      ).resolves.toMatchObject({ status: "passed", problems: [{ code: problem.code }] });
    },
  );

  it("records an earlier injected error once when rethrown after handling another injection", async () => {
    const a = ProblemFactory.internalServerError("sample/rethrow-a", "A");
    const b = ProblemFactory.internalServerError("sample/rethrow-b", "B");
    const scenario = createScenarioRuntime({ scenarioId: "rethrow-earlier" })
      .at("a", "provider", retryableFailure(a))
      .at("b", "provider", retryableFailure(b))
      .expectProblem(a.code)
      .expectProblem(b.code);
    const report = await scenario.run((runtime) =>
      runtime.execute("outer", "task", async () => {
        await expect(runtime.execute("a", "provider", () => 1)).rejects.toBe(a);
        await expect(runtime.execute("b", "provider", () => 2)).rejects.toBe(b);
        throw a;
      }),
    );
    expect(report.problems.map(({ code }) => code)).toEqual([a.code, b.code]);
  });

  it("preserves multiplicity when concurrent siblings inject the same Problem object", async () => {
    const problem = ProblemFactory.internalServerError("sample/shared", "Shared");
    const scenario = createScenarioRuntime({ scenarioId: "shared-siblings" })
      .at("shared", "provider", retryableFailure(problem, 2))
      .expectProblem("sample/shared", 2);

    const report = await scenario.run((runtime) =>
      runtime.execute("outer", "task", async () => {
        await Promise.allSettled([
          runtime.execute("left", "task", () => runtime.execute("shared", "provider", () => 1)),
          runtime.execute("right", "task", () => runtime.execute("shared", "provider", () => 2)),
        ]);
      }),
    );
    expect(report.problems.map(({ code }) => code)).toEqual(["sample/shared", "sample/shared"]);
  });

  it("counts distinct real same-code failures independently", async () => {
    const first = ProblemFactory.internalServerError("sample/real", "First");
    const second = ProblemFactory.internalServerError("sample/real", "Second");
    const scenario = createScenarioRuntime({ scenarioId: "real-siblings" }).expectProblem(
      "sample/real",
      2,
    );
    const report = await scenario.run(async (runtime) => {
      await Promise.allSettled(
        [first, second].map((problem, index) =>
          runtime.execute(`real-${index}`, "provider", () => {
            throw problem;
          }),
        ),
      );
    });
    expect(report.problems.map(({ detail }) => detail)).toEqual(["First", "Second"]);
  });

  it("recognizes an uncaught injection after another concurrent boundary completes", async () => {
    const a = ProblemFactory.internalServerError("sample/slow", "Slow");
    const b = ProblemFactory.internalServerError("sample/fast", "Fast");
    const scenario = createScenarioRuntime({ scenarioId: "delayed-propagation" })
      .at("slow", "provider", loseResponse(a))
      .at("fast", "provider", retryableFailure(b))
      .expectProblem("sample/slow")
      .expectProblem("sample/fast");
    const report = await scenario.run((runtime) =>
      runtime.execute("outer", "task", () =>
        runtime.execute("slow", "provider", async () => {
          await expect(runtime.execute("fast", "provider", () => 1)).rejects.toBe(b);
        }),
      ),
    );
    expect(report.problems.map(({ code }) => code)).toEqual(["sample/fast", "sample/slow"]);
  });

  it("counts a later rethrow of the same object as the original injection", async () => {
    const problem = ProblemFactory.internalServerError("sample/reused", "Reused");
    const scenario = createScenarioRuntime({ scenarioId: "reused-object" })
      .at("injected", "provider", retryableFailure(problem))
      .expectProblem("sample/reused");

    const report = await scenario.run(async (runtime) => {
      await expect(runtime.execute("injected", "provider", () => 1)).rejects.toBe(problem);
      await expect(
        runtime.execute("real", "provider", () => {
          throw problem;
        }),
      ).rejects.toBe(problem);
    });
    expect(report.problems.map(({ code }) => code)).toEqual(["sample/reused"]);
  });

  it("reserves a lost-response occurrence before awaiting concurrent operations", async () => {
    let releaseFirst: (() => void) | undefined;
    const firstOperation = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const scenario = createScenarioRuntime({ scenarioId: "concurrent-response-loss" })
      .at(
        "billing.checkout",
        "transaction",
        loseResponse(ProblemFactory.internalServerError("billing/response-lost", "Lost.")),
      )
      .expectProblem("billing/response-lost");

    const reportPromise = scenario.run(async (runtime) => {
      const first = runtime.execute("billing.checkout", "transaction", () => firstOperation);
      await expect(
        runtime.execute("billing.checkout", "transaction", () => "second"),
      ).resolves.toBe("second");
      releaseFirst?.();
      await expect(first).rejects.toMatchObject({ code: "billing/response-lost" });
    });

    await expect(reportPromise).resolves.toMatchObject({ status: "passed" });
  });

  it("rejects unexpected Problems and preserves ordered-point diagnostics", async () => {
    const unexpected = createScenarioRuntime({ scenarioId: "unexpected" });
    await expect(
      unexpected.run(async (runtime) => {
        await runtime.execute("provider.call", "provider", () => {
          throw ProblemFactory.internalServerError("provider/unplanned", "unexpected");
        });
      }),
    ).rejects.toMatchObject({ code: "provider/unplanned" });

    const ordered = createScenarioRuntime({ scenarioId: "ordered" })
      .at(
        "transaction.commit",
        "transaction",
        terminalFailure(ProblemFactory.internalServerError("tx/failed", "failed")),
      )
      .at(
        "event.publish",
        "event",
        terminalFailure(ProblemFactory.internalServerError("event/failed", "failed")),
      );
    await expect(
      ordered.run(async (runtime) => {
        await runtime.execute("event.publish", "event", () => undefined);
      }),
    ).rejects.toThrow("before ordered failure point 'transaction.commit'");
  });

  it("rejects repeated runs before scenario state can accumulate", async () => {
    const scenario = createScenarioRuntime({ scenarioId: "one-shot" });

    await expect(scenario.run(async () => undefined)).resolves.toMatchObject({ status: "passed" });
    await expect(scenario.run(async () => undefined)).rejects.toMatchObject({
      code: "testing/scenario-contract-invalid",
    });
  });

  it("preserves the original boundary Problem when reporting its details fails", async () => {
    const original = ProblemFactory.internalServerError("provider/unsafe", "unsafe");
    Object.defineProperty(original, "extensions", {
      configurable: true,
      enumerable: true,
      value: { unsafe: new Map() },
    });
    const scenario = createScenarioRuntime({ scenarioId: "reporting-failure" });

    let received: unknown;
    try {
      await scenario.run((runtime) =>
        runtime.execute("provider.call", "provider", () => {
          throw original;
        }),
      );
    } catch (error) {
      received = error;
    }

    expect(received).toBe(original);
    expect(original.cause).toMatchObject({ code: "problems-core/invalid-extensions" });
  });

  it("omits absent optional properties while rejecting undefined extension values", async () => {
    const optional = ProblemFactory.internalServerError("provider/optional", "optional");
    const scenario = createScenarioRuntime({ scenarioId: "optional-problem-property" })
      .at("provider.call", "provider", terminalFailure(optional))
      .expectProblem("provider/optional");
    const report = await scenario.run((runtime) =>
      runtime.execute("provider.call", "provider", () => undefined),
    );

    expect(report.problems[0]).not.toHaveProperty("omitted");
    expect(() =>
      ProblemFactory.internalServerError("provider/invalid-array", "invalid", {
        extensions: { values: [undefined] },
      }),
    ).toThrow("unsupported type 'undefined'");
  });

  it("rejects malformed replay steps and non-serializable Problem evidence", async () => {
    const report = await createScenarioRuntime({ scenarioId: "valid-replay" }).run(
      async () => undefined,
    );
    expect(() =>
      replayScenarioRuntime({
        ...report.replay,
        timeline: [
          {
            boundary: "trigger",
            deliveries: 0,
            kind: "duplicate-delivery",
            point: "webhook.receive",
          },
        ],
      }),
    ).toThrow("positive safe integer");

    expect(() =>
      replayScenarioRuntime({
        ...report.replay,
        timeline: [null],
      }),
    ).toThrow("timeline steps must be objects");
    expect(() => createScenarioRuntime({ scenarioId: "empty-seed", seed: "" })).toThrow(
      "scenario seed must not be empty",
    );

    for (const unsafeValue of [BigInt(1), new Date(), new Map()]) {
      expect(() =>
        createScenarioRuntime({ scenarioId: "unsafe-evidence" }).at(
          "provider.call",
          "provider",
          loseResponse(
            ProblemFactory.internalServerError("provider/unsafe", "unsafe", {
              extensions: { unsafeValue },
            }),
          ),
        ),
      ).toThrow(/Invalid Problem extensions|JSON-compatible|plain JSON objects/);
    }

    const timed = createScenarioRuntime({ scenarioId: "invalid-replay-time" }).at(
      "task.publish",
      "task",
      timeout(ProblemFactory.internalServerError("task/timeout", "timeout"), "1s"),
    );
    const timedReport = await timed.run(async (runtime) => {
      await expect(runtime.execute("task.publish", "task", () => undefined)).rejects.toMatchObject({
        code: "task/timeout",
      });
    });
    const [timedStep] = timedReport.replay.timeline;
    if (!timedStep || timedStep.kind === "duplicate-delivery") {
      throw new ScenarioContractProblem("Timed replay fixture is invalid.");
    }
    expect(() =>
      replayScenarioRuntime({
        ...timedReport.replay,
        timeline: [{ ...timedStep, virtualTimeAdvanceMs: -1 }],
      }),
    ).toThrow("non-negative safe integer");
  });

  it("rejects durations that cannot advance virtual time deterministically", async () => {
    const problem = ProblemFactory.internalServerError("task/timeout", "timeout");

    for (const duration of [-1, 1.5, Number.NaN]) {
      expect(() =>
        createScenarioRuntime({ scenarioId: "invalid-timeout" }).at(
          "task.publish",
          "task",
          timeout(problem, duration),
        ),
      ).toThrow("non-negative safe integer");
    }

    expect(() =>
      createScenarioRuntime({ scenarioId: "overflowing-timeout" }).at(
        "task.publish",
        "task",
        timeout(problem, "9007199254740991m"),
      ),
    ).toThrow("resolve to a non-negative safe integer");

    const scenario = createScenarioRuntime({ scenarioId: "invalid-advance" });
    await expect(scenario.advanceBy(-1)).rejects.toMatchObject({
      code: "testing/scenario-contract-invalid",
    });
  });
});
