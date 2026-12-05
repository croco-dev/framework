import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { PostgresReferralStore, ReferralPersistenceProblem } from "../index";
import type { ReferralPgDatabase, ReferralPgExecutor } from "../index";
import { InMemoryReferralStore, ReferralService } from "@croco/referral-core";
import {
  ReferralAttributionStateConflictProblem,
  ReferralDuplicateClaimProblem,
  ReferralExistingCustomerProblem,
  ReferralProgramConflictProblem,
  ReferralQualificationRejectedProblem,
  ReferralBudgetExhaustedProblem,
  ReferralSubjectLimitReachedProblem,
} from "@croco/referral-core";
import type {
  ReferralFulfillmentPort,
  ReferralStore,
  ReferralSubject,
  ReferralQualificationHook,
  ReferralNoveltyHook,
  ReferralNoveltyVerdict,
} from "@croco/referral-core";

const url = process.env.REFERRALS_TEST_DATABASE_URL;
const dialect = new PgDialect();

type Pool = ReturnType<typeof drizzle>["$client"];
type Client = Pick<Pool, "query">;

function database(pool: Pool): ReferralPgDatabase {
  function executor(client: Client): ReferralPgExecutor {
    return {
      execute: (statement) => {
        const query = dialect.sqlToQuery(statement);
        return client.query(query.sql, query.params);
      },
    };
  }
  return {
    ...executor(pool),
    transaction: async (work) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(executor(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

function subject(id: string): ReferralSubject {
  return { appId: "shop", environment: "production", tenantId: "tenant-a", kind: "customer", id };
}

function fulfillmentOk(): ReferralFulfillmentPort {
  return {
    fulfill: async ({ idempotencyKey }) => ({
      outcome: "granted",
      grantRef: `grant:${idempotencyKey}`,
    }),
    check: async () => null,
  };
}

async function withStores(
  work: (pool: Pool, a: PostgresReferralStore, b: PostgresReferralStore) => Promise<void>,
  createDatabase: (pool: Pool) => ReferralPgDatabase = database,
): Promise<void> {
  const require = createRequire(import.meta.url);
  const { Pool: PgPool } = require("pg") as {
    Pool: new (options: { connectionString: string; max: number }) => Pool;
  };
  const pool = new PgPool({ connectionString: url as string, max: 4 });
  try {
    await pool.query(
      readFileSync(new URL("../../migrations/0001_referrals.up.sql", import.meta.url), "utf8"),
    );
    await work(
      pool,
      new PostgresReferralStore(createDatabase(pool)),
      new PostgresReferralStore(createDatabase(pool)),
    );
  } finally {
    await pool.query(
      readFileSync(new URL("../../migrations/0001_referrals.down.sql", import.meta.url), "utf8"),
    );
    await pool.end();
  }
}

async function hasUtf8Encoding(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query("SHOW server_encoding");
  return rows[0]?.server_encoding === "UTF8";
}

function serviceFor(
  store: ReferralStore,
  qualification: ReferralQualificationHook = () => ({ qualified: false, reason: "no purchase" }),
  fulfillment: ReferralFulfillmentPort = fulfillmentOk(),
  novelty: ReferralNoveltyHook = () => ({ novelty: "new", reason: "new signup" }),
): ReferralService {
  return new ReferralService({
    store,
    tokens: {
      generateToken: () => randomUUID(),
      hashToken: (token) => createHash("sha256").update(token).digest("hex"),
    },
    novelty,
    qualification,
    fulfillment,
    clock: () => new Date("2026-02-01T00:00:00Z"),
  });
}

async function seed(
  service: ReferralService,
  perSubjectLimit = 10,
  options: {
    programId?: string;
    version?: number;
    familyId?: string;
    noRecipientBenefit?: boolean;
  } = {},
): Promise<{ programId: string; token: string }> {
  const {
    programId = `referral-${randomUUID()}`,
    version = 1,
    familyId,
    noRecipientBenefit,
  } = options;
  await service.registerProgram({
    id: programId,
    version,
    familyId,
    benefitCycleId: "cycle",
    conversionWindowMs: 86400000,
    qualifyingAction: "purchase",
    referrerBenefit: { kind: "trial-credits", creditAmount: "7" },
    recipientBenefit: noRecipientBenefit
      ? { kind: "none" }
      : { kind: "trial-credits", creditAmount: "3" },
    startsAt: new Date("2026-01-01T00:00:00Z"),
    endsAt: new Date("2026-12-31T00:00:00Z"),
    perSubjectLimit,
    budgetTotal: "100",
    budgetPerAttribution: "10",
    actorId: "operator",
    reason: "regression evidence",
    idempotencyKey: programId,
  });
  const { token } = await service.createReferralLink({
    programId,
    programVersion: version,
    referrer: subject("referrer"),
  });
  return { programId, token };
}

describe.skipIf(!url)("PostgreSQL referral budgets and attribution recovery", () => {
  it("replays the original program across store instances", async () => {
    await withStores(async (_pool, firstStore, secondStore) => {
      const originalTime = new Date("2026-02-01T00:00:00Z");
      const registrationService = (store: ReferralStore, registeredAt: Date) =>
        new ReferralService({
          store,
          tokens: {
            generateToken: () => randomUUID(),
            hashToken: (token) => createHash("sha256").update(token).digest("hex"),
          },
          fulfillment: fulfillmentOk(),
          clock: () => registeredAt,
        });
      const first = registrationService(firstStore, originalTime);
      const second = registrationService(secondStore, new Date("2026-02-02T00:00:00Z"));
      const input = {
        id: "referral-replay",
        version: 1,
        benefitCycleId: "cycle",
        conversionWindowMs: 86400000,
        qualifyingAction: "purchase",
        referrerBenefit: { kind: "trial-credits" as const, creditAmount: "7" },
        recipientBenefit: {
          kind: "trial-credits" as const,
          creditAmount: "3",
          walletKey: "store-credits",
          expiresAt: new Date("2026-04-01T00:00:00Z"),
        },
        startsAt: new Date("2026-01-01T00:00:00Z"),
        endsAt: new Date("2026-12-31T00:00:00Z"),
        perSubjectLimit: 10,
        budgetTotal: "100",
        budgetPerAttribution: "10",
        actorId: "operator",
        reason: "launch",
        idempotencyKey: "register:referral-replay",
      };

      const registration = await first.registerProgram(input);
      expect(registration.created).toBe(true);
      const replay = await second.registerProgram(input);
      expect(replay).toStrictEqual({ program: registration.program, created: false });
      expect(replay.program.registeredAt).toEqual(originalTime);
      await expect(second.registerProgram({ ...input, budgetTotal: "101" })).rejects.toBeInstanceOf(
        ReferralProgramConflictProblem,
      );
      expect(await firstStore.getProgram(input.id, input.version)).toEqual(registration.program);
    });
  });

  it("persists operator settlement with only the uncertain side's receipt", async () => {
    await withStores(async (pool, writer, observer) => {
      const service = serviceFor(
        writer,
        () => ({
          qualified: true,
          sourceEventId: "purchase",
          qualifyingAction: "purchase",
          eligibleReason: "paid",
        }),
        {
          fulfill: async () => ({ outcome: "unknown", reason: "response lost" }),
          check: async () => null,
        },
      );
      const { token } = await seed(service, 10, { noRecipientBenefit: true });
      const recipient = subject("recipient");
      const { attribution } = await service.claimAttribution({ token, recipient });
      const attributionId = attribution.id;
      await service.qualifyAttribution({ attributionId, recipient });
      expect((await service.fulfillBenefits({ attributionId })).state).toBe("indeterminate");
      const intents = await observer.listBenefitIntents({ attributionId });
      const skipped = intents.find((intent) => intent.side === "recipient");
      expect(skipped?.status).toBe("skipped");
      const decision = {
        attributionId,
        decision: "fulfilled" as const,
        actorId: "operator",
        reason: "verified ledger receipt",
      };

      await expect(service.resolveIndeterminateBenefits(decision)).rejects.toMatchObject({
        code: "referral-core/program-invalid",
      });
      expect((await observer.getAttribution(attributionId))?.state).toBe("indeterminate");
      expect(await observer.listBenefitIntents({ attributionId })).toEqual(intents);

      const settlement = {
        ...decision,
        grantRefs: { referrer: "verified-referrer-grant" },
      };
      await pool.query(
        "ALTER TABLE croco_referral_audit ADD CONSTRAINT reject_test_operator_audit CHECK (action <> 'attribution.fulfilled-by-operator')",
      );
      await expect(service.resolveIndeterminateBenefits(settlement)).rejects.toMatchObject({
        code: "referral-drizzle/persistence-failure",
        cause: { code: "23514" },
      });
      expect((await observer.getAttribution(attributionId))?.state).toBe("indeterminate");
      expect(await observer.listBenefitIntents({ attributionId })).toEqual(intents);
      await pool.query(
        "ALTER TABLE croco_referral_audit DROP CONSTRAINT reject_test_operator_audit",
      );

      await service.resolveIndeterminateBenefits(settlement);
      expect((await observer.getAttribution(attributionId))?.state).toBe("fulfilled");
      expect(await observer.listBenefitIntents({ attributionId })).toEqual(
        expect.arrayContaining([
          skipped,
          expect.objectContaining({
            side: "referrer",
            status: "granted",
            receipt: "verified-referrer-grant",
          }),
        ]),
      );
      const audits = await pool.query(
        "SELECT action FROM croco_referral_audit WHERE target_id = $1 AND action = 'attribution.fulfilled-by-operator'",
        [attributionId],
      );
      expect(audits.rows).toHaveLength(1);
    });
  });

  it("recovers pending benefits behind more than a thousand held attributions", async ({
    skip,
  }) => {
    await withStores(async (pool, store, restartedStore) => {
      skip(!(await hasUtf8Encoding(pool)), "PostgreSQL recovery cursors require UTF-8");
      const service = serviceFor(
        store,
        () => ({
          qualified: true,
          sourceEventId: "purchase-1",
          qualifyingAction: "purchase",
          eligibleReason: "purchase confirmed",
        }),
        fulfillmentOk(),
        ({ recipient }) =>
          recipient.id === "held"
            ? { novelty: "unknown", reason: "no signup evidence" }
            : { novelty: "new", reason: "new signup" },
      );
      const { token } = await seed(service);
      const heldIds = [
        ...Array.from({ length: 1000 }, (_, index) => `held-${String(index).padStart(4, "0")}`),
        "held-\uE000",
        "held-\u{10000}",
      ];
      const { attribution: held } = await service.claimAttribution({
        token,
        recipient: subject("held"),
        attributionId: "held-0000",
      });
      const otherScope = { ...held.scope, tenantId: "tenant-\uFFFD" };
      const neighboringId = "other-tenant-\uFFFD";
      await store.transact(async (tx) => {
        for (const id of heldIds.slice(1)) {
          await tx.saveAttribution({ ...held, id, recipient: undefined }, id);
        }
        await tx.saveAttribution(
          {
            ...held,
            id: neighboringId,
            scope: otherScope,
            referrer: { ...held.referrer, ...otherScope },
            recipient: undefined,
            state: "benefits-pending",
          },
          neighboringId,
        );
      });
      const recipient = { ...subject("pending"), displayName: "from signup" };
      const { attribution: pending } = await service.claimAttribution({
        token,
        recipient,
        attributionId: "pending",
      });
      await service.qualifyAttribution({ attributionId: pending.id, recipient });

      const first = await service.recoverPendingAttributionsPage({ scope: held.scope });
      expect(first.attributions.map(({ id }) => id)).toEqual(heldIds.slice(0, 100));
      expect(first.nextCursor).toBe("held-0099");
      const next = await service.recoverPendingAttributionsPage({
        scope: held.scope,
        limit: 1,
        after: first.nextCursor ?? undefined,
      });
      expect(next.attributions.map(({ id }) => id)).toEqual(["held-0100"]);
      expect(next.nextCursor).toBe("held-0100");
      await store.transact(async (tx) => {
        const anchor = await tx.getAttribution("held-0099");
        if (!anchor) throw new Error("missing recovery cursor fixture");
        await tx.compareAndSetAttribution(anchor.id, ["held"], { ...anchor, state: "rejected" });
      });

      const restarted = serviceFor(restartedStore);
      const remaining = await restarted.recoverPendingAttributionsPage({
        scope: held.scope,
        limit: 903,
        after: first.nextCursor ?? undefined,
      });
      expect(remaining.attributions.map(({ id }) => id)).toEqual([
        ...heldIds.slice(100),
        pending.id,
      ]);
      expect(remaining.nextCursor).toBeNull();
      const pendingOnly = await restarted.recoverPendingAttributionsPage({
        scope: held.scope,
        states: ["rejected", "benefits-pending"],
        limit: 1,
      });
      expect(pendingOnly.attributions.map(({ id }) => id)).toEqual([pending.id]);
      expect(pendingOnly.nextCursor).toBeNull();
      const referrerFilter = { ...subject("referrer"), displayName: "from the admin console" };
      const forSubject = await restarted.recoverPendingAttributionsPage({
        referrer: referrerFilter,
        recipient: subject("pending"),
      });
      expect(forSubject.attributions.map(({ id }) => id)).toEqual([pending.id]);
      const neighboringScope = await restarted.recoverPendingAttributionsPage({
        scope: otherScope,
      });
      expect(neighboringScope.attributions.map(({ id }) => id)).toEqual([neighboringId]);
      for (const invalidId of ["other-tenant-\uD800", undefined as unknown as string]) {
        await expect(restartedStore.getAttribution(invalidId)).rejects.toMatchObject({
          code: "referral-core/program-invalid",
        });
        await expect(
          restartedStore.transact((tx) => tx.getAttribution(invalidId)),
        ).rejects.toMatchObject({ code: "referral-core/program-invalid" });
      }
      for (const filter of [
        { referrer: { id: "referrer" } as ReferralSubject },
        { recipient: { id: "pending" } as ReferralSubject },
        { scope: { tenantId: "tenant-a" } as ReferralSubject },
        { scope: { ...held.scope, tenantId: "tenant-\uD800" } },
        { after: "before\u0000id" },
        { referrer: subject("referrer\uD800") },
        { recipient: subject("pending\u0000") },
      ]) {
        await expect(restarted.recoverPendingAttributionsPage(filter)).rejects.toMatchObject({
          code: "referral-core/program-invalid",
        });
      }
      await expect(
        restarted.recoverPendingAttributionsPage({ states: ["rejected"] }),
      ).resolves.toEqual({
        attributions: [],
        nextCursor: null,
      });
    });
  });

  it("reports unsupported recovery paging on other encodings while legacy reads work", async ({
    skip,
  }) => {
    await withStores(async (pool, store) => {
      skip(await hasUtf8Encoding(pool), "Requires a non-UTF-8 PostgreSQL database");
      const service = serviceFor(store);
      const { token } = await seed(service);
      const { attribution } = await service.claimAttribution({
        token,
        recipient: subject("recipient"),
        attributionId: "stored",
      });
      await expect(service.recoverPendingAttributions({})).resolves.toEqual([attribution]);
      await expect(
        service.recoverPendingAttributionsPage({ after: "\u{10000}" }),
      ).rejects.toMatchObject({
        code: "referral-core/recovery-paging-unsupported",
      });
    });
  });

  it("rejects an incompatible client encoding on the connection that would read a page", async ({
    skip,
  }) => {
    await withStores(async (pool) => {
      skip(!(await hasUtf8Encoding(pool)), "Requires a UTF-8 database and a mismatched client");
      const delegate = database(pool);
      const store = new PostgresReferralStore({
        ...delegate,
        transaction: (work) =>
          delegate.transaction(async (executor) => {
            await executor.execute(sql`SET LOCAL client_encoding = 'LATIN1'`);
            return work(executor);
          }),
      });
      await expect(store.listAttributionsPage({ after: "cursor-é" })).rejects.toMatchObject({
        code: "referral-core/recovery-paging-unsupported",
      });
    });
  });

  it("preserves Unicode cursor order through the recovery index upgrade and rollback", async ({
    skip,
  }) => {
    await withStores(async (pool, store) => {
      skip(!(await hasUtf8Encoding(pool)), "PostgreSQL recovery cursors require UTF-8");
      const service = serviceFor(store);
      const { token } = await seed(service);
      const { attribution } = await service.claimAttribution({
        token,
        recipient: subject("recipient"),
        attributionId: "seed",
      });
      await pool.query(`
        INSERT INTO croco_referral_attributions
          (attribution_id, link_id, fingerprint, program_id, program_version, family_id,
           benefit_cycle_id, scope, referrer, document, state, claimed_at, expires_at)
        SELECT id, link_id, fingerprint, program_id, program_version, family_id, benefit_cycle_id,
          scope, referrer, document, state, claimed_at, expires_at
        FROM croco_referral_attributions
        CROSS JOIN (
          SELECT 'candidate-' || lpad(n::text, 5, '0') AS id FROM generate_series(1, 10000) AS n
          UNION ALL SELECT unnest(ARRAY['unicode-é', 'unicode-€'])
        ) AS ids
        WHERE attribution_id = 'seed'
      `);
      const neighborScope = { ...attribution.scope, tenantId: "tenant-b" };
      await store.transact(async (tx) => {
        const scopedOutId = "candidate-09999-other-scope";
        await tx.saveAttribution(
          {
            ...attribution,
            id: scopedOutId,
            scope: neighborScope,
            referrer: { ...attribution.referrer, ...neighborScope },
            recipient: undefined,
          },
          scopedOutId,
        );
        const rejectedId = "candidate-09999-rejected";
        await tx.saveAttribution(
          { ...attribution, id: rejectedId, recipient: undefined, state: "rejected" },
          rejectedId,
        );
      });
      await pool.query("ANALYZE croco_referral_attributions");
      const filter = {
        scope: attribution.scope,
        states: ["claimed"] as const,
        after: "candidate-09999",
        limit: 3,
      };
      const before = await store.listAttributionsPage(filter);
      expect(before.attributions.map(({ id }) => id)).toEqual([
        "candidate-10000",
        "seed",
        "unicode-é",
      ]);
      expect(before.nextCursor).toBe("unicode-é");

      await pool.query(
        readFileSync(
          new URL("../../migrations/0002_referral_recovery_order.up.sql", import.meta.url),
          "utf8",
        ),
      );
      let plan = "";
      const delegate = database(pool);
      const indexedStore = new PostgresReferralStore({
        ...delegate,
        transaction: (work) =>
          delegate.transaction((executor) =>
            work({
              execute: async (statement) => {
                if (
                  dialect.sqlToQuery(statement).sql.includes("FROM croco_referral_attributions")
                ) {
                  const explain = await executor.execute(
                    sql`EXPLAIN (ANALYZE, TIMING OFF) ${statement}`,
                  );
                  plan = explain.rows.map((row) => row["QUERY PLAN"]).join("\n");
                }
                return executor.execute(statement);
              },
            }),
          ),
      });
      expect(await indexedStore.listAttributionsPage(filter)).toEqual(before);
      expect(plan).toMatch(
        /Index Scan using croco_referral_attributions_recovery_order .*actual rows=4(?:\.0+)? loops=1/,
      );
      expect(plan).toMatch(/Index Cond:.*attribution_id.* > /);
      await expect(
        store.listAttributionsPage({ ...filter, states: Array<"claimed">(65_536).fill("claimed") }),
      ).resolves.toEqual(before);
      const finalPage = await indexedStore.listAttributionsPage({
        after: before.nextCursor ?? undefined,
      });
      expect(finalPage.attributions.map(({ id }) => id)).toEqual(["unicode-€"]);
      expect(finalPage.nextCursor).toBeNull();

      await pool.query(
        readFileSync(
          new URL("../../migrations/0002_referral_recovery_order.down.sql", import.meta.url),
          "utf8",
        ),
      );
      const { rows } = await pool.query(
        "SELECT to_regclass('croco_referral_attributions_recovery_order') AS recovery_index",
      );
      expect(rows).toEqual([{ recovery_index: null }]);
      expect(await store.listAttributionsPage(filter)).toEqual(before);
    });
  });

  it.for(["in-memory", "postgres"] as const)(
    "reads current attribution data and continues by storage identity on the %s store",
    async (provider, { skip }) => {
      await withStores(async (pool, postgres) => {
        if (provider === "postgres") {
          skip(!(await hasUtf8Encoding(pool)), "PostgreSQL recovery cursors require UTF-8");
        }
        const store = provider === "postgres" ? postgres : new InMemoryReferralStore();
        const service = serviceFor(store, () => ({
          qualified: true,
          sourceEventId: "purchase-b",
          qualifyingAction: "purchase",
          eligibleReason: "paid",
        }));
        const { token } = await seed(service);
        await service.claimAttribution({ token, recipient: subject("c"), attributionId: "c" });
        await service.claimAttribution({ token, recipient: subject("a"), attributionId: "a" });
        const { attribution: second } = await service.claimAttribution({
          token,
          recipient: subject("b"),
          attributionId: "b",
        });
        if (provider === "postgres") {
          await pool.query(`
            UPDATE croco_referral_attributions
            SET created_at = CASE WHEN attribution_id = 'c'
              THEN TIMESTAMPTZ '2026-01-01' ELSE TIMESTAMPTZ '2026-01-02' END
            WHERE attribution_id IN ('a', 'b', 'c')
          `);
        }

        const first = await service.recoverPendingAttributionsPage({ limit: 1 });
        expect(first.attributions.map(({ id }) => id)).toEqual(["a"]);
        expect(first.nextCursor).toBe("a");
        const pending = await service.qualifyAttribution({
          attributionId: second.id,
          recipient: subject("b"),
        });
        await store.transact((tx) =>
          tx.compareAndSetAttribution(second.id, ["benefits-pending"], { ...pending, id: "a" }),
        );

        const page = await service.recoverPendingAttributionsPage({
          after: first.nextCursor ?? undefined,
          limit: 1,
        });
        expect(page.attributions.map(({ id, state }) => ({ id, state }))).toEqual([
          { id: "b", state: "benefits-pending" },
        ]);
        expect(page.nextCursor).toBe("b");
        const last = await service.recoverPendingAttributionsPage({
          after: page.nextCursor ?? undefined,
        });
        expect(last.attributions.map(({ id }) => id)).toEqual(["c"]);
        expect(last.nextCursor).toBeNull();
        const settled = await service.fulfillBenefits({
          attributionId: page.attributions[0]?.id ?? "missing",
        });
        expect(settled).toMatchObject({ id: "b", state: "fulfilled" });
        expect((await store.getAttribution("a"))?.state).toBe("claimed");

        const scope = second.scope;
        const referrer = subject("second-referrer");
        const recipient = subject("second-recipient");
        const program = {
          programId: "current-program",
          familyId: "current-family",
          benefitCycleId: "current-cycle",
        };
        const projected = {
          ...settled,
          ...program,
          referrer,
          recipient,
          state: "held" as const,
          holdReason: "unknown-novelty" as const,
        };
        await store.transact((tx) =>
          tx.compareAndSetAttribution(second.id, ["fulfilled"], projected),
        );
        const previousProgram = await service.recoverPendingAttributionsPage({
          programId: second.programId,
          scope,
          states: ["held"],
        });
        expect(previousProgram.attributions).toEqual([]);
        const currentProgram = await service.recoverPendingAttributionsPage({
          ...program,
          scope,
          referrer,
          recipient,
          states: ["held"],
        });
        expect(currentProgram.attributions.map(({ id }) => id)).toEqual(["b"]);

        const movedScope = { ...scope, tenantId: "tenant-b" };
        await store.transact((tx) =>
          tx.compareAndSetAttribution(second.id, ["held"], {
            ...projected,
            referrer: { ...referrer, ...movedScope },
          }),
        );
        const mixedSubjects = await service.recoverPendingAttributionsPage({
          scope,
          states: ["held"],
        });
        expect(mixedSubjects.attributions).toEqual([]);

        // Even a document with internally consistent subjects cannot move stored ownership.
        await store.transact((tx) =>
          tx.compareAndSetAttribution(second.id, ["held"], {
            ...projected,
            scope: movedScope,
            referrer: { ...referrer, ...movedScope },
            recipient: { ...recipient, ...movedScope },
          }),
        );
        for (const filter of [
          { scope },
          { scope: movedScope },
          { referrer: { ...referrer, ...movedScope } },
        ]) {
          const scoped = await service.recoverPendingAttributionsPage({
            ...filter,
            states: ["held"],
          });
          expect(scoped.attributions).toEqual([]);
        }
        const unscoped = await service.recoverPendingAttributionsPage({ states: ["held"] });
        expect(unscoped.attributions.map(({ id }) => id)).toEqual(["b"]);
      });
    },
  );

  it.each(["in-memory", "postgres"] as const)(
    "keeps confirmed funnel stages during payout recovery on the %s store",
    async (provider) => {
      await withStores(async (_pool, postgres) => {
        const store = provider === "postgres" ? postgres : new InMemoryReferralStore();
        let receiptAvailable = false;
        const service = serviceFor(
          store,
          () => ({
            qualified: true,
            sourceEventId: "first-purchase",
            qualifyingAction: "purchase",
            eligibleReason: "confirmed purchase",
          }),
          {
            ...fulfillmentOk(),
            fulfill: async ({ intent }) =>
              intent.side === "referrer"
                ? { outcome: "unknown", reason: "response lost" }
                : { outcome: "granted", grantRef: "recipient-grant" },
            check: async ({ intent }) =>
              receiptAvailable && intent.side === "referrer"
                ? { grantRef: "referrer-grant" }
                : null,
          },
        );
        const { programId, token } = await seed(service);
        const recipient = subject("confirmed");
        const { attribution } = await service.claimAttribution({ token, recipient });
        const attributionId = attribution.id;
        const qualified = await service.qualifyAttribution({ attributionId, recipient });

        for (const state of ["held", "indeterminate"] as const) {
          await store.transact((tx) =>
            tx.saveAttribution(
              {
                ...attribution,
                id: `legacy-${state}`,
                recipient: subject(`legacy-${state}`),
                state,
              },
              `legacy-${state}`,
            ),
          );
        }
        const input = { programId, familyId: attribution.familyId };
        const expected = { clicks: 0, claims: 2, signups: 1, qualified: 1, fulfilled: 0 };
        await expect(service.funnelCounts(input)).resolves.toEqual(expected);

        const uncertain = await service.fulfillBenefits({ attributionId });
        expect(uncertain.state).toBe("indeterminate");
        expect(uncertain.qualification).toEqual(qualified.qualification);
        await expect(service.funnelCounts(input)).resolves.toEqual(expected);

        receiptAvailable = true;
        const recovered = await service.reconcileBenefits({ attributionId });
        expect(recovered.state).toBe("fulfilled");
        expect(recovered.qualification).toEqual(qualified.qualification);
        await expect(service.funnelCounts(input)).resolves.toEqual({ ...expected, fulfilled: 1 });
      });
    },
  );

  it.each(["in-memory", "postgres"] as const)(
    "counts the entire scoped funnel on the %s store",
    async (provider) => {
      await withStores(async (_pool, postgres) => {
        const store = provider === "postgres" ? postgres : new InMemoryReferralStore();
        const service = serviceFor(store, () => ({
          qualified: true,
          sourceEventId: "bulk-fixture-purchase",
          qualifyingAction: "purchase",
          eligibleReason: "confirmed purchase",
        }));
        const { programId, token } = await seed(service);
        const { attribution } = await service.claimAttribution({
          token,
          recipient: subject("first"),
        });
        await service.recordClick({ linkId: attribution.linkId });
        const otherFamily = await seed(service, 10, {
          programId,
          version: 2,
          familyId: "another-family",
        });
        const otherProgram = await seed(service, 10, { familyId: attribution.familyId });
        const { qualification } = await service.qualifyAttribution({
          attributionId: attribution.id,
          recipient: subject("first"),
        });
        const excluded = await Promise.all(
          [otherFamily, otherProgram].map(async (entry, index) => {
            const { attribution: outside } = await service.claimAttribution({
              token: entry.token,
              recipient: subject(`outside-${index}`),
            });
            await service.recordClick({ linkId: outside.linkId });
            return outside;
          }),
        );
        const stateCounts = [
          ["held", 1, false],
          ["rejected", 1, true],
          ["expired", 1, false],
          ["indeterminate", 1, true],
          ["qualified", 2, true],
          ["benefits-pending", 3, true],
          ["benefits-partial", 4, true],
          ["fulfilled", 4, true],
          ["fulfilled", 1, false],
        ] as const;
        await store.transact(async (tx) => {
          for (let index = 1; index < 1000; index += 1) {
            const id = `earlier-${index}`;
            await tx.saveAttribution({ ...attribution, id, recipient: subject(id) }, id);
          }
          for (const [state, count, hasQualification] of stateCounts) {
            for (let index = 0; index < count; index += 1) {
              const id = `later-${state}-${hasQualification}-${index}`;
              await tx.saveAttribution(
                {
                  ...attribution,
                  id,
                  recipient: subject(id),
                  state,
                  qualification: hasQualification ? qualification : undefined,
                },
                id,
              );
            }
          }
          for (const outside of excluded) {
            await tx.compareAndSetAttribution(outside.id, ["claimed"], {
              ...outside,
              state: "fulfilled",
              qualification,
            });
          }
        });

        const scoped = { clicks: 2, claims: 1017, signups: 16, qualified: 16, fulfilled: 5 };
        await expect(
          service.funnelCounts({ programId, familyId: attribution.familyId }),
        ).resolves.toEqual(scoped);
        await expect(service.funnelCounts({ programId })).resolves.toEqual({
          clicks: 2,
          claims: 1018,
          signups: 17,
          qualified: 17,
          fulfilled: 6,
        });
        await expect(service.funnelCounts({ programId, familyId: "missing" })).resolves.toEqual({
          clicks: 2,
          claims: 0,
          signups: 0,
          qualified: 0,
          fulfilled: 0,
        });
      });
    },
  );

  it.each(["unknown", "existing", "new"] as const)(
    "rechecks held novelty as %s across independent stores without duplicate budget or benefits",
    async (nextNovelty) => {
      await withStores(async (pool, storeA, storeB) => {
        let verdict: ReferralNoveltyVerdict = { novelty: "unknown", reason: "source unavailable" };
        const novelty = vi.fn<ReferralNoveltyHook>(() => verdict);
        const qualification = vi.fn<ReferralQualificationHook>(() => ({
          qualified: true,
          sourceEventId: "purchase-1",
          qualifyingAction: "purchase",
          eligibleReason: "paid",
        }));
        const a = serviceFor(storeA, qualification, fulfillmentOk(), novelty);
        const b = serviceFor(storeB, qualification, fulfillmentOk(), novelty);
        const { programId, token } = await seed(a);
        const { attribution } = await a.claimAttribution({ token, recipient: subject("held") });
        await a.claimAttribution({ token, recipient: subject("other") });
        verdict = { novelty: nextNovelty, reason: "authoritative recheck" };
        const input = { attributionId: attribution.id, recipient: subject("held") };
        const results = await Promise.allSettled([
          a.qualifyAttribution(input),
          b.qualifyAttribution(input),
        ]);
        const stored = await storeB.getAttribution(attribution.id);
        const intents = await storeB.listBenefitIntents({ attributionId: attribution.id });
        const budget = await storeB.transact((tx) => tx.readBudgetReserved(programId, 1));
        if (nextNovelty === "existing") {
          expect(
            results.filter((result) => result.status === "rejected").map((result) => result.reason),
          ).toEqual(
            expect.arrayContaining([
              expect.any(ReferralExistingCustomerProblem),
              expect.any(ReferralAttributionStateConflictProblem),
            ]),
          );
          expect(stored).toMatchObject({
            state: "rejected",
            rejectReason: "existing-customer",
          });
          expect(stored?.holdReason).toBeUndefined();
          expect(budget).toBe("10");
          const audits = await pool.query(
            "SELECT action FROM croco_referral_audit WHERE target_id = $1 AND action = 'attribution.rejected'",
            [attribution.id],
          );
          expect(audits.rows).toHaveLength(1);
        } else {
          expect(results.every((result) => result.status === "fulfilled")).toBe(true);
          expect(stored?.state).toBe(nextNovelty === "new" ? "benefits-pending" : "held");
          expect(budget).toBe("20");
        }
        expect(intents).toHaveLength(nextNovelty === "new" ? 2 : 0);
        expect(qualification).toHaveBeenCalledTimes(nextNovelty === "new" ? 1 : 0);
        expect(novelty).toHaveBeenCalledTimes(nextNovelty === "unknown" ? 4 : 3);
      });
    },
  );

  it("claims one return across independent stores and recovers its durable receipt after restart", async () => {
    await withStores(async (pool, a, b) => {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const proceed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let visible = false;
      const keys: string[] = [];
      const checks: string[] = [];
      const fulfillment: ReferralFulfillmentPort = {
        ...fulfillmentOk(),
        reverse: async ({ returnIdempotencyKey }) => {
          keys.push(returnIdempotencyKey);
          entered();
          await proceed;
          throw new Error("connection lost after durable debit");
        },
        checkReturn: async ({ returnIdempotencyKey }) => {
          checks.push(returnIdempotencyKey);
          return visible ? { returnRef: "durable-debit" } : null;
        },
      };
      const qualify: ReferralQualificationHook = () => ({
        qualified: true,
        sourceEventId: "purchase",
        qualifyingAction: "purchase",
        eligibleReason: "paid",
      });
      const service = serviceFor(a, qualify, fulfillment);
      const { token, programId } = await seed(service);
      const { attribution } = await service.claimAttribution({
        token,
        recipient: subject("recipient"),
      });
      await service.qualifyAttribution({
        attributionId: attribution.id,
        recipient: subject("recipient"),
      });
      await service.fulfillBenefits({ attributionId: attribution.id });
      const request = {
        attributionId: attribution.id,
        side: "referrer" as const,
        policy: "duplicate",
        actorId: "operator",
        reason: "return reward",
        returnIdempotencyKey: "return-a",
      };
      const first = service.returnBenefitSide(request);
      const firstSettled = Promise.allSettled([first]);
      await started;
      const restarted = serviceFor(b, qualify, fulfillment);
      try {
        await expect(
          restarted.returnBenefitSide({ ...request, returnIdempotencyKey: "return-b" }),
        ).rejects.toThrow(/pending or uncertain/);
      } finally {
        release();
      }
      expect((await firstSettled)[0].status).toBe("rejected");
      const pending = await pool.query(
        "SELECT document FROM croco_referral_benefit_intents WHERE attribution_id=$1 AND side='referrer'",
        [attribution.id],
      );
      expect(pending.rows[0]?.document).toMatchObject({
        status: "granted",
        returnOperation: { status: "unknown", idempotencyKey: "return-a" },
      });
      visible = true;
      await restarted.returnBenefitSide({
        ...request,
        returnIdempotencyKey: "return-c",
        actorId: "retry-actor",
      });
      await expect(
        service.returnBenefitSide({ ...request, returnIdempotencyKey: "return-d" }),
      ).rejects.toBeInstanceOf(ReferralAttributionStateConflictProblem);
      expect(keys).toEqual(["return-a"]);
      expect(checks).toEqual(["return-a", "return-a"]);
      const completed = await b.listBenefitIntents({ attributionId: attribution.id });
      expect(completed.find((intent) => intent.side === "referrer")).toMatchObject({
        status: "returned",
        returnOperation: { status: "returned", receipt: "durable-debit" },
      });
      expect(completed.find((intent) => intent.side === "recipient")?.status).toBe("granted");
      const audits = await pool.query(
        "SELECT document FROM croco_referral_audit WHERE action='benefit.returned'",
      );
      expect(audits.rows).toHaveLength(1);
      expect(audits.rows[0]?.document).toMatchObject({
        actorId: "operator",
        idempotencyKey: "return-a",
      });
      expect(await a.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
    });
  });

  it("serializes competing qualifications across program revisions with repeatable-read defaults", async () => {
    await withStores(async (pool, storeA) => {
      const base = database(pool);
      const repeatable: ReferralPgDatabase = {
        ...base,
        transaction: (work) =>
          base.transaction(async (tx) => {
            await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
            return work(tx);
          }),
      };
      const storeB = new PostgresReferralStore(repeatable);
      let arrived = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => {
        release = resolve;
      });
      const qualify: ReferralQualificationHook = async () => {
        arrived += 1;
        if (arrived === 2) release();
        await both;
        return {
          qualified: true,
          sourceEventId: "purchase",
          qualifyingAction: "purchase",
          eligibleReason: "paid",
        };
      };
      const a = serviceFor(storeA, qualify);
      const b = serviceFor(storeB, qualify);
      const seeded = await seed(a);
      const firstProgram = await storeA.getProgram(seeded.programId, 1);
      expect(firstProgram).not.toBeNull();
      await a.registerProgram({
        ...firstProgram!,
        version: 2,
        perSubjectLimit: 1,
        idempotencyKey: "revision-two",
      });
      await a.registerProgram({
        ...firstProgram!,
        id: "same-family",
        familyId: firstProgram!.familyId,
        perSubjectLimit: 1,
        idempotencyKey: "other-program",
      });
      const firstLink = await a.createReferralLink({
        programId: seeded.programId,
        programVersion: 2,
        referrer: subject("shared"),
      });
      const secondLink = await b.createReferralLink({
        programId: "same-family",
        referrer: subject("shared"),
      });
      const first = await a.claimAttribution({ token: firstLink.token, recipient: subject("one") });
      const second = await b.claimAttribution({
        token: secondLink.token,
        recipient: subject("two"),
      });
      const inputs = [
        { attributionId: first.attribution.id, recipient: subject("one") },
        { attributionId: second.attribution.id, recipient: subject("two") },
      ];
      const outcomes = await Promise.allSettled([
        a.qualifyAttribution(inputs[0]),
        b.qualifyAttribution(inputs[1]),
      ]);
      const winners = outcomes.flatMap((result, index) =>
        result.status === "fulfilled" ? [index] : [],
      );
      expect(winners).toHaveLength(1);
      const winner = winners[0];
      const loser = 1 - winner;
      expect(outcomes[loser]).toMatchObject({
        status: "rejected",
        reason: expect.any(ReferralSubjectLimitReachedProblem),
      });
      expect((await storeB.getAttribution(inputs[loser].attributionId))?.state).toBe("claimed");
      expect(await b.listBenefitIntents({ attributionId: inputs[loser].attributionId })).toEqual(
        [],
      );
      expect((await a.qualifyAttribution(inputs[winner])).state).toBe("benefits-pending");
      const fulfilled = await a.fulfillBenefits({ attributionId: inputs[winner].attributionId });
      expect(fulfilled.state).toBe("fulfilled");
      expect(await b.fulfillBenefits({ attributionId: fulfilled.id })).toEqual(fulfilled);
      const rows = await pool.query(
        "SELECT state, COUNT(*)::int AS count FROM croco_referral_attributions GROUP BY state",
      );
      expect(rows.rows).toEqual(
        expect.arrayContaining([
          { state: "claimed", count: 1 },
          { state: "fulfilled", count: 1 },
        ]),
      );
    });
  });

  it.each([
    ["referrer", "stored"],
    ["referrer", "queried"],
    ["recipient", "stored"],
    ["recipient", "queried"],
  ] as const)("counts %s receipts when additional metadata is %s", async (side, metadataOn) => {
    await withStores(async (_pool, store) => {
      const service = serviceFor(store, () => ({
        qualified: true,
        sourceEventId: "purchase",
        qualifyingAction: "purchase",
        eligibleReason: "paid",
      }));
      const seeded = await seed(service, 1);
      const decorated = { ...subject("shared"), alias: "extra metadata" };
      const firstShared = metadataOn === "stored" ? decorated : subject("shared");
      const nextShared = metadataOn === "queried" ? decorated : subject("shared");
      const firstReferrer = side === "referrer" ? firstShared : subject("other-referrer");
      const firstRecipient = side === "recipient" ? firstShared : subject("one");
      const firstLink = await service.createReferralLink({
        programId: seeded.programId,
        referrer: firstReferrer,
      });
      const nextLink = await service.createReferralLink({
        programId: seeded.programId,
        referrer: nextShared,
      });
      const first = await service.claimAttribution({
        token: firstLink.token,
        recipient: firstRecipient,
      });
      const second = await service.claimAttribution({
        token: nextLink.token,
        recipient: subject("two"),
      });
      await service.qualifyAttribution({
        attributionId: first.attribution.id,
        recipient: firstRecipient,
      });
      await service.fulfillBenefits({ attributionId: first.attribution.id });
      await expect(
        service.qualifyAttribution({
          attributionId: second.attribution.id,
          recipient: subject("two"),
        }),
      ).rejects.toBeInstanceOf(ReferralSubjectLimitReachedProblem);
      expect((await store.getAttribution(second.attribution.id))?.state).toBe("claimed");
      expect(await service.listBenefitIntents({ attributionId: second.attribution.id })).toEqual(
        [],
      );
    });
  });

  it("completes competing opposite-role qualifications with additional subject metadata", async () => {
    await withStores(async (_pool, storeA, storeB) => {
      let arrived = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => {
        release = resolve;
      });
      const qualify: ReferralQualificationHook = async () => {
        arrived += 1;
        if (arrived === 2) release();
        await both;
        return {
          qualified: true,
          sourceEventId: "purchase",
          qualifyingAction: "purchase",
          eligibleReason: "paid",
        };
      };
      const a = serviceFor(storeA, qualify);
      const b = serviceFor(storeB, qualify);
      const { programId } = await seed(a, 2);
      const decoratedA = { ...subject("a"), alias: "shown-a" };
      const decoratedB = { ...subject("b"), alias: "shown-b" };
      const firstLink = await a.createReferralLink({ programId, referrer: decoratedA });
      const secondLink = await b.createReferralLink({ programId, referrer: decoratedB });
      const first = await a.claimAttribution({ token: firstLink.token, recipient: subject("b") });
      const second = await b.claimAttribution({ token: secondLink.token, recipient: subject("a") });
      const outcomes = await Promise.all([
        a.qualifyAttribution({ attributionId: first.attribution.id, recipient: subject("b") }),
        b.qualifyAttribution({ attributionId: second.attribution.id, recipient: subject("a") }),
      ]);
      expect(outcomes.map((value) => value.state)).toEqual([
        "benefits-pending",
        "benefits-pending",
      ]);
      const intents = await a.listBenefitIntents({});
      expect(intents).toHaveLength(4);
      expect(intents.every((intent) => intent.status === "pending")).toBe(true);
    });
  });

  it("counts a qualification committed after an earlier lifecycle read under repeatable-read defaults", async () => {
    await withStores(async (pool, storeA) => {
      const verdict = {
        qualified: true as const,
        sourceEventId: "purchase",
        qualifyingAction: "purchase",
        eligibleReason: "paid",
      };
      const a = serviceFor(storeA, () => verdict);
      const { token } = await seed(a, 1);
      const first = await a.claimAttribution({ token, recipient: subject("one") });
      const second = await a.claimAttribution({ token, recipient: subject("two") });
      const base = database(pool);
      const storeB = new PostgresReferralStore({
        ...base,
        transaction: (work) =>
          base.transaction(async (tx) => {
            await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
            return work(tx);
          }),
      });
      const b = serviceFor(storeB, async () => {
        // B has already read its attribution. A commits after that read but
        // before B counts; an unchanged repeatable-read snapshot would miss A.
        await a.qualifyAttribution({
          attributionId: first.attribution.id,
          recipient: subject("one"),
        });
        return verdict;
      });
      await expect(
        b.qualifyAttribution({ attributionId: second.attribution.id, recipient: subject("two") }),
      ).rejects.toBeInstanceOf(ReferralSubjectLimitReachedProblem);
      expect((await storeB.getAttribution(second.attribution.id))?.state).toBe("claimed");
      expect(await b.listBenefitIntents({ attributionId: second.attribution.id })).toEqual([]);
    });
  });

  it("holds subject admission through transaction end even with reordered subject properties", async () => {
    await withStores(async (pool, a) => {
      let locked!: () => void;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const finish = new Promise<void>((resolve) => {
        release = resolve;
      });
      const work = a.transact(async (tx) => {
        expect(
          await tx.countSubjectReceipts("family", "cycle", subject("shared"), ["fulfilled"]),
        ).toBe(0);
        locked();
        await finish;
      });
      const base = database(pool);
      const contender = new PostgresReferralStore({
        ...base,
        transaction: (callback) =>
          base.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
            return callback(tx);
          }),
      });
      try {
        await held;
        const who = subject("shared");
        const reordered = {
          id: who.id,
          kind: who.kind,
          tenantId: who.tenantId,
          environment: who.environment,
          appId: who.appId,
        };
        await expect(
          contender.transact((tx) =>
            tx.countSubjectReceipts("family", "cycle", reordered, ["qualified"]),
          ),
        ).rejects.toMatchObject({ cause: { code: "55P03" } });
        expect(
          await contender.transact((tx) =>
            tx.countSubjectReceipts("family", "other-cycle", who, ["fulfilled"]),
          ),
        ).toBe(0);
      } finally {
        release();
        await work;
      }
      expect(
        await contender.transact((tx) =>
          tx.countSubjectReceipts("family", "cycle", subject("shared"), ["fulfilled"]),
        ),
      ).toBe(0);
    });
  });

  it("serializes recovery ownership with an operator decision that releases the budget", async () => {
    await withStores(async (pool, a, b) => {
      const service = serviceFor(a, () => ({
        qualified: true,
        sourceEventId: "purchase",
        qualifyingAction: "purchase",
        eligibleReason: "paid",
      }));
      const { token, programId } = await seed(service);
      const { attribution } = await service.claimAttribution({
        token,
        recipient: subject("recipient"),
      });
      const qualified = await service.qualifyAttribution({
        attributionId: attribution.id,
        recipient: subject("recipient"),
      });
      const intents = await service.listBenefitIntents({ attributionId: attribution.id });
      const referrer = intents.find((intent) => intent.side === "referrer")!;
      const recipient = intents.find((intent) => intent.side === "recipient")!;
      const now = new Date("2026-02-01T00:00:00Z");
      await a.transact(async (tx) => {
        await tx.compareAndSetBenefitIntent(referrer.id, ["pending"], { status: "granting" }, now);
        await tx.compareAndSetBenefitIntent(recipient.id, ["pending"], { status: "unknown" }, now);
        await tx.compareAndSetAttribution(attribution.id, [qualified.state], {
          ...qualified,
          state: "indeterminate",
        });
      });
      let read!: () => void;
      let release!: () => void;
      const readBarrier = new Promise<void>((resolve) => {
        read = resolve;
      });
      const writeBarrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const claim = a.transact(async (tx) => {
        await tx.getAttribution(attribution.id);
        read();
        await writeBarrier;
        return tx.compareAndSetBenefitIntent(
          referrer.id,
          ["granting"],
          { status: "granting", fulfillmentAttempt: 1 },
          now,
          0,
        );
      });
      await readBarrier;
      const db = database(pool);
      const timedStore = new PostgresReferralStore({
        ...db,
        transaction: (work) =>
          db.transaction(async (tx) => {
            // A native lock deadline proves contention while the recovery read remains held.
            await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
            return work(tx);
          }),
      });
      const decision = {
        attributionId: attribution.id,
        decision: "rejected" as const,
        actorId: "operator",
        reason: "verified no external grant",
      };
      try {
        await expect(
          serviceFor(timedStore).resolveIndeterminateBenefits(decision),
        ).rejects.toMatchObject({
          code: "referral-drizzle/persistence-failure",
          cause: { code: "55P03" },
        });
        expect((await b.getAttribution(attribution.id))?.state).toBe("indeterminate");
        expect(await b.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
      } finally {
        release();
        await claim;
      }
      expect((await b.getBenefitIntent(referrer.id))?.fulfillmentAttempt).toBe(1);
      expect((await serviceFor(b).resolveIndeterminateBenefits(decision)).state).toBe("rejected");
      expect(await b.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("0");
    });
  });

  it("checks attempt ownership atomically when two SQL writers read the same granting status", async () => {
    await withStores(async (pool, a) => {
      const service = serviceFor(a, () => ({
        qualified: true,
        sourceEventId: "purchase",
        qualifyingAction: "purchase",
        eligibleReason: "paid",
      }));
      const { token } = await seed(service);
      const { attribution } = await service.claimAttribution({
        token,
        recipient: subject("recipient"),
      });
      await service.qualifyAttribution({
        attributionId: attribution.id,
        recipient: subject("recipient"),
      });
      const intent = (await service.listBenefitIntents({ attributionId: attribution.id })).find(
        (entry) => entry.side === "referrer",
      )!;
      const now = new Date("2026-02-01T00:00:00Z");
      await a.transact((tx) =>
        tx.compareAndSetBenefitIntent(intent.id, ["pending"], { status: "granting" }, now),
      );
      let bothRead!: () => void;
      let release!: () => void;
      const readBarrier = new Promise<void>((resolve) => {
        bothRead = resolve;
      });
      const writeBarrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      const db = database(pool);
      const racing = new PostgresReferralStore({
        ...db,
        transaction: (work) =>
          db.transaction((tx) =>
            work({
              execute: async (statement) => {
                const query = dialect.sqlToQuery(statement);
                const result = await tx.execute(statement);
                if (
                  query.sql.includes(
                    "SELECT document FROM croco_referral_benefit_intents WHERE intent_id",
                  )
                ) {
                  if (++reads === 2) bothRead();
                  if (reads <= 2) await writeBarrier;
                }
                return result;
              },
            }),
          ),
      });
      const writes = [1, 2].map((attempt) =>
        racing
          .transact((tx) =>
            tx.compareAndSetBenefitIntent(
              intent.id,
              ["granting"],
              { status: "granting", fulfillmentAttempt: attempt },
              now,
              0,
            ),
          )
          .catch((error: unknown) => {
            bothRead();
            release();
            throw error;
          }),
      );
      const resultsPromise = Promise.allSettled(writes);
      await readBarrier;
      release();
      const results = await resultsPromise;
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected").map((result) => result.reason),
      ).toEqual([expect.any(ReferralAttributionStateConflictProblem)]);
      const winner = results.find((result) => result.status === "fulfilled");
      expect((await a.getBenefitIntent(intent.id))?.fulfillmentAttempt).toBe(
        winner?.status === "fulfilled" ? winner.value.fulfillmentAttempt : undefined,
      );
    });
  });

  it("fences overlapping recovery and stale completions across PostgreSQL connections", async () => {
    await withStores(async (_pool, a, b) => {
      let start!: () => void;
      let finish!: () => void;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const release = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let first = true;
      const calls: string[] = [];
      const payments = new Map<string, string>();
      const fulfillment: ReferralFulfillmentPort = {
        check: async () => null,
        fulfill: async ({ idempotencyKey, intent }) => {
          calls.push(idempotencyKey);
          const grantRef = payments.get(idempotencyKey) ?? `grant:${idempotencyKey}`;
          payments.set(idempotencyKey, grantRef);
          if (intent.side === "referrer" && first) {
            first = false;
            start();
            await release;
            return { outcome: "unknown", reason: "late lost response" };
          }
          return { outcome: "granted", grantRef };
        },
      };
      const recover = (store: PostgresReferralStore) =>
        new ReferralService({
          store,
          tokens: {
            generateToken: () => randomUUID(),
            hashToken: (token) => createHash("sha256").update(token).digest("hex"),
          },
          novelty: () => ({ novelty: "new", reason: "signup" }),
          qualification: () => ({
            qualified: true,
            sourceEventId: "purchase",
            qualifyingAction: "purchase",
            eligibleReason: "paid",
          }),
          fulfillment,
          clock: () => new Date("2026-02-01T00:00:00Z"),
        });
      const service = recover(a);
      const { token, programId } = await seed(service);
      const { attribution } = await service.claimAttribution({
        token,
        recipient: subject("recipient"),
      });
      await service.qualifyAttribution({
        attributionId: attribution.id,
        recipient: subject("recipient"),
      });
      const intents = await service.listBenefitIntents({ attributionId: attribution.id });
      const referrer = intents.find((intent) => intent.side === "referrer")!;
      await a.transact((tx) =>
        tx.compareAndSetBenefitIntent(
          referrer.id,
          ["pending"],
          { status: "granting" },
          new Date("2026-02-01Z"),
        ),
      );
      const old = recover(a).reconcileBenefits({ attributionId: attribution.id });
      await started;
      try {
        expect((await recover(b).reconcileBenefits({ attributionId: attribution.id })).state).toBe(
          "fulfilled",
        );
      } finally {
        finish();
        await old;
      }
      expect((await b.getBenefitIntent(referrer.id))?.status).toBe("granted");
      expect((await b.getAttribution(attribution.id))?.state).toBe("fulfilled");
      expect(payments.size).toBe(2);
      expect(calls.filter((key) => key === referrer.idempotencyKey)).toHaveLength(2);
      expect(await b.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
      const recipient = intents.find((intent) => intent.side === "recipient")!;
      await expect(
        b.transact((tx) =>
          tx.compareAndSetBenefitIntent(
            recipient.id,
            ["granted"],
            { status: "unknown" },
            new Date("2026-02-01Z"),
            0,
          ),
        ),
      ).rejects.toBeInstanceOf(ReferralAttributionStateConflictProblem);
      expect((await b.getBenefitIntent(recipient.id))?.status).toBe("granted");
    });
  });

  it("caps concurrent reserves, replays logical keys, and recovers pending attributions", async () => {
    const require = createRequire(import.meta.url);
    const { Pool: PgPool } = require("pg") as {
      Pool: new (options: { connectionString: string; max?: number }) => Pool;
    };
    const poolA = new PgPool({ connectionString: url as string, max: 2 });
    const poolB = new PgPool({ connectionString: url as string, max: 2 });
    const migration = readFileSync(
      new URL("../../migrations/0001_referrals.up.sql", import.meta.url),
      "utf8",
    );
    try {
      await poolA.query(migration);
      const storeA = new PostgresReferralStore(database(poolA));
      const storeB = new PostgresReferralStore(database(poolB));
      const programId = `referral-${randomUUID()}`;
      const serviceFor = (store: PostgresReferralStore): ReferralService =>
        new ReferralService({
          store,
          tokens: {
            generateToken: () => randomUUID().replaceAll("-", ""),
            hashToken: (token: string) => createHash("sha256").update(token).digest("hex"),
          },
          novelty: () => ({ novelty: "new", reason: "synthetic live evidence" }),
          qualification: () => ({
            qualified: true,
            sourceEventId: "event-live",
            qualifyingAction: "first-purchase",
            eligibleReason: "synthetic live evidence",
          }),
          fulfillment: fulfillmentOk(),
          clock: () => new Date("2026-02-01T00:00:00Z"),
        });
      const serviceA = serviceFor(storeA);
      const serviceB = serviceFor(storeB);
      const now = new Date("2026-02-01T00:00:00Z");
      await serviceA.registerProgram({
        id: programId,
        version: 1,
        benefitCycleId: "cycle-live",
        conversionWindowMs: 30 * 24 * 60 * 60 * 1000,
        qualifyingAction: "first-purchase",
        referrerBenefit: { kind: "trial-credits", creditAmount: "5" },
        recipientBenefit: { kind: "trial-credits", creditAmount: "5" },
        startsAt: new Date("2026-01-01T00:00:00Z"),
        endsAt: new Date("2026-12-31T00:00:00Z"),
        perSubjectLimit: 1,
        budgetTotal: "10",
        budgetPerAttribution: "10",
        actorId: "operator-live",
        reason: "live budget evidence",
        idempotencyKey: `program:${programId}:1`,
      });
      const linkA = await serviceA.createReferralLink({
        programId,
        referrer: subject("referrer-live-a"),
        now,
      });
      const linkB = await serviceB.createReferralLink({
        programId,
        referrer: subject("referrer-live-b"),
        now,
      });
      const winner = await Promise.allSettled([
        serviceA.claimAttribution({
          token: linkA.token,
          recipient: subject("recipient-live"),
          now,
        }),
        serviceB.claimAttribution({
          token: linkB.token,
          recipient: subject("recipient-live"),
          now,
        }),
      ]);
      const fulfilled = winner.filter((entry) => entry.status === "fulfilled");
      expect(fulfilled).toHaveLength(1);
      const attributionId =
        fulfilled[0].status === "fulfilled" ? fulfilled[0].value.attribution.id : "";
      await serviceA.qualifyAttribution({
        attributionId,
        recipient: subject("recipient-live"),
        now,
      });
      const fulfilledAttribution = await serviceA.fulfillBenefits({ attributionId, now });
      expect(fulfilledAttribution.state).toBe("fulfilled");
      const other = await serviceB.createReferralLink({
        programId,
        referrer: subject("referrer-live-c"),
        now,
      });
      await expect(
        serviceB.claimAttribution({
          token: other.token,
          recipient: subject("recipient-other"),
          now,
        }),
      ).rejects.toBeInstanceOf(ReferralBudgetExhaustedProblem);
      const pending = await serviceA.recoverPendingAttributions({});
      expect(pending.map((entry) => entry.id)).not.toContain(attributionId);
    } finally {
      const cleanup = readFileSync(
        new URL("../../migrations/0001_referrals.down.sql", import.meta.url),
        "utf8",
      );
      await poolA.query(cleanup).catch(() => undefined);
      await poolA.end().catch(() => undefined);
      await poolB.end().catch(() => undefined);
    }
  });
  it("commits rejected state, releases only its budget, and records one audit across retries", async () => {
    await withStores(async (pool, store) => {
      const service = serviceFor(store);
      const { programId, token } = await seed(service);
      const claim = await service.claimAttribution({
        token,
        recipient: subject("rejected"),
        attributionId: "rejected",
      });
      await service.claimAttribution({ token, recipient: subject("still-reserved") });
      await expect(
        service.qualifyAttribution({
          attributionId: claim.attribution.id,
          recipient: subject("rejected"),
        }),
      ).rejects.toBeInstanceOf(ReferralQualificationRejectedProblem);
      expect(await store.getAttribution("rejected")).toMatchObject({ state: "rejected" });
      expect(await store.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
      await expect(
        service.qualifyAttribution({ attributionId: "rejected", recipient: subject("rejected") }),
      ).rejects.toBeInstanceOf(ReferralAttributionStateConflictProblem);
      expect(await store.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
      const audits = await pool.query(
        "SELECT action FROM croco_referral_audit WHERE target_id = $1 AND action = 'attribution.rejected'",
        ["rejected"],
      );
      expect(audits.rows).toHaveLength(1);
    });
  });

  it.each([
    { driver: "direct node-postgres", createDatabase: database },
    { driver: "Drizzle node-postgres", createDatabase: (pool: Pool) => drizzle(pool) },
  ])("persists and replays the competing held claim with $driver", async ({ createDatabase }) => {
    await withStores(async (pool, storeA, storeB) => {
      // Both callers must see no first claim before either inserts.
      let arrivals = 0;
      let release: () => void = () => undefined;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const racingService = (store: PostgresReferralStore) =>
        new ReferralService({
          store,
          tokens: {
            generateToken: () => randomUUID(),
            hashToken: (token) => createHash("sha256").update(token).digest("hex"),
          },
          novelty: async () => {
            arrivals += 1;
            if (arrivals === 2) release();
            await barrier;
            return { novelty: "new", reason: "new signup" };
          },
          fulfillment: fulfillmentOk(),
          clock: () => new Date("2026-02-01T00:00:00Z"),
        });
      const serviceA = racingService(storeA);
      const serviceB = racingService(storeB);
      const { programId, token } = await seed(serviceA);
      const second = await serviceB.createReferralLink({
        programId,
        referrer: subject("other-referrer"),
      });
      const inputs = [
        { token, recipient: subject("race"), attributionId: "race-a" },
        { token: second.token, recipient: subject("race"), attributionId: "race-b" },
      ];
      const results = await Promise.allSettled([
        serviceA.claimAttribution(inputs[0]),
        serviceB.claimAttribution(inputs[1]),
      ]);
      expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
      const loser = results[0].status === "rejected" ? 0 : 1;
      expect(results[loser]).toMatchObject({
        status: "rejected",
        reason: expect.any(ReferralDuplicateClaimProblem),
      });
      expect(await storeA.getAttribution(inputs[loser].attributionId)).toMatchObject({
        state: "held",
        holdReason: "duplicate-claim",
      });
      const winner = await storeA.getAttribution(inputs[1 - loser].attributionId);
      expect(winner).toMatchObject({
        state: "claimed",
        referrer: { id: loser === 0 ? "other-referrer" : "referrer" },
      });
      await expect(
        serviceFor(storeB).qualifyAttribution({
          attributionId: inputs[loser].attributionId,
          recipient: subject("race"),
        }),
      ).rejects.toBeInstanceOf(ReferralDuplicateClaimProblem);
      const replay = await serviceFor(storeB).claimAttribution(inputs[loser]);
      expect(replay).toMatchObject({
        created: false,
        firstValid: false,
        attribution: { state: "held" },
      });
      expect(
        await storeA.transact((tx) =>
          tx.getFirstAttributionForRecipient(programId, subject("race")),
        ),
      ).toEqual(winner);
      expect(await storeA.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
      const audits = await pool.query(
        "SELECT action FROM croco_referral_audit WHERE target_id = $1 AND action = 'attribution.held-duplicate'",
        [inputs[loser].attributionId],
      );
      expect(audits.rows).toHaveLength(1);
    }, createDatabase);
  });

  it.each([
    { constraint: "UNIQUE (link_id)", code: "23505" },
    { constraint: "CHECK (state <> 'claimed')", code: "23514" },
  ])(
    "reports a $constraint attribution failure as a persistence failure",
    async ({ constraint, code }) => {
      await withStores(
        async (pool, store) => {
          const service = serviceFor(store);
          const { programId, token } = await seed(service);
          if (code === "23505") {
            await service.claimAttribution({ token, recipient: subject("first-recipient") });
          }
          await pool.query(
            `ALTER TABLE croco_referral_attributions ADD CONSTRAINT unrelated_attribution_constraint ${constraint}`,
          );

          await expect(
            service.claimAttribution({
              token,
              recipient: subject("second-recipient"),
              attributionId: "failed-attribution",
            }),
          ).rejects.toMatchObject({
            code: "referral-drizzle/persistence-failure",
            cause: { cause: { code, constraint: "unrelated_attribution_constraint" } },
          });
          expect(await store.getAttribution("failed-attribution")).toBeNull();
          expect(await store.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe(
            code === "23505" ? "10" : "0",
          );
        },
        (pool) => drizzle(pool),
      );
    },
  );

  it("rolls back rejected state and budget release when its SQL audit write fails", async () => {
    await withStores(async (pool, store) => {
      const service = serviceFor(store);
      const { programId, token } = await seed(service);
      await service.claimAttribution({
        token,
        recipient: subject("sql-failure"),
        attributionId: "sql-failure",
      });
      // A real SQL constraint failure after the state and budget writes.
      await pool.query(
        "ALTER TABLE croco_referral_audit ADD CONSTRAINT reject_test_audit CHECK (action <> 'attribution.rejected')",
      );
      await expect(
        service.qualifyAttribution({
          attributionId: "sql-failure",
          recipient: subject("sql-failure"),
        }),
      ).rejects.toBeInstanceOf(ReferralPersistenceProblem);
      expect(await store.getAttribution("sql-failure")).toMatchObject({ state: "claimed" });
      expect(await store.transact((tx) => tx.readBudgetReserved(programId, 1))).toBe("10");
      const audits = await pool.query(
        "SELECT action FROM croco_referral_audit WHERE target_id = $1 AND action = 'attribution.rejected'",
        ["sql-failure"],
      );
      expect(audits.rows).toHaveLength(0);
    });
  });
});
