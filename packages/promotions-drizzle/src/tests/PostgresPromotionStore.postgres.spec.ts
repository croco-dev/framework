import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { PostgresPromotionStore, PromotionPersistenceProblem } from "../index";
import type { PromotionPgDatabase, PromotionPgExecutor } from "../index";
import { claimFingerprint, OfferService } from "@croco/promotions-core";
import {
  InvalidOfferPolicyProblem,
  OfferBudgetExhaustedProblem,
  OfferClaimStateConflictProblem,
  OfferDuplicateClaimProblem,
  OfferStackingConflictProblem,
  OfferSubjectLimitReachedProblem,
} from "@croco/promotions-core";
import type {
  ListClaimsPageFilter,
  OfferFulfillmentPort,
  OfferQuote,
  OfferSubject,
} from "@croco/promotions-core";

const url = process.env.PROMOTIONS_TEST_DATABASE_URL;
const dialect = new PgDialect();

type Client = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};
type Pool = Client & {
  connect(): Promise<Client & { release(): void }>;
  end(): Promise<void>;
};

function database(
  pool: Pool,
  afterQuery?: (text: string, client: Client) => Promise<void>,
  repeatableRead = false,
): PromotionPgDatabase {
  function executor(client: Client): PromotionPgExecutor {
    return {
      execute: async (statement) => {
        const query = dialect.sqlToQuery(statement);
        const result = await client.query(query.sql, query.params);
        await afterQuery?.(query.sql, client);
        return result;
      },
    };
  }
  return {
    ...executor(pool),
    transaction: async (work) => {
      const client = await pool.connect();
      try {
        await client.query(repeatableRead ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN");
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

describe.skipIf(!url)("PostgreSQL promotion budgets and claim recovery", () => {
  it("processes disjoint expiry batches that release the same policy budgets", async () => {
    const require = createRequire(import.meta.url);
    const { Pool: PgPool } = require("pg") as {
      Pool: new (options: { connectionString: string }) => Pool;
    };
    const pool = new PgPool({ connectionString: url as string });
    const resume = latch();
    let pauseBeforeSecondBudget = false;
    let secondPid = 0;
    const store = new PostgresPromotionStore(
      database(pool, async (text) => {
        if (pauseBeforeSecondBudget && text.includes("SET budget_reserved =")) {
          pauseBeforeSecondBudget = false;
          await resume.promise;
        }
      }),
    );
    const competingStore = new PostgresPromotionStore(
      database(pool, async (text, client) => {
        if (text.includes("SET TRANSACTION ISOLATION LEVEL")) {
          const pid = await client.query("SELECT pg_backend_pid() AS pid");
          secondPid = Number(pid.rows[0]?.pid);
        }
      }),
    );
    const start = new Date("2026-10-01T00:00:00Z");
    const earlyCutoff = new Date(start.getTime() + 120_000);
    const lateCutoff = new Date(start.getTime() + 240_000);
    const subject: OfferSubject = {
      appId: "shop",
      environment: "test",
      tenantId: "tenant-a",
      kind: "customer",
      id: "one",
    };
    const fulfillment: OfferFulfillmentPort = {
      fulfill: async () => ({ outcome: "granted", grantRef: "grant" }),
      check: async () => null,
    };
    const service = new OfferService({ store, fulfillment, clock: () => start });
    const competitor = new OfferService({
      store: competingStore,
      fulfillment,
      clock: () => start,
    });
    await pool.query(
      readFileSync(new URL("../../migrations/0001_promotions.up.sql", import.meta.url), "utf8"),
    );
    const sweeps: Promise<unknown>[] = [];
    try {
      for (const id of ["a", "b"]) {
        await service.registerPolicy({
          id,
          version: 1,
          benefitCycleId: "cycle",
          benefit: { kind: "trial-credits", creditAmount: "30", walletKey: "trial" },
          eligibility: { revision: "r1" },
          startsAt: start,
          endsAt: new Date("2026-12-31T00:00:00Z"),
          perSubjectLimit: 6,
          budget: { total: "150", perClaim: "30" },
          actorId: "operator",
          reason: "expiry batching",
          idempotencyKey: id,
        });
      }
      for (const [id, policyId, quoteTtlMs] of [
        ["00-active", "a", 300_000],
        ["10-old-b", "b", 240_000],
        ["20-old-a", "a", 180_000],
        ["30-new-a", "a", 120_000],
        ["40-new-b", "b", 60_000],
        ["50-new-c", "a", 90_000],
      ] as const) {
        const quote = await service.quoteOffer({
          policy: { id: policyId, version: 1 },
          subject,
          now: start,
          quoteTtlMs,
        });
        await service.reserveClaim({
          quoteId: quote.id,
          subject,
          logicalKey: id,
          claimId: id,
          now: start,
        });
      }
      await expect(
        service.expireOverdueClaims({ now: new Date(-8_640_000_000_000_000), limit: 2 }),
      ).resolves.toEqual([]);

      pauseBeforeSecondBudget = true;
      const early = service.expireOverdueClaims({ now: earlyCutoff, limit: 2 });
      const earlyResult = Promise.allSettled([early]);
      sweeps.push(earlyResult);
      await vi.waitFor(() => expect(pauseBeforeSecondBudget).toBe(false));

      const late = competitor.expireOverdueClaims({ now: lateCutoff, limit: 2 });
      const lateResult = Promise.allSettled([late]);
      sweeps.push(lateResult);
      await vi.waitFor(async () => {
        expect(secondPid).toBeGreaterThan(0);
        const blocked = await pool.query("SELECT cardinality(pg_blocking_pids($1)) AS count", [
          secondPid,
        ]);
        expect(Number(blocked.rows[0]?.count)).toBeGreaterThan(0);
      });
      resume.release();

      await expect(early).resolves.toMatchObject([{ id: "30-new-a" }, { id: "40-new-b" }]);
      await expect(late).resolves.toMatchObject([{ id: "10-old-b" }, { id: "20-old-a" }]);
      await expect(
        service.expireOverdueClaims({ now: lateCutoff, limit: 2 }),
      ).resolves.toMatchObject([{ id: "50-new-c", state: "expired" }]);
      expect((await store.getClaim("00-active"))?.state).toBe("reserved");
      expect(await store.transact((tx) => tx.readBudgetReserved("a", 1))).toBe("30");
      expect(await store.transact((tx) => tx.readBudgetReserved("b", 1))).toBe("0");
      const audits = await pool.query(
        "SELECT target_id FROM croco_promotion_audit WHERE action = 'claim.expired' ORDER BY target_id",
      );
      expect(audits.rows.map((row) => row.target_id)).toEqual([
        "10-old-b",
        "20-old-a",
        "30-new-a",
        "40-new-b",
        "50-new-c",
      ]);
      expect(await service.expireOverdueClaims({ now: lateCutoff, limit: 2 })).toEqual([]);
    } finally {
      resume.release();
      await Promise.all(sweeps);
      await pool.query(
        readFileSync(new URL("../../migrations/0001_promotions.down.sql", import.meta.url), "utf8"),
      );
      await pool.end();
    }
  });

  it("advances past unresolved claims in claim creation order", async () => {
    const require = createRequire(import.meta.url);
    const { Pool: PgPool } = require("pg") as {
      Pool: new (options: { connectionString: string }) => Pool;
    };
    const pool = new PgPool({ connectionString: url as string });
    const now = new Date("9999-12-31T23:59:59.999Z");
    const subject: OfferSubject = {
      appId: "shop",
      environment: "test",
      tenantId: "tenant-a",
      kind: "customer",
      id: "customer-1",
    };
    const store = new PostgresPromotionStore(database(pool));
    const service = new OfferService({
      store,
      fulfillment: {
        fulfill: async () => ({ outcome: "unknown", reason: "receipt unavailable" }),
        check: async () => null,
      },
      clock: () => now,
    });
    try {
      await pool.query(
        readFileSync(new URL("../../migrations/0001_promotions.up.sql", import.meta.url), "utf8"),
      );
      await service.registerPolicy({
        id: "trial",
        version: 1,
        benefitCycleId: "2026-q4",
        benefit: { kind: "trial-credits", creditAmount: "30", walletKey: "trial" },
        eligibility: { revision: "r1" },
        startsAt: new Date("9999-12-01T00:00:00Z"),
        endsAt: new Date("+010000-02-01T00:00:00Z"),
        perSubjectLimit: 4,
        budget: { total: "120", perClaim: "30" },
        actorId: "operator-1",
        reason: "postgres recovery proof",
        idempotencyKey: "trial-v1",
      });
      const quote = await service.quoteOffer({ policy: { id: "trial", version: 1 }, subject, now });
      const reserve = (claimId: string, createdAt: Date) =>
        service.reserveClaim({
          quoteId: quote.id,
          subject,
          logicalKey: claimId,
          claimId,
          now: createdAt,
        });
      const boundary = new Date(now.getTime() + 1);
      const { claim: later } = await reserve("later", new Date(now.getTime() + 2));
      const invalidClaim = {
        ...later,
        id: "oldest",
        logicalKey: "oldest",
        createdAt: new Date(Number.NaN),
      };
      await store.transact(async (tx) => {
        await expect(
          tx.saveClaim(invalidClaim, claimFingerprint(invalidClaim)),
        ).rejects.toBeInstanceOf(PromotionPersistenceProblem);
      });
      await expect(store.getClaim(invalidClaim.id)).resolves.toBeNull();
      await reserve("\u{10000}", boundary);
      await store.transact((tx) =>
        tx.compareAndSetClaimState("\u{10000}", ["reserved"], "fulfilling", {}, boundary),
      );
      const attemptedAt = new Date(now.getTime() + 3);
      for (const [id, createdAt] of [
        ["\uE000", boundary],
        ["oldest", now],
      ] as const) {
        await reserve(id, createdAt);
        expect((await service.fulfillClaim({ claimId: id, now: attemptedAt })).state).toBe(
          "indeterminate",
        );
      }

      const first = await service.recoverPendingClaims({ limit: 2 });
      const next = { limit: 2, after: first.at(-1) };
      const second = await service.recoverPendingClaims(next);
      expect(second.map(({ id, state }) => ({ id, state }))).toEqual([
        { id: "\u{10000}", state: "fulfilling" },
        { id: "later", state: "reserved" },
      ]);
      expect(first.map(({ id, state }) => ({ id, state }))).toEqual([
        { id: "oldest", state: "indeterminate" },
        { id: "\uE000", state: "indeterminate" },
      ]);
      const complete = { limit: 2, after: second.at(-1) };
      expect(await service.recoverPendingClaims(complete)).toEqual([]);
      expect(await store.listClaimsPage({ states: [] })).toEqual([]);
      await expect(store.listClaimsPage({ states: [], limit: 0 })).rejects.toBeInstanceOf(
        InvalidOfferPolicyProblem,
      );
      for (const after of [
        { id: "later", createdAt: new Date(Number.NaN) },
        { id: "later", createdAt: now.toISOString() },
        { createdAt: now },
        null,
      ]) {
        await expect(
          service.recoverPendingClaims({ after: after as ListClaimsPageFilter["after"] }),
        ).rejects.toBeInstanceOf(InvalidOfferPolicyProblem);
      }
    } finally {
      await pool.query(
        readFileSync(new URL("../../migrations/0001_promotions.down.sql", import.meta.url), "utf8"),
      );
      await pool.end();
    }
  });

  it("caps concurrent reserves, replays logical keys, and recovers pending claims", async () => {
    const require = createRequire(import.meta.url);
    const { Pool: PgPool } = require("pg") as {
      Pool: new (options: { connectionString: string; max?: number }) => Pool;
    };
    const poolA = new PgPool({ connectionString: url as string, max: 2 });
    const poolB = new PgPool({ connectionString: url as string, max: 2 });
    const migration = readFileSync(
      new URL("../../migrations/0001_promotions.up.sql", import.meta.url),
      "utf8",
    );
    const down = readFileSync(
      new URL("../../migrations/0001_promotions.down.sql", import.meta.url),
      "utf8",
    );
    await poolA.query(migration);
    const now = new Date("2026-09-29T00:00:00Z");
    const subject: OfferSubject = {
      appId: "shop",
      environment: "test",
      tenantId: "tenant-a",
      kind: "customer",
      id: "customer-1",
    };
    const grants: string[] = [];
    const port: OfferFulfillmentPort = {
      fulfill: async ({ idempotencyKey, claim }) => {
        grants.push(idempotencyKey);
        return { outcome: "granted", grantRef: `grant:${claim.id}` };
      },
      check: async () => null,
    };
    const serviceA = new OfferService({
      store: new PostgresPromotionStore(database(poolA)),
      fulfillment: port,
      clock: () => new Date(now.getTime()),
    });
    try {
      const policyId = `trial-${randomUUID()}`;
      await serviceA.registerPolicy({
        id: policyId,
        version: 1,
        benefitCycleId: "2026-q4",
        benefit: { kind: "trial-credits", creditAmount: "30", walletKey: "trial" },
        eligibility: { revision: "r1" },
        startsAt: new Date("2026-09-01T00:00:00Z"),
        endsAt: new Date("2026-12-31T00:00:00Z"),
        perSubjectLimit: 10,
        budget: { total: "100", perClaim: "30" },
        actorId: "operator-1",
        reason: "postgres budget proof",
        idempotencyKey: `policy-${policyId}`,
      });
      const quote = await serviceA.quoteOffer({
        policy: { id: policyId, version: 1 },
        subject,
        now,
      });
      const serviceB = new OfferService({
        store: new PostgresPromotionStore(database(poolB)),
        fulfillment: port,
        clock: () => new Date(now.getTime()),
      });
      const attempts = await Promise.allSettled(
        ["a", "b", "c", "d"].map((key, index) =>
          (index % 2 === 0 ? serviceA : serviceB).reserveClaim({
            quoteId: quote.id,
            subject,
            logicalKey: `${policyId}:${key}`,
            now,
          }),
        ),
      );
      expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(3);
      const exhausted = attempts.filter((result) => result.status === "rejected");
      expect(exhausted).toHaveLength(1);
      if (exhausted[0]?.status === "rejected") {
        expect(exhausted[0].reason).toBeInstanceOf(OfferBudgetExhaustedProblem);
      }
      const replayed = await serviceB.reserveClaim({
        quoteId: quote.id,
        subject,
        logicalKey: `${policyId}:a`,
        now,
      });
      expect(replayed.created).toBe(false);
      const pending = await serviceA.recoverPendingClaims({ limit: 10 });
      expect(pending.length).toBeGreaterThanOrEqual(3);
      const fulfilled = await serviceA.fulfillClaim({ claimId: pending[0]?.id ?? "", now });
      expect(fulfilled.state).toBe("fulfilled");
      expect(grants).toHaveLength(1);
      const reread = await serviceB.getClaim(pending[0]?.id ?? "");
      expect(reread?.state).toBe("fulfilled");
      expect(reread?.grantRef).toBe(`grant:${pending[0]?.id ?? ""}`);
    } finally {
      await poolA.query(down);
      await poolA.end();
      await poolB.end();
    }
  });
});

function latch() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(!url)("PostgreSQL quote identity", () => {
  it("rejects the competing quote and replays the winner's original terms", async () => {
    const require = createRequire(import.meta.url);
    const { Pool: PgPool } = require("pg") as {
      Pool: new (options: { connectionString: string; max: number }) => Pool;
    };
    const pool = new PgPool({ connectionString: url as string, max: 3 });
    const releaseInsert = latch();
    let firstInserted = false;
    let secondPid = 0;
    const storeA = new PostgresPromotionStore(
      database(pool, async (text) => {
        if (text.includes("INSERT INTO croco_promotion_quotes")) {
          firstInserted = true;
          await releaseInsert.promise;
        }
      }),
    );
    const storeB = new PostgresPromotionStore(
      database(
        pool,
        async (text, client) => {
          if (text.includes("SET TRANSACTION ISOLATION LEVEL")) {
            const result = await client.query("SELECT pg_backend_pid() AS pid");
            secondPid = Number(result.rows[0]?.pid);
          }
        },
        true,
      ),
    );
    const fulfillment: OfferFulfillmentPort = {
      fulfill: async () => ({ outcome: "granted", grantRef: "unused" }),
      check: async () => null,
    };
    const now = new Date("2026-10-01T00:00:00Z");
    const subject: OfferSubject = {
      appId: "shop",
      environment: "test",
      tenantId: "tenant-a",
      kind: "customer",
      id: "one",
    };
    const serviceA = new OfferService({ store: storeA, fulfillment, clock: () => now });
    const serviceB = new OfferService({ store: storeB, fulfillment, clock: () => now });
    const input = {
      quoteId: "concurrent-quote",
      policy: { id: "first", version: 1 },
      subject,
      quoteTtlMs: 60_000,
      now,
    };
    let outcomes: Promise<PromiseSettledResult<OfferQuote>[]> | undefined;
    let createdTables = false;
    try {
      await pool.query(
        readFileSync(new URL("../../migrations/0001_promotions.up.sql", import.meta.url), "utf8"),
      );
      createdTables = true;
      await serviceA.registerPolicy({
        ...input.policy,
        benefitCycleId: "cycle",
        benefit: { kind: "trial-credits", creditAmount: "30", walletKey: "trial" },
        eligibility: { revision: "r1" },
        startsAt: now,
        endsAt: new Date("2026-12-31T00:00:00Z"),
        perSubjectLimit: 5,
        budget: { total: "150", perClaim: "30" },
        actorId: "operator",
        reason: "quote identity",
        idempotencyKey: "policy-first",
      });
      const first = serviceA.quoteOffer(input);
      const firstResult = Promise.allSettled([first]);
      outcomes = firstResult;
      await vi.waitFor(() => expect(firstInserted).toBe(true));
      const second = serviceB.quoteOffer({
        ...input,
        subject: { ...subject, tenantId: "tenant-b" },
      });
      outcomes = Promise.allSettled([first, second]);
      await vi.waitFor(async () => {
        expect(secondPid).toBeGreaterThan(0);
        const blocked = await pool.query("SELECT cardinality(pg_blocking_pids($1)) AS count", [
          secondPid,
        ]);
        expect(Number(blocked.rows[0]?.count)).toBeGreaterThan(0);
      });
      releaseInsert.release();
      const original = await first;
      expect(await outcomes).toEqual([
        { status: "fulfilled", value: original },
        {
          status: "rejected",
          reason: expect.objectContaining({ code: "promotions-core/quote-conflict" }),
        },
      ]);
      await expect(serviceB.getQuote(input.quoteId)).resolves.toEqual(original);
      await expect(
        serviceB.quoteOffer({ ...input, now: new Date(now.getTime() + 5_000) }),
      ).resolves.toEqual(original);
      const { claim } = await serviceB.reserveClaim({
        quoteId: original.id,
        subject,
        logicalKey: "accepted-original",
        now,
      });
      expect(claim).toMatchObject({ subject, faceAmount: "30", policyVersion: 1 });
    } finally {
      releaseInsert.release();
      await outcomes;
      try {
        if (createdTables) {
          await pool.query(
            readFileSync(
              new URL("../../migrations/0001_promotions.down.sql", import.meta.url),
              "utf8",
            ),
          );
        }
      } finally {
        await pool.end();
      }
    }
  });
});

describe.skipIf(!url)("PostgreSQL promotion expiry admission", () => {
  const expiryAdmissionRaces = [
    "fulfill first",
    "sweep first",
    "admitted first",
    "expires while waiting",
    "overlapping sweeps",
  ] as const;
  it.each(expiryAdmissionRaces)(
    "serializes %s with a competing transaction that attempts to change the same reservation",
    async (scenario) => {
      const require = createRequire(import.meta.url);
      const { Pool: PgPool } = require("pg") as {
        Pool: new (options: { connectionString: string; max: number }) => Pool;
      };
      const poolA = new PgPool({ connectionString: url as string, max: 1 });
      const poolB = new PgPool({ connectionString: url as string, max: 1 });
      const observer = new PgPool({ connectionString: url as string, max: 1 });
      const resume = latch();
      let armed = false;
      let secondPid = 0;
      const storeA = new PostgresPromotionStore(
        database(poolA, async (text) => {
          if (armed && text.includes("WHERE claim_id =") && text.includes("FOR UPDATE")) {
            armed = false;
            await resume.promise;
          }
        }),
      );
      const storeB = new PostgresPromotionStore(
        database(poolB, async (_text, client) => {
          const pid = await client.query("SELECT pg_backend_pid() AS pid");
          secondPid = Number(pid.rows[0]?.pid);
        }),
      );
      const start = new Date("2026-10-01T00:00:00Z");
      const expiry = new Date(start.getTime() + 60_000);
      let clock =
        scenario === "admitted first" || scenario === "expires while waiting"
          ? new Date(expiry.getTime() - 1)
          : expiry;
      const subject: OfferSubject = {
        appId: "shop",
        environment: "test",
        tenantId: "tenant-a",
        kind: "customer",
        id: "one",
      };
      const grants: string[] = [];
      const port: OfferFulfillmentPort = {
        fulfill: async ({ claim, idempotencyKey }) => {
          grants.push(idempotencyKey);
          return { outcome: "granted", grantRef: `grant:${claim.id}` };
        },
        check: async () => null,
      };
      const serviceA = new OfferService({ store: storeA, fulfillment: port, clock: () => clock });
      const serviceB = new OfferService({ store: storeB, fulfillment: port, clock: () => clock });
      let first: Promise<unknown> | undefined;
      let second: Promise<unknown> | undefined;
      await observer.query(
        readFileSync(new URL("../../migrations/0001_promotions.up.sql", import.meta.url), "utf8"),
      );
      try {
        await serviceA.registerPolicy({
          id: "expiry",
          version: 1,
          benefitCycleId: "cycle",
          benefit: { kind: "trial-credits", creditAmount: "30", walletKey: "trial" },
          eligibility: { revision: "r1" },
          startsAt: start,
          endsAt: new Date("2026-12-31T00:00:00Z"),
          perSubjectLimit: 10,
          budget: { total: "300", perClaim: "30" },
          actorId: "operator",
          reason: "expiry race",
          idempotencyKey: "policy-expiry",
        });
        const quote = await serviceA.quoteOffer({
          policy: { id: "expiry", version: 1 },
          subject,
          now: start,
          quoteTtlMs: 60_000,
        });
        const { claim } = await serviceA.reserveClaim({
          quoteId: quote.id,
          subject,
          logicalKey: "expires",
          now: start,
        });
        const survivor = await serviceA.quoteOffer({
          policy: { id: "expiry", version: 1 },
          subject,
          now: start,
          quoteTtlMs: 120_000,
        });
        await serviceA.reserveClaim({
          quoteId: survivor.id,
          subject,
          logicalKey: "survivor",
          now: start,
        });
        armed = true;
        first =
          scenario === "expires while waiting"
            ? storeA.transact((tx) => tx.getClaim(claim.id))
            : scenario === "sweep first" || scenario === "overlapping sweeps"
              ? serviceA.expireOverdueClaims({ now: expiry })
              : serviceA.fulfillClaim({ claimId: claim.id });
        const firstResult = Promise.allSettled([first]);
        await vi.waitFor(() => expect(armed).toBe(false));
        second =
          scenario === "sweep first" || scenario === "expires while waiting"
            ? serviceB.fulfillClaim({ claimId: claim.id })
            : serviceB.expireOverdueClaims({ now: expiry });
        const secondResult = Promise.allSettled([second]);
        await vi.waitFor(async () => {
          expect(secondPid).toBeGreaterThan(0);
          const blocked = await observer.query(
            "SELECT cardinality(pg_blocking_pids($1)) AS count",
            [secondPid],
          );
          expect(Number(blocked.rows[0]?.count)).toBeGreaterThan(0);
        });
        if (scenario === "expires while waiting") clock = expiry;
        resume.release();
        const results = [...(await firstResult), ...(await secondResult)];
        expect(results[0]?.status).toBe("fulfilled");
        if (scenario === "sweep first") {
          expect(results[1]).toMatchObject({
            status: "rejected",
            reason: expect.any(OfferClaimStateConflictProblem),
          });
        } else if (scenario === "overlapping sweeps") {
          expect(results[0]).toMatchObject({
            status: "fulfilled",
            value: [{ id: claim.id, state: "expired" }],
          });
          expect(results[1]).toMatchObject({ status: "fulfilled", value: [] });
        } else {
          expect(results[1]?.status).toBe("fulfilled");
        }
        const admitted = scenario === "admitted first";
        expect((await serviceB.getClaim(claim.id))?.state).toBe(admitted ? "fulfilled" : "expired");
        expect(grants).toHaveLength(admitted ? 1 : 0);
        expect(await storeB.transact((tx) => tx.readBudgetReserved("expiry", 1))).toBe(
          admitted ? "60" : "30",
        );
        const audits = await observer.query(
          "SELECT COUNT(*)::int AS count FROM croco_promotion_audit WHERE target_id = $1 AND action = 'claim.expired'",
          [claim.id],
        );
        expect(audits.rows[0]?.count).toBe(admitted ? 0 : 1);
        expect(await serviceB.expireOverdueClaims({ now: expiry })).toEqual([]);
      } finally {
        resume.release();
        await Promise.allSettled([first, second]);
        await observer.query(
          readFileSync(
            new URL("../../migrations/0001_promotions.down.sql", import.meta.url),
            "utf8",
          ),
        );
        await Promise.all([poolA.end(), poolB.end(), observer.end()]);
      }
    },
  );
});

describe.skipIf(!url)("PostgreSQL concurrent promotion reservations", () => {
  it.each([
    "logical replay",
    "logical replay with repeatable read",
    "logical conflict",
    "family limit",
    "stacking group",
    "allowed stacking",
    "independent subject",
  ] as const)("preserves reservation invariants for %s", async (scenario) => {
    const require = createRequire(import.meta.url);
    const { Pool: PgPool } = require("pg") as {
      Pool: new (options: { connectionString: string; max: number }) => Pool;
    };
    const poolA = new PgPool({ connectionString: url as string, max: 1 });
    const poolB = new PgPool({ connectionString: url as string, max: 1 });
    const observer = new PgPool({ connectionString: url as string, max: 1 });
    const reached = latch();
    const resume = latch();
    let armed = false;
    let secondRead = false;
    let secondPid = 0;
    const storeA = new PostgresPromotionStore(
      database(poolA, async (text) => {
        if (armed && text.includes("COUNT(*)")) {
          armed = false;
          reached.release();
          await resume.promise;
        }
      }),
    );
    const storeB = new PostgresPromotionStore(
      database(
        poolB,
        async (text, client) => {
          // Capture the backend before a reservation can wait on a lock.
          const pid = await client.query("SELECT pg_backend_pid() AS pid");
          secondPid = Number(pid.rows[0]?.pid);
          if (text.includes("COUNT(*)")) secondRead = true;
        },
        scenario.endsWith("repeatable read"),
      ),
    );
    const now = new Date("2026-10-01T00:00:00Z");
    const subject: OfferSubject = {
      appId: "shop",
      environment: "test",
      tenantId: "tenant-a",
      kind: "customer",
      id: "one",
    };
    const port: OfferFulfillmentPort = {
      fulfill: async () => ({ outcome: "granted", grantRef: "unused" }),
      check: async () => null,
    };
    const serviceA = new OfferService({ store: storeA, fulfillment: port, clock: () => now });
    const serviceB = new OfferService({ store: storeB, fulfillment: port, clock: () => now });
    let first: ReturnType<typeof serviceA.reserveClaim> | undefined;
    let second: ReturnType<typeof serviceB.reserveClaim> | undefined;
    await observer.query(
      readFileSync(new URL("../../migrations/0001_promotions.up.sql", import.meta.url), "utf8"),
    );
    try {
      const policy = {
        id: "first",
        familyId: "family",
        version: 1,
        benefitCycleId: "cycle",
        benefit: { kind: "trial-credits" as const, creditAmount: "30", walletKey: "trial" },
        eligibility: { revision: "r1" },
        startsAt: new Date("2026-09-01T00:00:00Z"),
        endsAt: new Date("2026-12-31T00:00:00Z"),
        perSubjectLimit: scenario === "family limit" ? 1 : 10,
        budget: { total: "300", perClaim: "30" },
        stackingGroup: scenario.includes("stacking") ? "welcome" : undefined,
        allowStacking: scenario === "allowed stacking",
        actorId: "operator",
        reason: "reservation race",
        idempotencyKey: "policy-first",
      };
      await serviceA.registerPolicy(policy);
      const separatePolicy = ["family limit", "stacking group", "allowed stacking"].includes(
        scenario,
      );
      if (separatePolicy) {
        await serviceA.registerPolicy({
          ...policy,
          id: "second",
          idempotencyKey: "policy-second",
          familyId: scenario === "family limit" ? "family" : "other-family",
        });
      }
      const otherSubject =
        scenario === "independent subject" ? { ...subject, tenantId: "tenant-b" } : subject;
      const quoteA = await serviceA.quoteOffer({
        policy: { id: "first", version: 1 },
        subject,
        now,
      });
      const quoteB = scenario.startsWith("logical replay")
        ? quoteA
        : await serviceA.quoteOffer({
            policy: { id: separatePolicy ? "second" : "first", version: 1 },
            subject: otherSubject,
            now,
          });
      // Hold A after its actual COUNT has observed absence. B either observes
      // the same absence on the broken adapter or waits on A's database lock.
      armed = true;
      first = serviceA.reserveClaim({ quoteId: quoteA.id, subject, logicalKey: "key-a", now });
      const firstResult = Promise.allSettled([first]);
      await reached.promise;
      secondRead = false;
      secondPid = 0;
      second = serviceB.reserveClaim({
        quoteId: quoteB.id,
        subject: otherSubject,
        logicalKey: scenario.startsWith("logical") ? "key-a" : "key-b",
        now,
      });
      // Observe rejection immediately, while retaining the result for assertions.
      const secondResult = Promise.allSettled([second]);
      if (scenario === "independent subject") {
        await vi.waitFor(async () => {
          expect(
            (await observer.query("SELECT COUNT(*)::int AS count FROM croco_promotion_claims"))
              .rows[0]?.count,
          ).toBe(1);
        });
      } else {
        await vi.waitFor(async () => {
          if (secondRead) return;
          expect(secondPid).toBeGreaterThan(0);
          const blocked = await observer.query(
            "SELECT cardinality(pg_blocking_pids($1)) AS count",
            [secondPid],
          );
          expect(Number(blocked.rows[0]?.count)).toBeGreaterThan(0);
        });
      }
      resume.release();
      const outcomes = [...(await firstResult), ...(await secondResult)];
      const successes = outcomes.filter((result) => result.status === "fulfilled");
      const failures = outcomes.filter((result) => result.status === "rejected");
      if (["logical conflict", "family limit", "stacking group"].includes(scenario)) {
        expect(successes).toHaveLength(1);
        expect(successes[0]?.value.created).toBe(true);
        expect(failures).toHaveLength(1);
        const problem =
          scenario === "logical conflict"
            ? OfferDuplicateClaimProblem
            : scenario === "family limit"
              ? OfferSubjectLimitReachedProblem
              : OfferStackingConflictProblem;
        expect(failures[0]?.reason).toBeInstanceOf(problem);
      } else {
        expect(failures).toHaveLength(0);
        expect(successes).toHaveLength(2);
        expect(successes.filter((result) => result.value.created)).toHaveLength(
          scenario.startsWith("logical replay") ? 1 : 2,
        );
        if (scenario.startsWith("logical replay")) {
          expect(successes[0]?.value.claim.id).toBe(successes[1]?.value.claim.id);
        }
      }
      const expectedCount = ["allowed stacking", "independent subject"].includes(scenario) ? 2 : 1;
      const totals = await observer.query(`SELECT
        (SELECT COUNT(*)::int FROM croco_promotion_claims) AS claims,
        (SELECT SUM(budget_reserved)::text FROM croco_promotion_policies) AS reserved,
        (SELECT SUM((document->'budgetReservation'->>'amount')::numeric)::text FROM croco_promotion_claims) AS claim_total`);
      expect(totals.rows[0]).toEqual({
        claims: expectedCount,
        reserved: String(expectedCount * 30),
        claim_total: String(expectedCount * 30),
      });
      const expired = await serviceA.expireOverdueClaims({
        now: new Date("2026-10-02T00:00:00Z"),
        limit: 10,
      });
      expect(expired).toHaveLength(expectedCount);
      expect(
        (
          await observer.query(
            "SELECT SUM(budget_reserved)::text AS reserved FROM croco_promotion_policies",
          )
        ).rows[0]?.reserved,
      ).toBe("0");
    } finally {
      resume.release();
      await Promise.allSettled([first, second]);
      await observer.query(
        readFileSync(new URL("../../migrations/0001_promotions.down.sql", import.meta.url), "utf8"),
      );
      await Promise.all([poolA.end(), poolB.end(), observer.end()]);
    }
  });
});
