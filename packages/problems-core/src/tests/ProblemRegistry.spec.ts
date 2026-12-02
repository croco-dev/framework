import { describe, expect, it } from "vitest";
import {
  assertProblemCodeRegistryValid,
  CROCO_PROBLEM_CODE_REGISTRY,
  createProblemRegistrySnapshot,
  createProblemCodeRegistry,
  defineProblemRegistry,
  getProblemCookbookPath,
  ProblemCategory,
  ProblemRegistryValidationProblem,
  slugifyProblemCode,
  stringifyProblemRegistrySnapshot,
  type ProblemCodeDiscovery,
} from "../index";

describe("Problem code registry", () => {
  it("registers generated RPC runtime Problem codes with recovery metadata", () => {
    for (const [code, category, status] of [
      ["rpc-codegen/status-mismatch", ProblemCategory.InternalServerError, 500],
      ["rpc-codegen/query-key-input-unsupported", ProblemCategory.ValidationError, 422],
    ] as const) {
      expect(
        CROCO_PROBLEM_CODE_REGISTRY.problems.find((problem) => problem.code === code),
      ).toMatchObject({
        category,
        status,
        recovery: {
          cause: expect.any(String),
          userAction: expect.any(String),
          operatorAction: expect.any(String),
        },
      });
    }
  });

  it("creates deterministic registry entries with recovery metadata", () => {
    const registry = createProblemCodeRegistry([
      discovery("storage/file-not-found", ProblemCategory.NotFound, "packages/storage/src/a.ts", 8),
      discovery("auth/not-allowed", ProblemCategory.Forbidden, "packages/auth/src/a.ts", 4),
      discovery(
        "storage/upload-failed",
        ProblemCategory.InternalServerError,
        "packages/storage/src/b.ts",
        12,
      ),
    ]);

    expect(registry.version).toBe("croco.problem-code-registry.v1");
    expect(registry.problemCount).toBe(3);
    expect(registry.problems.map((problem) => problem.code)).toEqual([
      "auth/not-allowed",
      "storage/file-not-found",
      "storage/upload-failed",
    ]);
    expect(registry.problems[0]).toMatchObject({
      category: ProblemCategory.Forbidden,
      status: 403,
      title: "Forbidden",
      cookbookPath: "/reference/problem-recovery-cookbook/#auth-not-allowed",
      lifecycle: { status: "active" },
      recovery: {
        cause: expect.stringContaining("not allowed"),
        retryability: "not-retryable",
        redactionPolicy: "safe-message",
        telemetry: {
          eventName: "croco.problem.warning",
          severity: "warning",
          attributes: ["problem.code", "problem.category", "problem.status"],
        },
      },
    });
    expect(registry.problems[1]?.sources.map((source) => source.file)).toEqual([
      "packages/storage/src/a.ts",
    ]);
  });

  it("orders Problem codes in snapshots independently of the host locale", () => {
    const definition = {
      category: ProblemCategory.InternalServerError,
      retryable: false,
      public: false,
      redaction: "operator-only",
    } as const;
    const registry = defineProblemRegistry({
      package: "@croco/billing-polar",
      problems: {
        BILLING_POLAR_CONFIG_MISSING: definition,
        BILLING_POLAR_CHECKOUT_FAILED: definition,
      },
    });

    const snapshot = createProblemRegistrySnapshot([registry]);
    expect(snapshot.packages[0]?.problemCodes).toEqual([
      "BILLING_POLAR_CHECKOUT_FAILED",
      "BILLING_POLAR_CONFIG_MISSING",
    ]);
  });

  it("models runtime-configurable statuses without weakening fixed entries", () => {
    const policy = {
      kind: "runtime-configurable",
      defaultStatus: 413,
      configuration: "bodyLimitMiddleware.statusCode",
    } as const;
    const registry = createProblemCodeRegistry(
      [
        discovery(
          "transports-http/request-body-too-large",
          ProblemCategory.PayloadTooLarge,
          "packages/transports-http/src/problems.ts",
          8,
        ),
      ],
      {
        statusPolicies: {
          "transports-http/request-body-too-large": policy,
        },
      },
    );

    expect(registry.problems[0]).toMatchObject({
      status: 413,
      statusPolicy: policy,
    });

    const [entry] = registry.problems;

    if (!entry) {
      throw new Error("expected registry fixture entry");
    }

    expect(() =>
      assertProblemCodeRegistryValid({
        ...registry,
        problems: [
          {
            ...entry,
            statusPolicy: { ...policy, defaultStatus: 422 },
          },
        ],
      }),
    ).toThrow(ProblemRegistryValidationProblem);

    expect(() =>
      createProblemCodeRegistry([], {
        statusPolicies: {
          "transports-http/renamed-body-too-large": policy,
        },
      }),
    ).toThrow(
      "Status policy references unknown Problem code 'transports-http/renamed-body-too-large'.",
    );
  });

  it("validates finite runtime categories without a fixed status or title", () => {
    const registry = createProblemCodeRegistry([
      discovery(
        "upstream/failed",
        ProblemCategory.InternalServerError,
        "packages/upstream/src/a.ts",
        1,
      ),
    ]);
    const [fixed] = registry.problems;
    if (!fixed) throw new Error("expected registry fixture entry");
    const dynamic = {
      ...fixed,
      category: null,
      status: null,
      title: null,
      categoryPolicy: {
        kind: "runtime-dependent",
        possibleCategories: [ProblemCategory.BadRequest, ProblemCategory.InternalServerError],
        possibleStatuses: [400, 500],
      },
    } as const;
    expect(() =>
      assertProblemCodeRegistryValid({ ...registry, problems: [dynamic] }),
    ).not.toThrow();
    for (const invalid of [
      { ...dynamic, category: ProblemCategory.InternalServerError },
      { ...dynamic, status: 500 },
      { ...dynamic, title: "Internal Server Error" },
      { ...dynamic, categoryPolicy: { ...dynamic.categoryPolicy, possibleCategories: [] } },
      { ...dynamic, categoryPolicy: { ...dynamic.categoryPolicy, possibleStatuses: [500] } },
      {
        ...dynamic,
        categoryPolicy: { ...dynamic.categoryPolicy, possibleStatuses: [400, 500, 500] },
      },
      {
        ...dynamic,
        categoryPolicy: {
          ...dynamic.categoryPolicy,
          possibleCategories: [ProblemCategory.BadRequest, ProblemCategory.BadRequest],
        },
      },
      { ...dynamic, categoryPolicy: undefined },
    ]) {
      expect(() => assertProblemCodeRegistryValid({ ...registry, problems: [invalid] })).toThrow(
        ProblemRegistryValidationProblem,
      );
    }
  });

  it("requires source evidence and a reason for dynamic code factories", () => {
    const registry = createProblemCodeRegistry([]);
    const factory = {
      className: "GenericProblem",
      source: {
        file: "packages/alpha/src/GenericProblem.ts",
        line: 2,
        column: 1,
        kind: "problem-class",
      },
      reason: "Code is supplied by the constructor parameter.",
    } as const;
    expect(() =>
      assertProblemCodeRegistryValid({ ...registry, dynamicCodeFactories: [factory] }),
    ).not.toThrow();
    for (const invalid of [
      { ...factory, reason: "" },
      { ...factory, className: "" },
      { ...factory, source: { ...factory.source, line: 0 } },
      { ...factory, source: { ...factory.source, column: 0 } },
    ]) {
      expect(() =>
        assertProblemCodeRegistryValid({ ...registry, dynamicCodeFactories: [invalid] }),
      ).toThrow(ProblemRegistryValidationProblem);
    }
    expect(() =>
      assertProblemCodeRegistryValid({ ...registry, dynamicCodeFactories: [factory, factory] }),
    ).toThrow(ProblemRegistryValidationProblem);
  });

  it("keeps the packaged registry consistent with the runtime category mapper", () => {
    // The packaged registry omits declaration locations, which the validator also checks.
    // A placeholder location lets every other rule run against the packaged values.
    const placeholder = { file: "packaged-registry", column: 1, kind: "problem-class" } as const;
    const registry = {
      ...CROCO_PROBLEM_CODE_REGISTRY,
      problems: CROCO_PROBLEM_CODE_REGISTRY.problems.map((problem) => ({
        ...problem,
        sources: [{ ...placeholder, line: 1 }],
      })),
      dynamicCodeFactories: (CROCO_PROBLEM_CODE_REGISTRY.dynamicCodeFactories ?? []).map(
        (factory, index) => ({ ...factory, source: { ...placeholder, line: index + 1 } }),
      ),
    };

    expect(() => assertProblemCodeRegistryValid(registry)).not.toThrow();
  });

  it("packages the generated registry without declaration source locations", () => {
    expect(CROCO_PROBLEM_CODE_REGISTRY.problemCount).toBe(
      CROCO_PROBLEM_CODE_REGISTRY.problems.length,
    );
    for (const problem of CROCO_PROBLEM_CODE_REGISTRY.problems) {
      expect(problem).not.toHaveProperty("sources");
    }
    for (const factory of CROCO_PROBLEM_CODE_REGISTRY.dynamicCodeFactories ?? []) {
      expect(factory).not.toHaveProperty("source");
    }
  });

  it("defines package ProblemRegistry manifests with visibility and redaction metadata", () => {
    const registry = defineProblemRegistry({
      package: "@croco/billing-polar",
      problems: {
        BILLING_POLAR_MISSING_CONFIG: {
          category: ProblemCategory.BadRequest,
          retryable: false,
          public: true,
          status: 400,
          redaction: "safe",
        },
      },
    });

    expect(registry).toEqual({
      version: "croco.problem-registry.v1",
      package: "@croco/billing-polar",
      packagePrefix: "BILLING_POLAR",
      problemCount: 1,
      problems: [
        {
          package: "@croco/billing-polar",
          code: "BILLING_POLAR_MISSING_CONFIG",
          category: ProblemCategory.BadRequest,
          status: 400,
          retryable: false,
          retryability: "not-retryable",
          public: true,
          visibility: "public",
          redaction: "safe",
          cookbookPath: "/reference/problem-recovery-cookbook/#billing-polar-missing-config",
        },
      ],
    });

    const snapshot = createProblemRegistrySnapshot([registry]);

    expect(JSON.parse(stringifyProblemRegistrySnapshot(snapshot))).toEqual(snapshot);
    expect(snapshot).toMatchObject({
      snapshotVersion: "croco.problem-registry.snapshot.v1",
      registryVersion: "croco.problem-registry.v1",
      packageCount: 1,
      problemCount: 1,
      packages: [
        {
          package: "@croco/billing-polar",
          packagePrefix: "BILLING_POLAR",
          problemCodes: ["BILLING_POLAR_MISSING_CONFIG"],
        },
      ],
    });
  });

  it("retains runtime-configurable status policy in package registry manifests", () => {
    const registry = defineProblemRegistry({
      package: "@croco/transports-http",
      problems: {
        TRANSPORTS_HTTP_REQUEST_BODY_TOO_LARGE: {
          category: ProblemCategory.PayloadTooLarge,
          retryable: false,
          public: true,
          status: 413,
          statusPolicy: {
            kind: "runtime-configurable",
            defaultStatus: 413,
            configuration: "bodyLimitMiddleware.statusCode",
          },
          redaction: "public",
        },
      },
    });

    expect(registry.problems[0]?.statusPolicy).toEqual({
      kind: "runtime-configurable",
      defaultStatus: 413,
      configuration: "bodyLimitMiddleware.statusCode",
    });
  });

  it("rejects package ProblemRegistry prefix and duplicate-code drift", () => {
    expect(() =>
      defineProblemRegistry({
        package: "@croco/billing-polar",
        problems: {
          MISSING_CONFIG: {
            category: ProblemCategory.BadRequest,
            retryable: false,
            public: true,
            status: 400,
            redaction: "safe",
          },
        },
      }),
    ).toThrow(ProblemRegistryValidationProblem);

    const registry = defineProblemRegistry({
      package: "@croco/billing-polar",
      problems: {
        BILLING_POLAR_MISSING_CONFIG: {
          category: ProblemCategory.BadRequest,
          retryable: false,
          public: true,
          status: 400,
          redaction: "safe",
        },
      },
    });

    expect(() => createProblemRegistrySnapshot([registry, registry])).toThrow(
      ProblemRegistryValidationProblem,
    );
  });

  it("rejects a discovered code that is declared more than once", () => {
    expect(() =>
      createProblemCodeRegistry([
        discovery("shared/problem-code", ProblemCategory.NotFound, "packages/a/src/problems.ts", 1),
        discovery("shared/problem-code", ProblemCategory.NotFound, "packages/b/src/problems.ts", 2),
      ]),
    ).toThrow(ProblemRegistryValidationProblem);
  });

  it("rejects a discovered code that drifts across categories", () => {
    expect(() =>
      createProblemCodeRegistry([
        discovery("shared/problem-code", ProblemCategory.NotFound, "packages/a/src/problems.ts", 1),
        discovery(
          "shared/problem-code",
          ProblemCategory.InternalServerError,
          "packages/b/src/problems.ts",
          2,
        ),
      ]),
    ).toThrow(ProblemRegistryValidationProblem);
  });

  it("rejects duplicate registry entries and missing recovery metadata", () => {
    const registry = createProblemCodeRegistry([
      discovery("auth/not-allowed", ProblemCategory.Forbidden, "packages/auth/src/a.ts", 4),
    ]);
    const [entry] = registry.problems;

    if (!entry) {
      throw new Error("expected registry fixture entry");
    }

    expect(() =>
      assertProblemCodeRegistryValid({
        ...registry,
        problemCount: 2,
        problems: [
          entry,
          {
            ...entry,
            recovery: {
              ...entry.recovery,
              userAction: "",
            },
          },
        ],
      }),
    ).toThrow(ProblemRegistryValidationProblem);
  });

  it("allows deprecated registry entries without source locations when migration metadata is present", () => {
    const registry = createProblemCodeRegistry([
      discovery("auth/not-allowed", ProblemCategory.Forbidden, "packages/auth/src/a.ts", 4),
      discovery("auth/not-allowed-v2", ProblemCategory.Forbidden, "packages/auth/src/b.ts", 6),
    ]);
    const entry = registry.problems.find((problem) => problem.code === "auth/not-allowed");

    if (!entry) {
      throw new Error("expected registry fixture entry");
    }

    expect(() =>
      assertProblemCodeRegistryValid({
        ...registry,
        problems: [
          {
            ...entry,
            lifecycle: {
              status: "deprecated",
              deprecation: {
                reason: "The Problem code was replaced by a package-scoped code.",
                migrationNote: "Use auth/not-allowed-v2 for new client branches.",
                replacementCode: "auth/not-allowed-v2",
              },
            },
            sources: [],
          },
          ...registry.problems.filter((problem) => problem.code !== "auth/not-allowed"),
        ],
      }),
    ).not.toThrow();
  });

  it("allows deprecated registry entries without replacements when a no-replacement reason is present", () => {
    const registry = createProblemCodeRegistry([
      discovery("auth/removed", ProblemCategory.Gone, "packages/auth/src/a.ts", 4),
    ]);
    const [entry] = registry.problems;

    if (!entry) {
      throw new Error("expected registry fixture entry");
    }

    expect(() =>
      assertProblemCodeRegistryValid({
        ...registry,
        problems: [
          {
            ...entry,
            lifecycle: {
              status: "deprecated",
              deprecation: {
                reason: "The Problem code represented a retired capability.",
                migrationNote: "Stop branching on auth/removed in generated clients.",
                noReplacementReason: "The retired capability has no supported equivalent.",
              },
            },
            sources: [],
          },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects deprecated registry entries without migration metadata", () => {
    const registry = createProblemCodeRegistry([
      discovery("auth/not-allowed", ProblemCategory.Forbidden, "packages/auth/src/a.ts", 4),
    ]);
    const [entry] = registry.problems;

    if (!entry) {
      throw new Error("expected registry fixture entry");
    }

    expect(() =>
      assertProblemCodeRegistryValid({
        ...registry,
        problems: [
          {
            ...entry,
            lifecycle: { status: "deprecated" },
            sources: [],
          },
        ],
      }),
    ).toThrow(ProblemRegistryValidationProblem);
  });

  it("rejects deprecated registry entries with incomplete or invalid replacement guidance", () => {
    const registry = createProblemCodeRegistry([
      discovery("auth/self", ProblemCategory.Gone, "packages/auth/src/a.ts", 4),
      discovery("auth/unknown", ProblemCategory.Gone, "packages/auth/src/b.ts", 5),
      discovery("auth/old-target", ProblemCategory.Gone, "packages/auth/src/c.ts", 6),
      discovery("auth/deprecated-target", ProblemCategory.Gone, "packages/auth/src/d.ts", 7),
    ]);

    expect(() =>
      assertProblemCodeRegistryValid({
        ...registry,
        problems: registry.problems.map((problem) => {
          const deprecation = {
            reason: "The code was retired.",
            migrationNote: "Follow the replacement guidance before removing branches.",
          };

          if (problem.code === "auth/self") {
            return {
              ...problem,
              lifecycle: {
                status: "deprecated",
                deprecation: { ...deprecation, replacementCode: "auth/self" },
              },
            };
          }

          if (problem.code === "auth/unknown") {
            return {
              ...problem,
              lifecycle: {
                status: "deprecated",
                deprecation: { ...deprecation, replacementCode: "auth/missing" },
              },
            };
          }

          if (problem.code === "auth/old-target") {
            return {
              ...problem,
              lifecycle: {
                status: "deprecated",
                deprecation: { ...deprecation, replacementCode: "auth/deprecated-target" },
              },
            };
          }

          return {
            ...problem,
            lifecycle: {
              status: "deprecated",
              deprecation: {
                ...deprecation,
                noReplacementReason: "The deprecated target has no active equivalent.",
              },
            },
          };
        }),
      }),
    ).toThrow(ProblemRegistryValidationProblem);

    expect(
      (() => {
        try {
          assertProblemCodeRegistryValid({
            ...registry,
            problems: registry.problems.map((problem) => ({
              ...problem,
              lifecycle: {
                status: "deprecated",
                deprecation:
                  problem.code === "auth/deprecated-target"
                    ? {
                        reason: "The code was retired.",
                        migrationNote: "Stop branching on the deprecated target.",
                        noReplacementReason: "The deprecated target has no active equivalent.",
                      }
                    : {
                        reason: "The code was retired.",
                        migrationNote: "Follow replacement guidance.",
                        replacementCode:
                          problem.code === "auth/self"
                            ? "auth/self"
                            : problem.code === "auth/unknown"
                              ? "auth/missing"
                              : "auth/deprecated-target",
                      },
              },
            })),
          });
        } catch (error) {
          return error instanceof ProblemRegistryValidationProblem ? error.errors : [];
        }

        return [];
      })(),
    ).toEqual([
      "Deprecated Problem code 'auth/old-target' replacementCode 'auth/deprecated-target' points to a deprecated Problem code.",
      "Deprecated Problem code 'auth/self' replacementCode must reference a different Problem code.",
      "Deprecated Problem code 'auth/unknown' replacementCode 'auth/missing' is not registered.",
    ]);
  });

  it("builds stable cookbook anchors from code strings", () => {
    expect(slugifyProblemCode("STORAGE_R2_EMPTY_BODY")).toBe("storage-r2-empty-body");
    expect(getProblemCookbookPath("billing-polar/retryable-upstream", "/docs/problems")).toBe(
      "/docs/problems/#billing-polar-retryable-upstream",
    );
  });
});

function discovery(
  code: string,
  category: ProblemCategory,
  file: string,
  line: number,
): ProblemCodeDiscovery {
  return {
    code,
    category,
    sources: [
      {
        file,
        line,
        column: 5,
        kind: "problem-constructor",
      },
    ],
  };
}
