import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  PAGE_PERFORMANCE_FACT,
  PAGE_PERFORMANCE_QUERY_FIELDS,
  MetricReadService,
  registerPagePerformanceQuery,
} from "@croco/metrics-core/runtime";
import { WarehouseContractError, compileFact, validateRow } from "@croco/warehouse-core";
import {
  PostgresWarehouseCatalog,
  PostgresWarehouseReader,
  PostgresWarehouseWriter,
  installPostgresFactSchema,
  installPostgresWarehouseSchema,
} from "@croco/warehouse-postgres/facts";
import type { createPagePerformanceIngest } from "@croco/analytics-core";
import type {
  WarehouseAccess,
  WarehouseCreateCandidateRequest,
  WarehouseQuality,
  WarehouseWriteRequest,
} from "@croco/warehouse-core/runtime";
import type {
  MetricWindow,
  PagePerformanceCoverage,
  PagePerformanceReport,
} from "@croco/metrics-core";

type BrowserBatch = {
  key: string;
  documentId: string;
  create: WarehouseCreateCandidateRequest;
  rows: WarehouseWriteRequest["rows"];
  quality: WarehouseQuality;
};

const sourceRef = "browser-vitals";
const MAX_PENDING_APPENDS = 8;
export const PERFORMANCE_REPORT_TIMEOUT_MS = 5_000;
const limits = {
  maxWindowMs: 7 * 86_400_000,
  // Two templates and collection policies, with all navigation populations and missing metrics.
  maxRows: 256,
  maxBytes: 128_000,
  maxTimeMs: PERFORMANCE_REPORT_TIMEOUT_MS,
  maxConcurrency: 4,
  maxCost: 256,
};

