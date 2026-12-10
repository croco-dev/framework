import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { summarizePagePerformance } from "@croco/metrics-core";
import type { PagePerformanceSample } from "@croco/metrics-core";
import { PAGE_PERFORMANCE_FACT, PAGE_PERFORMANCE_QUERY_FIELDS } from "@croco/metrics-core/runtime";
import { postgresResource } from "@croco/testing-resources";
import {
  WarehouseContractError,
  compileFact,
  encodeIdentity,
  validateRow,
} from "@croco/warehouse-core";
import type { WarehouseAccess, WarehouseQuality } from "@croco/warehouse-core/runtime";
import {
  PostgresWarehouseCatalog,
  PostgresWarehouseReader,
  PostgresWarehouseWriter,
  installPostgresFactSchema,
  installPostgresWarehouseSchema,
} from "../facts";

import type { WarehousePostgresConnection } from "../facts/client";

const sourceRef = "browser-vitals";
const window = { from: "2026-03-01T00:00:00.000Z", to: "2026-03-02T00:00:00.000Z" };
const at = "2026-03-01T01:00:00.000Z";
const subjectForVisit = (visit: string) => `subject-${visit}`;
const sample = (index: number, value: number, revision = 1): PagePerformanceSample => ({
  pageInstance: `page-${index}`,
  metricId: "lcp",
  revision,
  value,
  name: "LCP",
  navigationType: "navigate",
  device: index < 2 ? "mobile" : "desktop",
  pageTemplate: "landing",
  deployRef: "build-7",
  samplingPolicy: "opt-in",
  libraryVersion: "6.2.3",
  startedAt: at,
  observedAt: at,
});
const quality: WarehouseQuality = {
  freshness: { observedAt: at, newestEventAt: at },
  temporalCompleteness: "complete",
  populationCoverage: "complete",
  validity: "valid",
  reproducibility: "reproducible",
  sourceCoverage: [
    { sourceRef, from: window.from, through: at, state: "complete", gaps: [], late: false },
  ],
};

const ingestProcess = `
  const { readFileSync } = require("node:fs");
  const { Pool } = require("pg");
  const { createPagePerformanceIngest } = require("@croco/analytics-core");
  const { validateRow, WarehouseContractError } = require("@croco/warehouse-core");
  const { PostgresWarehouseWriter } = require("@croco/warehouse-postgres/facts");

  async function run() {
    const input = JSON.parse(readFileSync(0, "utf8"));
    const pool = new Pool({ connectionString: input.connectionString, connectionTimeoutMillis: 5000 });
    try {
      const subject = input.authority.subjectRef;
      let deniedByParticipant = false;
      const writer = new PostgresWarehouseWriter(
        pool,
        input.descriptor,
        () => input.request.access,
        async (connection) => {
          const { rows } = await connection.query(
            "SELECT eligible FROM test_page_performance_visits WHERE subject_ref = $1 FOR SHARE",
            [subject],
          );
          if (!rows[0]?.eligible) {
            deniedByParticipant = true;
            throw new WarehouseContractError("WAREHOUSE_ACCESS_CHANGED");
          }
        },
      );
      const origin = "https://page-performance.test";
      let receipt;
      const ingest = createPagePerformanceIngest({
        allowedOrigins: [origin],
        maxAgeMs: 1000,
        maxClockSkewMs: 0,
        clock: () => Date.parse(input.at),
        async authorize(request) {
          if (request.headers.get("x-visit") !== input.proof) return null;
          const { rows } = await pool.query(
            "SELECT eligible FROM test_page_performance_visits WHERE subject_ref = $1",
            [subject],
          );
          return rows[0]?.eligible ? input.authority : null;
        },
        async admit() { return true; },
        async append(_authority, rows) {
          if (input.revokeBeforeWrite) {
            await pool.query(
              "UPDATE test_page_performance_visits SET eligible = false WHERE subject_ref = $1",
              [subject],
            );
          }
          try {
            receipt = await writer.write({
              ...input.request,
              batchId: "browser-restart",
              attempt: 1,
              rows: rows.map((row) => validateRow(input.descriptor, row)),
            });
          } catch (error) {
            if (error instanceof WarehouseContractError && error.code === "WAREHOUSE_ACCESS_CHANGED")
              return "denied";
            throw error;
          }
          if (receipt.state !== "durable") throw new Error("No durable receipt");
          return "accepted";
        },
      });
      const response = await ingest(new Request(origin, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json", "X-Visit": input.proof },
        body: input.body,
      }));
      console.log(JSON.stringify({ status: response.status, receipt, deniedByParticipant }));
    } finally {
      await pool.end();
    }
  }
  run().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
`;

