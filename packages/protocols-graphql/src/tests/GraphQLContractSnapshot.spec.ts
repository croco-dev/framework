import "reflect-metadata";
import { graphql } from "graphql";
import { ProblemCategory } from "@croco/problems-core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  GRAPHQL_GUARDS_KEY,
  GRAPHQL_INTERCEPTORS_KEY,
  GRAPHQL_PROBLEM_RESPONSES_KEY,
  GRAPHQL_ROLES_KEY,
} from "../libs/constants";
import {
  createGraphQLContractSnapshot,
  diffGraphQLContractSnapshots,
  stringifyGraphQLContractSnapshot,
} from "../libs/contract";
import {
  Field,
  GraphQLProblemResponse,
  GraphQLProblemResponses,
  GraphQLResolver,
  Int,
  ObjectType,
  Query,
  Roles,
  UseGuards,
  UseInterceptors,
} from "../libs/decorators";
import { resolverRegistry } from "../libs/metadata/ResolverRegistry";

@ObjectType()
class HealthStatus {
  @Field(() => String)
  status!: string;
}

class AuthGuard {
  canActivate(): boolean {
    return true;
  }
}

class AuditInterceptor {
  intercept(): Promise<unknown> {
    return Promise.resolve(undefined);
  }
}

type ContractResolver = abstract new (...args: never[]) => unknown;

