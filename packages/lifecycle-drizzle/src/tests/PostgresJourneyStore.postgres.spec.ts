import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { JourneyEngine } from "@croco/lifecycle-core";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { PostgresJourneyStore } from "../index";
import { episode } from "./fixture";
import type { JourneyDefinition } from "@croco/lifecycle-core";
import type { JourneyPgDatabase } from "../index";

const url = process.env.JOURNEY_TEST_DATABASE_URL;
type Pool = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
};
function database(pool: Pool): JourneyPgDatabase {
  const dialect = new PgDialect();
  return {
    execute: (statement) => {
      const query = dialect.sqlToQuery(statement);
      return pool.query(query.sql, query.params);
    },
  };
}

function createPool(): Pool {
  if (!url) throw new Error("JOURNEY_TEST_DATABASE_URL is required");
  const require = createRequire(import.meta.url);
  const { Pool: PgPool } = require("pg") as {
    Pool: new (options: { connectionString: string; max: number }) => Pool;
  };
  return new PgPool({ connectionString: url, max: 1 });
}

describe.skipIf(!url)("PostgreSQL Journey persistence", () => {
  it("migrates, deduplicates concurrent entry/wake, fences pause, isolates tenants and survives reconnection", async () => {
    const poolA = createPool();
    const poolB = createPool();
    const up = readFileSync(
      new URL("../../migrations/0001_journey.up.sql", import.meta.url),
      "utf8",
    );
    const down = readFileSync(
      new URL("../../migrations/0001_journey.down.sql", import.meta.url),
      "utf8",
    );
    let aClosed = false;
    await poolA.query(up);
    try {
      const storeA = new PostgresJourneyStore(database(poolA));
      const storeB = new PostgresJourneyStore(database(poolB));
      const value = episode();
      const entries = await Promise.all([
        storeA.create(value),
        storeB.create({ ...value, id: "duplicate" }),
      ]);
      expect(entries.filter((result) => result.created)).toHaveLength(1);
      expect(entries[0]?.episode.id).toBe(entries[1]?.episode.id);
      const current = entries[0]!.episode;
      const continuation = {
        ...value,
        id: "continuation",
        reentryKey: "continuation",
        status: "running" as const,
        wakeAt: null,
      };
      await storeA.create(continuation);
      expect(await storeB.claimDue(value.scope, "2026-09-29T00:00:00.000Z", 10, 30000)).toEqual([
        continuation,
      ]);
      const waiting = {
        ...continuation,
        revision: 1,
        status: "waiting" as const,
        wakeAt: "2026-09-29T00:01:00.000Z",
      };
      expect(await storeB.compareAndSet(value.scope, continuation.id, 0, waiting)).toBe(true);
      expect(await storeA.claimDue(value.scope, "2026-09-29T00:00:30.000Z", 10, 30000)).toEqual([]);
      expect(await storeA.claimDue(value.scope, "2026-09-29T00:01:00.000Z", 10, 30000)).toEqual([
        waiting,
      ]);
      const continued = {
        ...waiting,
        revision: 2,
        status: "running" as const,
        wakeAt: null,
        nodeId: "send",
      };
      expect(await storeA.compareAndSet(value.scope, continuation.id, 1, continued)).toBe(true);
      expect(await storeB.claimDue(value.scope, "2026-09-29T00:01:00.000Z", 10, 30000)).toEqual([
        continued,
      ]);
      expect(
        await storeB.compareAndSet(value.scope, continuation.id, 2, {
          ...continued,
          revision: 3,
          status: "completed",
        }),
      ).toBe(true);

      const wakes = await Promise.all([
        storeA.claimDue(value.scope, "2026-09-29T01:00:00.000Z", 10, 30000),
        storeB.claimDue(value.scope, "2026-09-29T01:00:00.000Z", 10, 30000),
      ]);
      expect(wakes.flat()).toHaveLength(1);
      expect(await storeB.claimDue(value.scope, "2026-09-29T01:00:29.000Z", 10, 30000)).toEqual([]);
      expect(await storeB.claimDue(value.scope, "2026-09-29T01:00:30.000Z", 10, 30000)).toEqual([
        current,
      ]);

      const admitted = {
        ...current,
        revision: 1,
        status: "indeterminate" as const,
        intents: [
          {
            episodeId: current.id,
            nodeId: "send",
            attemptIdentity: "attempt-1",
            idempotencyKey: "action-1",
            status: "admitted" as const,
            checks: {
              goal: false,
              consent: true,
              resource: true,
              evaluatedAt: "2026-09-29T01:00:00.000Z",
            },
            executionReference: "execution-1",
          },
        ],
        receipts: [
          {
            nodeId: "wait",
            evaluatedAt: "2026-09-29T01:00:00.000Z",
            reason: "due",
            sourceEventId: "wake-1",
          },
        ],
      };
      const claims = await Promise.all([
        storeA.compareAndSet(current.scope, current.id, 0, admitted),
        storeB.compareAndSet(current.scope, current.id, 0, admitted),
      ]);
      expect(claims.sort()).toEqual([false, true]);
      expect(
        await storeB.compareAndSet(current.scope, current.id, 0, {
          ...current,
          revision: 1,
          status: "paused",
        }),
      ).toBe(false);
      await poolA.end();
      aClosed = true;
      const poolRestart = createPool();
      try {
        const restarted = new PostgresJourneyStore(database(poolRestart));
        expect(await restarted.get(current.scope, current.id)).toEqual(admitted);
        expect(
          await restarted.compareAndSet(current.scope, current.id, 1, {
            ...admitted,
            revision: 2,
            definitionSnapshot: '{"id":"changed","version":"v1"}',
          }),
        ).toBe(false);
        expect(await restarted.get(current.scope, current.id)).toEqual(admitted);
        for (const identity of ["sourceEventId", "episodeKey", "startedAt"] as const) {
          expect(
            await restarted.compareAndSet(current.scope, current.id, 1, {
              ...admitted,
              revision: 2,
              [identity]: "mutated",
            }),
          ).toBe(false);
        }
        const otherScope = { ...current.scope, tenantId: "b" };
        expect(await restarted.get(otherScope, current.id)).toBeUndefined();
        expect(await restarted.list(otherScope)).toEqual([]);
        expect((await restarted.create({ ...value, scope: otherScope })).created).toBe(true);
        expect(
          await restarted.compareAndSet(current.scope, current.id, 1, {
            ...admitted,
            revision: 2,
            definitionVersion: "v2",
          }),
        ).toBe(false);
        expect(
          await restarted.compareAndSet(otherScope, value.id, 0, {
            ...value,
            scope: otherScope,
            revision: 1,
            status: "paused",
          }),
        ).toBe(true);
        expect(
          await restarted.compareAndSet(otherScope, value.id, 0, {
            ...admitted,
            scope: otherScope,
          }),
        ).toBe(false);
      } finally {
        await poolRestart.end();
      }
    } finally {
      await poolB.query(down);
      await poolB.query(up);
      await poolB.query(down);
      if (!aClosed) await poolA.end();
      await poolB.end();
    }
  });
  it("reconciles a stopped intent after reconnecting and replays proof read from JSONB", async () => {
    const input = episode();
    const definition: JourneyDefinition = {
      id: "cart",
      version: "v1",
      entry: "send",
      goal: { registration: "purchased", params: {} },
      reentry: "once",
      unknownRetryMs: 10,
      unknownDeadlineMs: 30,
      nodes: [
        {
          id: "send",
          kind: "action",
          action: { registration: "message", params: {} },
          next: "end",
        },
        { id: "end", kind: "end" },
      ],
    };
    const dispatch = vi.fn(async () => "indeterminate" as const);
    function connect(pool: Pool) {
      const store = new PostgresJourneyStore(database(pool));
      const engine = new JourneyEngine({
        store,
        actions: { message: { validate: () => {}, capability: "message", dispatch } },
        predicates: { purchased: { validate: () => {}, evaluate: async () => false } },
        capabilities: ["message"],
        checkLatest: async () => ({ consent: true, resource: true }),
      });
      engine.register(definition);
      return { store, engine };
    }
    const original = createPool();
    const reconnected = createPool();
    const up = readFileSync(
      new URL("../../migrations/0001_journey.up.sql", import.meta.url),
      "utf8",
    );
    const down = readFileSync(
      new URL("../../migrations/0001_journey.down.sql", import.meta.url),
      "utf8",
    );
    let originalClosed = false;
    let migrated = false;
    try {
      await original.query(up);
      migrated = true;
      const { engine } = connect(original);
      await engine.enter(definition.id, definition.version, {
        id: input.id,
        scope: input.scope,
        subject: input.subject,
        businessObjectRef: input.businessObjectRef,
        episodeKey: input.episodeKey,
        sourceEventId: input.sourceEventId,
      });
      const uncertain = await engine.tick(input.scope, input.id);
      const stopped = await engine.command(input.scope, input.id, {
        type: "stop",
        expectedRevision: uncertain.revision,
        actor: "operator",
        reason: "stop charged workflow",
        idempotencyKey: "stop",
      });
      const proof = {
        actor: "operator",
        reason: "provider receipt checked",
        proofReference: "provider:receipt-1",
        idempotencyKey: "reconcile-1",
        expectedRevision: stopped.revision,
        attemptIdentity: stopped.intents[0].attemptIdentity,
        outcome: "rejected" as const,
      };
      await original.end();
      originalClosed = true;

      const restarted = connect(reconnected);
      const reconciled = await restarted.engine.reconcile(input.scope, input.id, proof);
      expect(reconciled).toMatchObject({
        status: "exited",
        nodeId: "send",
        reason: "operator-stop",
        intents: [{ status: "rejected" }],
        reconciliations: [proof],
      });
      expect(reconciled.receipts.at(-1)?.reason).toBe("reconciled-rejected");
      expect(await restarted.engine.reconcile(input.scope, input.id, proof)).toEqual(reconciled);
      expect(
        await restarted.store.claimDue(input.scope, new Date().toISOString(), 10, 30000),
      ).toEqual([]);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      try {
        if (migrated) await reconnected.query(down);
      } finally {
        if (!originalClosed) await original.end();
        await reconnected.end();
      }
    }
  });
});