export async function createPerformanceWarehouse(
  pool: Pool,
  cancellationPool: Pool,
  eligible: (documentId: string) => boolean,
  collectionCoverage: (window: MetricWindow) => PagePerformanceCoverage,
) {
  const descriptor = await compileFact(PAGE_PERFORMANCE_FACT);
  await installPostgresWarehouseSchema(pool);
  await installPostgresFactSchema(pool, descriptor);
  const access: WarehouseAccess = {
    scope: { application: "page-performance-demo", environment: "local", tenant: "fixture" },
    actor: "fixture-operator",
    roles: ["read", "import", "publish"],
    columns: Object.keys(descriptor.columns),
    permissionEpoch: 0,
    privacyEpoch: 0,
  };
  let writingDocumentId: string | null = null;
  let appendTail = Promise.resolve();
  let pendingAppends = 0;
  let unconfirmed: BrowserBatch | undefined;
  const publishedBatches = new Map<string, Set<string>>();
  let activeReports = 0;
  const assertEligible = async () => {
    if (!writingDocumentId || !eligible(writingDocumentId))
      throw new WarehouseContractError("WAREHOUSE_ACCESS_CHANGED");
  };
  const catalog = new PostgresWarehouseCatalog(pool, descriptor, () => access, assertEligible);
  const writer = new PostgresWarehouseWriter(pool, descriptor, () => access, assertEligible);
  const reader = new PostgresWarehouseReader(
    pool,
    descriptor,
    () => access,
    randomUUID(),
    cancellationPool,
    limits.maxConcurrency,
  );
  async function pinCurrent() {
    try {
      return await catalog.pinSnapshot({ access });
    } catch (error) {
      if (
        error instanceof WarehouseContractError &&
        error.code === "WAREHOUSE_SNAPSHOT_UNAVAILABLE"
      )
        return null;
      throw error;
    }
  }
  const registration = await registerPagePerformanceQuery({
    sourceRef,
    limits,
    async load({ context, snapshotId, window, groupBy, signal }) {
      const result = await reader.readPagePerformance({
        access,
        snapshotId,
        window,
        groupBy,
        signal,
        maxRows: Math.min(limits.maxRows, context.budget.maxRows),
        maxBytes: Math.min(limits.maxBytes, context.budget.maxBytes),
        timeoutMs: Math.min(limits.maxTimeMs, context.budget.maxTimeMs),
      });
      return {
        data: result.data,
        coverage: collectionCoverage(window),
        snapshotId: result.snapshot.id,
        sourceRevision: String(result.snapshot.revision),
        quality: {
          temporalCompleteness: "partial",
          freshness: "fresh",
          populationCoverage: "partial",
          validity: "valid",
          exactness: result.exactness,
          reproducibility: "unverified",
        },
      };
    },
  });
  const principal = {
    app: access.scope.application,
    environment: access.scope.environment,
    tenant: "fixture",
    subject: access.actor,
  };

  async function publishBatch(batch: BrowserBatch, recovering: boolean) {
    writingDocumentId = batch.documentId;
    const finish = (outcome: "accepted" | "denied" | "conflict") => {
      if (unconfirmed === batch) unconfirmed = undefined;
      if (outcome === "accepted") {
        let keys = publishedBatches.get(batch.documentId);
        if (!keys) {
          // The fixture caps live visits and admitted requests per visit.
          for (const id of publishedBatches.keys()) {
            if (!eligible(id)) publishedBatches.delete(id);
          }
          keys = new Set();
          publishedBatches.set(batch.documentId, keys);
        }
        keys.add(batch.key);
      }
      return outcome;
    };
    const candidate = await catalog.createCandidate(batch.create).catch((error: unknown) => {
      if (
        error instanceof WarehouseContractError &&
        error.code === "WAREHOUSE_COMMIT_INDETERMINATE"
      )
        unconfirmed = batch;
      throw error;
    });
    const request = { access, candidateId: candidate.id, fence: candidate.fence };
    const write = {
      ...request,
      batchId: "observations",
      attempt: recovering ? 2 : 1,
      rows: batch.rows,
    };
    const audit = (reason: string) => ({ ...batch.create.audit, reason });
    try {
      if (recovering) {
        const prior = await catalog.getCandidate(request);
        if (prior.state === "published")
          return finish(eligible(batch.documentId) ? "accepted" : "denied");
      }
      await assertEligible();
      let receipt = recovering ? await writer.reconcileReceipt(write) : null;
      receipt ??= await writer.write(write);
      if (receipt.state === "indeterminate") {
        unconfirmed = batch;
        receipt = await writer.reconcileReceipt(write);
      }
      if (receipt?.state !== "durable")
        throw new WarehouseContractError("WAREHOUSE_WRITE_UNAVAILABLE");
      // A durable receipt can still have an unconfirmed seal or publication.
      unconfirmed = batch;
      await catalog.sealCandidate({
        ...request,
        expectedBatchIds: [write.batchId],
        audit: audit("Seal accepted browser batch"),
        quality: batch.quality,
      });
      await catalog.publishCandidate({
        ...request,
        audit: audit("Publish observed browser batch"),
      });
      return finish("accepted");
    } catch (error) {
      if (error instanceof WarehouseContractError && error.code === "WAREHOUSE_ACCESS_CHANGED") {
        await catalog.failCandidate({ ...request, audit: audit("Visit authorization expired") });
        return finish("denied");
      }
      if (error instanceof WarehouseContractError && error.code === "WAREHOUSE_FACT_CONFLICT") {
        await catalog.failCandidate({
          ...request,
          audit: audit("Reject conflicting browser metric revision"),
        });
        return finish("conflict");
      }
      throw error;
    }
  }

  const append: Parameters<typeof createPagePerformanceIngest>[0]["append"] = async (
    authority,
    rows,
  ) => {
    if (!eligible(authority.documentId)) return "denied";
    if (JSON.stringify(authority.scope) !== JSON.stringify(access.scope)) return "denied";
    if (!rows.length) return "accepted";
    if (pendingAppends >= MAX_PENDING_APPENDS)
      throw new WarehouseContractError("WAREHOUSE_WRITE_UNAVAILABLE");
    const previous = appendTail;
    let release: () => void = () => undefined;
    appendTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    pendingAppends++;
    try {
      await previous;
      const documentId = authority.documentId;
      if (!eligible(documentId)) return "denied";
      const key = createHash("sha256")
        .update(JSON.stringify([documentId, rows]))
        .digest("hex");
      if (unconfirmed) {
        // Finish the original candidate before another batch can advance the publication head.
        const original = unconfirmed;
        const outcome = await publishBatch(original, true);
        if (original.key === key) return outcome;
      }
      if (!eligible(documentId)) return "denied";
      if (publishedBatches.get(documentId)?.has(key)) return "accepted";
      const current = await pinCurrent();
      const candidateId = randomUUID();
      const expectedRevision = current?.revision ?? 0;
      const receivedBatch = `received-browser-batch:${randomUUID()}`;
      const canonical = rows.map((row) => validateRow(descriptor, row));
      const create: WarehouseCreateCandidateRequest = {
        access,
        id: candidateId,
        transformHash: descriptor.semanticHash,
        sourceRefs: [receivedBatch],
        expectedHead: current?.id ?? null,
        partitionSelection: null,
        audit: {
          reason: "Collect browser observations",
          expectedRevision,
          idempotencyKey: candidateId,
        },
      };
      const now = new Date().toISOString();
      const newestEventAt = rows.reduce<string | null>(
        (latest, row) => (latest === null || row.startedAt > latest ? row.startedAt : latest),
        null,
      );
      const batch: BrowserBatch = {
        key,
        documentId,
        create,
        rows: canonical,
        // Completeness applies to the submitted batch. The query reports partial browser coverage.
        quality: {
          freshness: { observedAt: now, newestEventAt },
          temporalCompleteness: "complete",
          populationCoverage: "complete",
          validity: "valid",
          reproducibility: "reproducible",
          sourceCoverage: [
            {
              sourceRef: receivedBatch,
              from: now,
              through: now,
              state: "complete",
              gaps: [],
              late: false,
            },
          ],
        },
      };
      return await publishBatch(batch, false);
    } finally {
      writingDocumentId = null;
      pendingAppends--;
      release();
    }
  };

  async function readReport(groupBy: readonly string[], window: MetricWindow, signal: AbortSignal) {
    const current = await pinCurrent();
    signal.throwIfAborted();
    if (!current) return { kind: "empty", coverage: collectionCoverage(window), window };
    const sourceRevision = String(current.revision);
    const snapshotRef = current.id;
    let executorSettled: Promise<void> | undefined;
    const query: typeof registration.query = {
      ...registration.query,
      readExecutor(request) {
        const execution = registration.query.readExecutor(request);
        executorSettled = execution.then(
          () => undefined,
          () => undefined,
        );
        return execution;
      },
    };
    const service = new MetricReadService([registration.definition], [query], {
      currentContext: () => ({
        principal,
        allowedFields: PAGE_PERFORMANCE_QUERY_FIELDS,
        allowRaw: false,
        budget: limits,
        sourceRevisions: [{ sourceRef, revision: sourceRevision }],
        snapshotRefs: [snapshotRef],
      }),
      authorize: async () => ({
        permissionEpoch: String(access.permissionEpoch),
        privacyEpoch: String(access.privacyEpoch),
      }),
    });
    const outcome = await service
      .runRegisteredQuery(query.id, groupBy, window, { signal })
      .finally(() => executorSettled);
    if (outcome.status === "partial" && outcome.result)
      return {
        kind: "partial",
        report: outcome.result.data as PagePerformanceReport,
        snapshotRef,
        sourceRevision,
        window,
      };
    if (outcome.status === "verified")
      return {
        kind: "ready",
        report: outcome.result.data as PagePerformanceReport,
        snapshotRef,
        sourceRevision,
        window,
      };
    return { kind: outcome.status === "denied" ? "denied" : "unavailable" };
  }

  async function report(groupBy: readonly string[], window: MetricWindow, disconnect: AbortSignal) {
    disconnect.throwIfAborted();
    if (
      activeReports >= limits.maxConcurrency ||
      [pool, cancellationPool].some(
        ({ waitingCount, idleCount }) => waitingCount > 0 && idleCount === 0,
      )
    )
      return { kind: "unavailable" };
    activeReports++;
    const signal = AbortSignal.any([disconnect, AbortSignal.timeout(limits.maxTimeMs)]);
    const listener = new AbortController();
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
        signal: listener.signal,
      });
    });
    const reading = readReport(groupBy, window, signal).finally(() => {
      activeReports--;
    });
    try {
      return await Promise.race([reading, stopped]);
    } finally {
      listener.abort();
    }
  }

  return { append, report, scope: access.scope };
}