describe("GraphQL contract snapshots", () => {
  beforeEach(() => {
    resolverRegistry.clear();
  });

  it("creates a deterministic SDL and resolver metadata snapshot", async () => {
    @GraphQLResolver({ scope: "request" })
    class HealthResolver {
      @GraphQLProblemResponse({
        code: "GRAPHQL_HEALTH_UNAVAILABLE",
        category: ProblemCategory.InternalServerError,
      })
      @Roles("admin")
      @UseGuards(AuthGuard)
      @UseInterceptors(AuditInterceptor)
      @Query(() => HealthStatus)
      health(): HealthStatus {
        return { status: "ok" };
      }

      formatStatus(): string {
        return "ok";
      }
    }

    const schema = await buildContractSchema([HealthResolver]);
    const snapshot = createGraphQLContractSnapshot(schema, {
      resolvers: [HealthResolver],
    });

    expect(snapshot.snapshotVersion).toBe("croco.graphql-contract.snapshot.v2");
    expect(snapshot.sdl).toContain("type Query");
    expect(snapshot.sdl).toContain("health: HealthStatus!");
    expect(snapshot.operationCount).toBe(1);
    expect(snapshot.operations).toEqual([
      {
        args: [],
        kind: "query",
        name: "health",
        type: "HealthStatus!",
      },
    ]);
    expect(snapshot.resolvers).toEqual([
      {
        resolverName: "HealthResolver",
        diScope: "request",
        methods: [
          {
            methodName: "health",
            guards: ["AuthGuard"],
            interceptors: ["AuditInterceptor"],
            roles: ["admin"],
            problems: [
              {
                code: "GRAPHQL_HEALTH_UNAVAILABLE",
                category: ProblemCategory.InternalServerError,
                status: 500,
                redactionPolicy: "operator-only",
              },
            ],
          },
        ],
      },
    ]);
    expect(stringifyGraphQLContractSnapshot(snapshot)).toBe(
      stringifyGraphQLContractSnapshot(
        createGraphQLContractSnapshot(schema, { resolvers: [HealthResolver] }),
      ),
    );
  });

  it("records policy on inherited operations and detects its removal with the same SDL", async () => {
    @GraphQLResolver()
    class BaseResolver {
      @Query(() => String, { name: "inheritedHealth" })
      @UseGuards(AuthGuard)
      @UseInterceptors(AuditInterceptor)
      @Roles("operator")
      @GraphQLProblemResponse({
        code: "GRAPHQL_INHERITED_HEALTH_UNAVAILABLE",
        category: ProblemCategory.InternalServerError,
      })
      checkHealth(): string {
        return this.formatHealth();
      }

      @Roles("viewer")
      futureHealth(): string {
        return "future";
      }

      formatHealth(): string {
        return "ok";
      }
    }

    @GraphQLResolver()
    class ChildResolver extends BaseResolver {}

    const schema = await buildContractSchema([ChildResolver]);
    const options = { resolvers: [ChildResolver] };
    Query(() => String, { name: "inheritedHealth" })(
      BaseResolver.prototype,
      "futureHealth",
      Object.getOwnPropertyDescriptors(BaseResolver.prototype).futureHealth,
    );
    const baseline = createGraphQLContractSnapshot(schema, options);

    expect(baseline.operations.map(({ name }) => name)).toEqual(["inheritedHealth"]);
    expect(baseline.resolvers).toEqual([
      expect.objectContaining({
        resolverName: "ChildResolver",
        methods: [
          {
            methodName: "checkHealth",
            guards: ["AuthGuard"],
            interceptors: ["AuditInterceptor"],
            roles: ["operator"],
            problems: [expect.objectContaining({ code: "GRAPHQL_INHERITED_HEALTH_UNAVAILABLE" })],
          },
        ],
      }),
    ]);

    @GraphQLResolver()
    class LaterResolver extends ChildResolver {}
    await buildContractSchema([LaterResolver]);
    expect(createGraphQLContractSnapshot(schema, options)).toEqual(baseline);

    for (const key of [
      GRAPHQL_GUARDS_KEY,
      GRAPHQL_INTERCEPTORS_KEY,
      GRAPHQL_ROLES_KEY,
      GRAPHQL_PROBLEM_RESPONSES_KEY,
    ]) {
      Reflect.deleteMetadata(key, BaseResolver.prototype, "checkHealth");
    }
    const current = createGraphQLContractSnapshot(schema, options);

    expect(current.sdl).toBe(baseline.sdl);
    expect(
      diffGraphQLContractSnapshots(baseline, current).breakingChanges.map(({ code }) => code),
    ).toEqual([
      "graphql-resolver-guards-changed",
      "graphql-resolver-interceptors-changed",
      "graphql-resolver-problems-changed",
      "graphql-resolver-roles-changed",
    ]);
  });

  it("preserves child overrides and drops an inherited policy when a child replaces its field", async () => {
    @GraphQLResolver()
    class BaseResolver {
      @Query(() => String)
      status(): string {
        return "base";
      }

      @UseGuards(AuthGuard)
      @Query(() => String, { name: "report" })
      baseReport(): string {
        return "base";
      }
    }

    @GraphQLResolver()
    class ChildResolver extends BaseResolver {
      override status(): string {
        return "child";
      }

      @UseInterceptors(AuditInterceptor)
      childReport(): string {
        return "child";
      }
    }

    const options = { resolvers: [ChildResolver] };
    const baselineSchema = await buildContractSchema([ChildResolver]);
    const baseline = createGraphQLContractSnapshot(baselineSchema, options);
    Query(() => String, { name: "report" })(
      ChildResolver.prototype,
      "childReport",
      Object.getOwnPropertyDescriptors(ChildResolver.prototype).childReport,
    );
    const current = createGraphQLContractSnapshot(
      await buildContractSchema([ChildResolver]),
      options,
    );

    expect(current.sdl).toBe(baseline.sdl);
    expect(diffGraphQLContractSnapshots(baseline, current).breakingChanges).toEqual([
      expect.objectContaining({
        code: "graphql-resolver-method-removed",
        resolverName: "ChildResolver",
        methodName: "baseReport",
      }),
    ]);
    expect(baseline.resolvers[0]?.methods.map(({ methodName }) => methodName)).toEqual([
      "baseReport",
      "childReport",
    ]);
    expect(current.resolvers[0]?.methods.map(({ methodName }) => methodName)).toEqual([
      "childReport",
    ]);
    expect(createGraphQLContractSnapshot(baselineSchema, options)).toEqual(baseline);
  });

  it.each(["unregistered base", "unselected sibling"])(
    "excludes an inherited operation that TypeGraphQL discarded for %s",
    async (scenario) => {
      @GraphQLResolver()
      class ActualResolver {
        @Query(() => String, { name: "report" })
        actualReport(): string {
          return "actual";
        }
      }

      class BaseResolver {
        @UseGuards(AuthGuard)
        @Query(() => String, { name: "report" })
        baseReport(): string {
          return "base";
        }
      }
      if (scenario === "unselected sibling") {
        GraphQLResolver()(BaseResolver);
        GraphQLResolver()(class FirstResolver extends BaseResolver {});
      }

      @GraphQLResolver()
      class ChildResolver extends BaseResolver {}

      const resolvers = [ActualResolver, ChildResolver] as const;
      const schema = await buildContractSchema([...resolvers]);
      expect(await graphql({ schema, source: "{ report }" })).toEqual({
        data: { report: "actual" },
      });
      const snapshot = createGraphQLContractSnapshot(schema, { resolvers });
      expect(
        snapshot.resolvers.find(({ resolverName }) => resolverName === "ChildResolver")?.methods,
      ).toEqual([]);
    },
  );

  it("preserves repeated interceptor positions while normalizing independent resolver order", async () => {
    class ZuluInterceptor extends AuditInterceptor {}
    class AlphaInterceptor extends AuditInterceptor {}

    @GraphQLResolver()
    class CouponResolver {
      @Query(() => String)
      @UseInterceptors(ZuluInterceptor, AlphaInterceptor, ZuluInterceptor)
      couponStatus(): string {
        return "coupon";
      }
    }

    @GraphQLResolver()
    class CheckoutResolver {
      @Query(() => String)
      checkoutStatus(): string {
        return "checkout";
      }
    }

    const schema = await buildContractSchema([CouponResolver, CheckoutResolver]);
    const snapshot = createGraphQLContractSnapshot(schema, {
      resolvers: [CouponResolver, CheckoutResolver],
    });
    const reordered = createGraphQLContractSnapshot(schema, {
      resolvers: [CheckoutResolver, CouponResolver],
    });
    expect(snapshot.operations.map((operation) => operation.name)).toEqual([
      "checkoutStatus",
      "couponStatus",
    ]);
    expect(snapshot.resolvers.map((resolver) => resolver.resolverName)).toEqual([
      "CheckoutResolver",
      "CouponResolver",
    ]);
    expect(snapshot.resolvers[1]?.methods[0]?.interceptors).toEqual([
      "ZuluInterceptor",
      "AlphaInterceptor",
      "ZuluInterceptor",
    ]);
    expect(stringifyGraphQLContractSnapshot(reordered)).toBe(
      stringifyGraphQLContractSnapshot(snapshot),
    );
    expect(diffGraphQLContractSnapshots(snapshot, reordered).changes).toEqual([]);

    Reflect.defineMetadata(
      GRAPHQL_INTERCEPTORS_KEY,
      [ZuluInterceptor, ZuluInterceptor, AlphaInterceptor],
      CouponResolver.prototype,
      "couponStatus",
    );
    const changed = createGraphQLContractSnapshot(schema, {
      resolvers: [CheckoutResolver, CouponResolver],
    });
    expect(diffGraphQLContractSnapshots(snapshot, changed).changes.map(({ code }) => code)).toEqual(
      ["graphql-resolver-interceptors-changed"],
    );
  });

  it("compares v2 baselines whose metadata was serialized using the host locale", async () => {
    class CheckoutGuard extends AuthGuard {}
    class CouponGuard extends AuthGuard {}

    @GraphQLResolver()
    class StatusResolver {
      @Query(() => String)
      @Roles("admin", "Owner", "coupon", "checkout")
      @UseGuards(CouponGuard, CheckoutGuard)
      @GraphQLProblemResponses(
        { code: "GRAPHQL_COUPON_UNAVAILABLE", category: ProblemCategory.InternalServerError },
        { code: "GRAPHQL_CHECKOUT_UNAVAILABLE", category: ProblemCategory.InternalServerError },
      )
      status(): string {
        return "ok";
      }
    }

    const schema = await buildContractSchema([StatusResolver]);
    const current = createGraphQLContractSnapshot(schema, { resolvers: [StatusResolver] });
    expect(current.resolvers[0]?.methods[0]).toMatchObject({
      guards: ["CheckoutGuard", "CouponGuard"],
      roles: ["admin", "checkout", "coupon", "Owner"],
      problems: [{ code: "GRAPHQL_CHECKOUT_UNAVAILABLE" }, { code: "GRAPHQL_COUPON_UNAVAILABLE" }],
    });

    const baseline = {
      ...current,
      resolvers: current.resolvers.map((resolver) => ({
        ...resolver,
        methods: resolver.methods.map((method) => ({
          ...method,
          guards: ["CouponGuard", "CheckoutGuard"],
          roles: ["admin", "coupon", "checkout", "Owner"],
          problems: [...method.problems].reverse(),
        })),
      })),
    };
    expect(diffGraphQLContractSnapshots(baseline, current).changes).toEqual([]);
  });

  it("compares distinct v2 metadata identifiers that tie in English collation", async () => {
    const identifiers = ["مدیر", "مدی\u200cر"] as const;

    @GraphQLResolver()
    class StatusResolver {
      @Query(() => String)
      @Roles(...identifiers)
      @GraphQLProblemResponses(
        ...identifiers.map((code) => ({ code, category: ProblemCategory.InternalServerError })),
      )
      status(): string {
        return "ok";
      }
    }

    const schema = await buildContractSchema([StatusResolver]);
    const current = createGraphQLContractSnapshot(schema, { resolvers: [StatusResolver] });
    const baseline = {
      ...current,
      resolvers: current.resolvers.map((resolver) => ({
        ...resolver,
        methods: resolver.methods.map((method) => ({
          ...method,
          roles: [...method.roles].sort((left, right) => left.localeCompare(right, "ps-AF")),
          problems: [...method.problems].sort((left, right) =>
            left.code.localeCompare(right.code, "ps-AF"),
          ),
        })),
      })),
    };
    expect(baseline.resolvers[0]?.methods[0]?.roles).toEqual([...identifiers].reverse());
    expect(current.resolvers[0]?.methods[0]?.roles).toEqual(identifiers);
    expect(diffGraphQLContractSnapshots(baseline, current).changes).toEqual([]);
  });

  it("classifies added and removed resolver operations in snapshot diffs", async () => {
    @GraphQLResolver()
    class HealthResolver {
      @Query(() => String)
      health(): string {
        return "ok";
      }
    }

    @GraphQLResolver()
    class ReadinessResolver {
      @Query(() => String)
      ready(): string {
        return "ready";
      }
    }

    const baselineSchema = await buildContractSchema([HealthResolver]);
    const currentSchema = await buildContractSchema([HealthResolver, ReadinessResolver]);
    const baseline = createGraphQLContractSnapshot(baselineSchema, {
      resolvers: [HealthResolver],
    });
    const current = createGraphQLContractSnapshot(currentSchema, {
      resolvers: [HealthResolver, ReadinessResolver],
    });

    const addedDiff = diffGraphQLContractSnapshots(baseline, current);
    expect(addedDiff.hasBreakingChanges).toBe(false);
    expect(addedDiff.nonBreakingChanges.map((change) => change.code)).toContain(
      "graphql-operation-added",
    );
    expect(addedDiff.nonBreakingChanges.map((change) => change.code)).toContain(
      "graphql-resolver-added",
    );

    const removedDiff = diffGraphQLContractSnapshots(current, baseline);
    expect(removedDiff.hasBreakingChanges).toBe(true);
    expect(removedDiff.breakingChanges.map((change) => change.code)).toEqual(
      expect.arrayContaining(["graphql-operation-removed", "graphql-resolver-removed"]),
    );
  });

  it("flags GraphQL field type changes as breaking drift", async () => {
    @GraphQLResolver()
    class StringHealthResolver {
      @Query(() => String, { name: "health" })
      health(): string {
        return "ok";
      }
    }

    @GraphQLResolver()
    class IntHealthResolver {
      @Query(() => Int, { name: "health" })
      health(): number {
        return 1;
      }
    }

    const baselineSchema = await buildContractSchema([StringHealthResolver]);
    const currentSchema = await buildContractSchema([IntHealthResolver]);
    const baseline = createGraphQLContractSnapshot(baselineSchema, {
      resolvers: [StringHealthResolver],
    });
    const current = createGraphQLContractSnapshot(currentSchema, {
      resolvers: [IntHealthResolver],
    });

    const diff = diffGraphQLContractSnapshots(baseline, current);

    expect(diff.hasBreakingChanges).toBe(true);
    expect(diff.breakingChanges.map((change) => change.code)).toContain(
      "graphql-schema-breaking-change",
    );
  });

  it("flags resolver metadata changes as breaking drift", async () => {
    let baselineSnapshot: ReturnType<typeof createGraphQLContractSnapshot>;
    let currentSnapshot: ReturnType<typeof createGraphQLContractSnapshot>;

    {
      @GraphQLResolver({ scope: "request" })
      class HealthResolver {
        @GraphQLProblemResponse({
          code: "GRAPHQL_HEALTH_UNAVAILABLE",
          category: ProblemCategory.InternalServerError,
        })
        @Query(() => String, { name: "health" })
        health(): string {
          return "ok";
        }
      }

      Reflect.defineMetadata(GRAPHQL_GUARDS_KEY, [AuthGuard], HealthResolver.prototype, "health");
      Reflect.defineMetadata(
        GRAPHQL_INTERCEPTORS_KEY,
        [AuditInterceptor],
        HealthResolver.prototype,
        "health",
      );
      Reflect.defineMetadata(GRAPHQL_ROLES_KEY, ["admin"], HealthResolver.prototype, "health");

      const schema = await buildContractSchema([HealthResolver]);
      baselineSnapshot = createGraphQLContractSnapshot(schema, {
        resolvers: [HealthResolver],
      });
    }

    {
      @GraphQLResolver()
      class HealthResolver {
        @Query(() => String, { name: "health" })
        health(): string {
          return "ok";
        }
      }

      const schema = await buildContractSchema([HealthResolver]);
      currentSnapshot = createGraphQLContractSnapshot(schema, {
        resolvers: [HealthResolver],
      });
    }

    const diff = diffGraphQLContractSnapshots(baselineSnapshot, currentSnapshot);

    expect(diff.hasBreakingChanges).toBe(true);
    expect(diff.breakingChanges.map((change) => change.code)).toEqual(
      expect.arrayContaining([
        "graphql-resolver-di-scope-changed",
        "graphql-resolver-guards-changed",
        "graphql-resolver-interceptors-changed",
        "graphql-resolver-roles-changed",
        "graphql-resolver-problems-changed",
      ]),
    );
  });

  it("ignores implementation-only resolver helper methods", async () => {
    let baselineSnapshot: ReturnType<typeof createGraphQLContractSnapshot>;
    let currentSnapshot: ReturnType<typeof createGraphQLContractSnapshot>;

    {
      @GraphQLResolver()
      class HealthResolver {
        @Query(() => String)
        health(): string {
          return this.formatStatus();
        }

        formatStatus(): string {
          return "ok";
        }
      }

      const schema = await buildContractSchema([HealthResolver]);
      baselineSnapshot = createGraphQLContractSnapshot(schema, {
        resolvers: [HealthResolver],
      });
    }

    {
      @GraphQLResolver()
      class HealthResolver {
        @Query(() => String)
        health(): string {
          return "ok";
        }
      }

      const schema = await buildContractSchema([HealthResolver]);
      currentSnapshot = createGraphQLContractSnapshot(schema, {
        resolvers: [HealthResolver],
      });
    }

    expect(baselineSnapshot.resolvers[0]?.methods.map((method) => method.methodName)).toEqual([
      "health",
    ]);
    expect(diffGraphQLContractSnapshots(baselineSnapshot, currentSnapshot).changes).toEqual([]);
  });

  it("extends inherited guard and problem metadata without changing the base resolver", async () => {
    class BaseGuard {
      canActivate(): boolean {
        return true;
      }
    }

    class DerivedGuard {
      canActivate(): boolean {
        return true;
      }
    }

    class BaseInterceptor {
      intercept(): Promise<unknown> {
        return Promise.resolve(undefined);
      }
    }

    class DerivedInterceptor {
      intercept(): Promise<unknown> {
        return Promise.resolve(undefined);
      }
    }

    @GraphQLResolver()
    class BaseResolver {
      @GraphQLProblemResponse({
        code: "GRAPHQL_BASE_UNAVAILABLE",
        category: ProblemCategory.InternalServerError,
      })
      @Roles("base")
      @UseGuards(BaseGuard)
      @UseInterceptors(BaseInterceptor)
      value(): string {
        return "base";
      }
    }

    @GraphQLResolver()
    class DerivedResolver extends BaseResolver {
      @GraphQLProblemResponse({
        code: "GRAPHQL_DERIVED_UNAVAILABLE",
        category: ProblemCategory.NotImplemented,
      })
      @Roles("derived")
      @UseGuards(DerivedGuard)
      @UseInterceptors(DerivedInterceptor)
      override value(): string {
        return "derived";
      }
    }

    @GraphQLResolver()
    class ContractSchemaResolver {
      @Query(() => String)
      contractSchema(): string {
        return "ok";
      }
    }

    const schema = await buildContractSchema([ContractSchemaResolver]);
    const baseSnapshot = createGraphQLContractSnapshot(schema, { resolvers: [BaseResolver] });
    const derivedSnapshot = createGraphQLContractSnapshot(schema, {
      resolvers: [DerivedResolver],
    });

    expect(baseSnapshot.resolvers[0]?.methods).toEqual([
      expect.objectContaining({
        methodName: "value",
        guards: ["BaseGuard"],
        interceptors: ["BaseInterceptor"],
        roles: ["base"],
        problems: [expect.objectContaining({ code: "GRAPHQL_BASE_UNAVAILABLE" })],
      }),
    ]);
    expect(derivedSnapshot.resolvers[0]?.methods).toEqual([
      expect.objectContaining({
        methodName: "value",
        guards: ["BaseGuard", "DerivedGuard"],
        interceptors: ["DerivedInterceptor"],
        roles: ["derived"],
        problems: [
          expect.objectContaining({ code: "GRAPHQL_BASE_UNAVAILABLE" }),
          expect.objectContaining({ code: "GRAPHQL_DERIVED_UNAVAILABLE" }),
        ],
      }),
    ]);
  });
});

async function buildContractSchema(resolvers: [ContractResolver, ...ContractResolver[]]) {
  const { buildSchema } = await import("type-graphql");

  return buildSchema({
    resolvers,
    validate: false,
  });
}