async function sendInFreshProcess(input: unknown): Promise<unknown> {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=commonjs", "--eval", ingestProcess],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 15_000,
    },
  );
  const exit = once(child, "close");
  child.stdin.end(JSON.stringify(input));
  const [output, diagnostics, [code]] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    exit,
  ]);
  expect(code, diagnostics).toBe(0);
  return JSON.parse(output);
}

describe.skipIf(process.env.CROCO_TEST_REAL_RESOURCES !== "1")("Postgres page performance", () => {
  it("aggregates latest visible revisions natively under snapshot, permission and deletion fences", async () => {
    const descriptor = await compileFact(PAGE_PERFORMANCE_FACT);
    const testId = randomUUID();
    const resource = await postgresResource({
      id: "page-performance-native",
      mode: "commit",
    }).start({
      register: () => undefined,
      testId,
      workerId: testId,
    });
    let cancellation: Pool | undefined;
    try {
      const { pool, connectionString } = resource.connection;
      const cancellationPool = new Pool({
        connectionString,
        max: 2,
        connectionTimeoutMillis: 5_000,
      });
      cancellation = cancellationPool;
      let access: WarehouseAccess = {
        scope: { application: "shop", environment: "test", tenant: "tenant-a" },
        actor: "operator",
        roles: ["read", "import", "publish", "drop"],
        columns: Object.keys(descriptor.columns),
        permissionEpoch: 0,
        privacyEpoch: 0,
      };
      const leaveTransactionAborted = async (connection: WarehousePostgresConnection) => {
        await connection.query("SELECT 1 / 0").catch(() => undefined);
      };
      const abortedWriter = new PostgresWarehouseWriter(
        pool,
        descriptor,
        () => access,
        leaveTransactionAborted,
      );
      const catalog = new PostgresWarehouseCatalog(pool, descriptor, () => access);
      const writer = new PostgresWarehouseWriter(pool, descriptor, () => access);
      const readAccess = (): WarehouseAccess => ({
        ...access,
        roles: ["read"],
        columns: PAGE_PERFORMANCE_QUERY_FIELDS,
      });
      const makeReader = (connection: Pool) =>
        new PostgresWarehouseReader(
          connection,
          descriptor,
          readAccess,
          randomUUID(),
          cancellationPool,
        );
      const canonical = (row: PagePerformanceSample) =>
        validateRow(descriptor, {
          ...row,
          value: String(row.value),
          revision: String(row.revision),
          subjectRef: subjectForVisit(row.pageInstance),
        });
      await installPostgresWarehouseSchema(pool);
      await installPostgresFactSchema(pool, descriptor);
      await pool.query(
        "CREATE TABLE test_page_performance_visits (subject_ref text PRIMARY KEY, eligible boolean NOT NULL)",
      );
      await pool.query(
        "INSERT INTO test_page_performance_visits (subject_ref, eligible) VALUES ($1, true)",
        [subjectForVisit(sample(0, 0).pageInstance)],
      );

      async function publish(
        rows: readonly PagePerformanceSample[],
        verifyFences = false,
        batchWriter = writer,
      ) {
        const current = await catalog.describeDataset({ access });
        const audit = () => ({
          reason: "Synthetic browser performance",
          expectedRevision: current.revision,
          idempotencyKey: randomUUID(),
        });
        const candidate = await catalog.createCandidate({
          access,
          id: randomUUID(),
          transformHash: descriptor.semanticHash,
          sourceRefs: [sourceRef],
          expectedHead: current.headId,
          partitionSelection: null,
          audit: audit(),
        });
        const request = { access, candidateId: candidate.id, fence: candidate.fence };
        const write = {
          ...request,
          batchId: "browser",
          attempt: 1,
          rows: rows.map(canonical),
        };
        const deny = async () => {
          throw new WarehouseContractError("WAREHOUSE_ACCESS_CHANGED");
        };
        if (verifyFences) {
          const deniedWriter = new PostgresWarehouseWriter(pool, descriptor, () => access, deny);
          await expect(deniedWriter.write(write)).rejects.toMatchObject({
            code: "WAREHOUSE_ACCESS_CHANGED",
          });
          expect(await writer.reconcileReceipt(write)).toBeNull();

          const {
            pageTemplate,
            device,
            deployRef,
            libraryVersion,
            samplingPolicy,
            ...observation
          } = rows[0];
          const input = {
            connectionString,
            descriptor,
            request,
            authority: {
              scope: access.scope,
              consent: true,
              documentId: observation.pageInstance,
              subjectRef: subjectForVisit(observation.pageInstance),
              pageTemplate,
              device,
              deployRef,
              libraryVersion,
              samplingPolicy,
            },
            at,
            proof: randomUUID(),
            body: JSON.stringify({
              observations: [observation],
              coverage: { unsupported: null, dropped: 0 },
            }),
          };
          const accepted = await sendInFreshProcess(input);
          expect(accepted).toMatchObject({
            status: 204,
            receipt: { state: "durable", inserted: 1 },
          });
          expect(await sendInFreshProcess(input)).toEqual(accepted);
          try {
            expect(await sendInFreshProcess({ ...input, revokeBeforeWrite: true })).toEqual({
              status: 403,
              deniedByParticipant: true,
            });
          } finally {
            await pool.query(
              "UPDATE test_page_performance_visits SET eligible = true WHERE subject_ref = $1",
              [input.authority.subjectRef],
            );
          }
        }
        if (verifyFences) {
          await expect(abortedWriter.write(write)).rejects.toMatchObject({
            code: "WAREHOUSE_COMMIT_REJECTED",
          });
          expect(await writer.reconcileReceipt(write)).toBeNull();
        }
        const receipt = await batchWriter.write(write);
        expect(receipt.state).toBe("durable");
        if (verifyFences) {
          await expect(abortedWriter.write(write)).rejects.toMatchObject({
            code: "WAREHOUSE_COMMIT_REJECTED",
          });
          await expect(abortedWriter.reconcileReceipt(write)).rejects.toMatchObject({
            code: "WAREHOUSE_COMMIT_REJECTED",
          });
          expect(await writer.reconcileReceipt(write)).toEqual(receipt);
        }
        await catalog.sealCandidate({
          ...request,
          expectedBatchIds: verifyFences ? ["browser", "browser-restart"] : ["browser"],
          quality,
          audit: audit(),
        });
        if (verifyFences) {
          const deniedCatalog = new PostgresWarehouseCatalog(pool, descriptor, () => access, deny);
          await expect(
            deniedCatalog.publishCandidate({ ...request, audit: audit() }),
          ).rejects.toMatchObject({
            code: "WAREHOUSE_ACCESS_CHANGED",
          });
          expect((await catalog.describeDataset({ access })).headId).toBe(current.headId);
        }
        return catalog.publishCandidate({ ...request, audit: audit() });
      }

      const rows = [0, 4, 30, 40, 100, 120].map((value, index) =>
        sample(index, value, index === 0 ? 3 : 1),
      );
      const rollingWindow = { from: at, to: "2026-03-01T01:30:00.000Z" };
      rows[1] = { ...rows[1], startedAt: window.from };
      rows[5] = { ...rows[5], startedAt: rollingWindow.to, observedAt: rollingWindow.to };
      const old = [sample(0, 9000, 1), sample(0, 3000, 2)];
      const first = await publish(rows, true);
      const extra: PagePerformanceSample = {
        ...sample(6, 500),
        pageInstance: "page-6:soft:1",
        navigationType: "soft-navigation",
      };
      const beforeWindow = { ...sample(7, 7000), startedAt: "2026-02-28T23:59:59.999Z" };
      const atWindowEnd = { ...sample(8, 8000), startedAt: window.to, observedAt: window.to };
      const olderInside = { ...sample(9, 9001), startedAt: at, observedAt: at };
      const latestOutside = {
        ...sample(9, 42, 2),
        startedAt: window.to,
        observedAt: window.to,
      };
      const next = await publish([
        ...old,
        rows[0],
        extra,
        beforeWindow,
        atWindowEnd,
        olderInside,
        latestOutside,
      ]);
      const request = {
        access: readAccess(),
        snapshotId: next.id,
        window,
        groupBy: [],
        maxRows: 4,
        maxBytes: 10000,
        timeoutMs: 5000,
      };
      const firstTenantAccess = access;
      try {
        access = { ...access, scope: { ...access.scope, tenant: "tenant-b" } };
        const otherTenant = await publish([sample(0, 8000, 4)]);
        expect(
          (
            await makeReader(pool).readPagePerformance({
              ...request,
              access: readAccess(),
              snapshotId: otherTenant.id,
            })
          ).data,
        ).toMatchObject([{ population: "document", count: 1, p75: 8000 }]);
      } finally {
        access = firstTenantAccess;
      }
      const byPopulation = (data: readonly { population: string }[]) =>
        [...data].sort((a, b) => a.population.localeCompare(b.population));
      const latest = (await makeReader(pool).readPagePerformance(request)).data;
      expect(byPopulation(latest)).toMatchObject([
        { population: "document", count: 6, p75: 85 },
        { population: "soft-navigation", count: 1, p75: 500 },
      ]);
      const rolling = await makeReader(pool).readPagePerformance({
        ...request,
        window: rollingWindow,
      });
      expect(byPopulation(rolling.data)).toMatchObject([
        { population: "document", count: 4, p75: 55 },
        { population: "soft-navigation", count: 1, p75: 500 },
      ]);
      const boundedReader = new PostgresWarehouseReader(
        pool,
        descriptor,
        readAccess,
        randomUUID(),
        cancellationPool,
        1,
      );
      const heldConnections = [];
      const controller = new AbortController();
      try {
        heldConnections.push(await cancellationPool.connect());
        heldConnections.push(await cancellationPool.connect());
        const stopped = boundedReader
          .readPagePerformance({ ...request, signal: controller.signal })
          .catch((error: unknown) => error);
        await vi.waitFor(() => expect(cancellationPool.waitingCount).toBe(1));
        controller.abort();
        expect(await stopped).toMatchObject({ code: "WAREHOUSE_READ_CANCELLED" });
        await expect(boundedReader.readPagePerformance(request)).rejects.toMatchObject({
          code: "WAREHOUSE_READ_CONCURRENCY",
        });
        expect(cancellationPool.waitingCount).toBe(1);
      } finally {
        controller.abort();
        for (const connection of heldConnections) connection.release();
      }
      await vi.waitFor(async () => {
        const result = await boundedReader.readPagePerformance(request);
        expect(byPopulation(result.data)).toEqual(byPopulation(latest));
      });
      const limitedPool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 1_500 });
      const limitedReader = new PostgresWarehouseReader(
        pool,
        descriptor,
        readAccess,
        randomUUID(),
        limitedPool,
        1,
      );
      try {
        const heldCancellation = await limitedPool.connect();
        try {
          await expect(
            limitedReader.readPagePerformance({ ...request, timeoutMs: 50 }),
          ).rejects.toMatchObject({ code: "WAREHOUSE_READ_TIMEOUT" });
          expect(limitedPool.waitingCount).toBe(1);
          await expect(limitedReader.readPagePerformance(request)).rejects.toMatchObject({
            code: "WAREHOUSE_READ_CONCURRENCY",
          });
          await vi.waitFor(() => expect(limitedPool.waitingCount).toBe(0), { timeout: 5_000 });
        } finally {
          heldCancellation.release();
        }
        const result = await limitedReader.readPagePerformance(request);
        expect(byPopulation(result.data)).toEqual(byPopulation(latest));
      } finally {
        await limitedPool.end();
      }
      const restarted = new Pool({
        connectionString,
        max: 1,
        options: "-c timezone=America/Los_Angeles",
      });
      try {
        expect(
          (
            await makeReader(restarted).readPagePerformance({
              ...request,
              window: { from: "2026-03-01", to: "2026-03-02" },
            })
          ).data,
        ).toEqual(latest);
        const groupBy: ("device" | "deployRef")[] = ["device"];
        const readingWindow = { ...window };
        const inFlight = makeReader(restarted).readPagePerformance({
          ...request,
          groupBy,
          window: readingWindow,
        });
        groupBy[0] = "deployRef";
        readingWindow.to = "2026-03-01T00:30:00.000Z";
        const result = await inFlight;
        const sorted = (data: readonly { group: unknown; population: string }[]) =>
          [...data].sort((a, b) =>
            JSON.stringify([a.group, a.population]).localeCompare(
              JSON.stringify([b.group, b.population]),
            ),
          );
        expect(sorted(result.data)).toEqual(
          sorted(summarizePagePerformance([...rows, ...old, extra], ["device"])),
        );
        expect(
          (await makeReader(restarted).readPagePerformance({ ...request, snapshotId: first.id }))
            .data,
        ).toEqual(summarizePagePerformance(rows, []));
      } finally {
        await restarted.end();
      }

      await expect(publish([sample(0, 1, 3)])).rejects.toMatchObject({
        code: "WAREHOUSE_FACT_CONFLICT",
      });
      await expect(
        makeReader(pool).readPagePerformance({
          ...request,
          access: { ...access, scope: { ...access.scope, tenant: "other" } },
        }),
      ).rejects.toMatchObject({ code: "WAREHOUSE_ACCESS_CHANGED" });
      await expect(
        makeReader(pool).readPagePerformance({
          ...request,
          groupBy: ["device"],
          maxRows: 1,
        }),
      ).rejects.toMatchObject({ code: "WAREHOUSE_READ_LIMIT" });

      const checkedWriter = new PostgresWarehouseWriter(
        pool,
        descriptor,
        () => access,
        async (db) => {
          const eligibility = await db.query<{ eligible: boolean }>(
            "SELECT eligible FROM test_page_performance_visits WHERE subject_ref = $1 FOR SHARE",
            [subjectForVisit(rows[0].pageInstance)],
          );
          if (!eligibility.rows[0]?.eligible)
            throw new WarehouseContractError("WAREHOUSE_ACCESS_CHANGED");
        },
      );
      await pool.query(
        "UPDATE test_page_performance_visits SET eligible = false WHERE subject_ref = $1",
        [subjectForVisit(rows[0].pageInstance)],
      );
      const beforeDelete = readAccess();
      const current = await catalog.describeDataset({ access });
      const releaseReader = new PostgresWarehouseReader(
        {
          query: pool.query.bind(pool),
          async connect() {
            const connection = await pool.connect();
            let resultCommitted = false;
            return {
              release: connection.release.bind(connection),
              async query(sql: string, params?: unknown[]) {
                if (resultCommitted && sql.includes("expires_at")) {
                  resultCommitted = false;
                  const deleted = await catalog.suppress({
                    access,
                    identities: [rows[0], ...old].map((row) =>
                      encodeIdentity(descriptor, canonical(row), access.scope),
                    ),
                    audit: {
                      reason: "Synthetic subject deletion",
                      expectedRevision: current.revision,
                      idempotencyKey: randomUUID(),
                    },
                  });
                  access = { ...access, privacyEpoch: deleted.privacyEpoch };
                }
                const result = await connection.query(sql, params);
                if (sql === "COMMIT") resultCommitted = true;
                return result;
              },
            };
          },
        },
        descriptor,
        () => beforeDelete,
        randomUUID(),
        cancellationPool,
      );
      await expect(
        releaseReader.readPagePerformance({ ...request, access: beforeDelete }),
      ).rejects.toMatchObject({
        code: "WAREHOUSE_EPOCH_CHANGED",
      });
      await expect(
        makeReader(pool).readPagePerformance({ ...request, access: beforeDelete }),
      ).rejects.toMatchObject({ code: "WAREHOUSE_ACCESS_CHANGED" });
      await expect(
        makeReader(pool).readPagePerformance({ ...request, access: readAccess() }),
      ).rejects.toMatchObject({ code: "WAREHOUSE_EPOCH_CHANGED" });
      await expect(publish([rows[0]])).rejects.toMatchObject({
        code: "WAREHOUSE_IDENTITY_SUPPRESSED",
      });
      await expect(publish([sample(0, 4000, 4)], false, checkedWriter)).rejects.toMatchObject({
        code: "WAREHOUSE_ACCESS_CHANGED",
      });
      const published = await publish([rows[1]]);
      expect(
        byPopulation(
          (
            await makeReader(pool).readPagePerformance({
              ...request,
              access: readAccess(),
              snapshotId: published.id,
            })
          ).data,
        ),
      ).toEqual(byPopulation(summarizePagePerformance([...rows.slice(1), extra], [])));
    } finally {
      try {
        await cancellation?.end();
      } finally {
        await resource.dispose?.();
      }
    }
  }, 180000);
});
