import { createHash } from "node:crypto";
import { ChunkExecutor, Step } from "@croco/batch-core";
import { Problem, ProblemCategory } from "@croco/problems-core";
import { canonicalPayload, compileFact, validateRow } from "@croco/warehouse-core";
import {
  appendWarehouseReceiptManifest,
  createWarehouseReceiptManifest,
} from "@croco/warehouse-core/runtime";
import { openFileSource } from "./fileSource";
import { PipelineProblem } from "./PipelineProblem";
import type { Checkpointable, ItemReader } from "@croco/batch-core";
import type {
  Execution,
  ExecutionAttemptManager,
  ExecutionAttemptToken,
  ExecutionManager,
} from "@croco/execution-core";
import type { CanonicalRow, TrustedScope } from "@croco/warehouse-core";
import type {
  WarehouseBatchEvidence,
  WarehouseReceiptManifest,
  WarehouseRejection,
  AggregateRange,
  CatalogStore,
  SourceCoverage,
  WarehouseAccess,
  WarehouseQuality,
  WarehouseWriter,
  WarehousePublishRequest,
} from "@croco/warehouse-core/runtime";
import type { FileSource, FileSourceReader, FileSourceRecord } from "./fileSource";
import type { Projection } from "./projection";

export type PipelineProcessor = {
  readonly artifactHash: string;
  readonly dependencies: readonly string[];
  process(row: CanonicalRow): Promise<CanonicalRow | null> | CanonicalRow | null;
};
export type PipelineDefinition = {
  readonly id: string;
  readonly version: number;
  readonly source: {
    readonly id: string;
    readonly partitions: readonly FileSource[];
    readonly coverage: SourceCoverage;
  };
  readonly project: Projection;
  readonly processor?: PipelineProcessor;
  readonly load: "strict" | "quarantine";
  readonly resume: "checkpoint" | "restart-partition";
  readonly partitionSelection?: AggregateRange;
};
export interface PipelinePublication {
  readonly executions: ExecutionManager & ExecutionAttemptManager;
  publish(input: {
    readonly request: WarehousePublishRequest;
    readonly token: ExecutionAttemptToken;
    readonly result: Omit<PipelineResult, "snapshotId">;
    readonly signal?: AbortSignal;
  }): Promise<PipelineResult>;
}

export type PipelineRuntime = {
  readonly publication: PipelinePublication;
  readonly executions: ExecutionManager & ExecutionAttemptManager;
  readonly catalog: CatalogStore;
  readonly writer: WarehouseWriter;
  readonly resolveAccess: () => WarehouseAccess;
  readonly chunkSize: number;
  readonly maxAttempts: number;
  readonly previewLimit: number;
  readonly clock: () => Date;
  readonly signal?: AbortSignal;
  readonly maxInputRecords: number;
};
export type RunBinding = {
  readonly formatVersion: 3;
  readonly chunkSize: number;
  readonly pipelineId: string;
  readonly pipelineVersion: number;
  readonly sourceRevision: string;
  readonly inputHash: string;
  readonly targetModelVersion: string;
  readonly transformHash: string;
  readonly expectedHead: string | null;
  readonly expectedRevision: number;
  readonly scope: TrustedScope;
  readonly accessHash: string;
};
export type PipelineRejection = WarehouseRejection;
type Counts = {
  input: number;
  output: number;
  rejected: number;
  filtered: number;
  batches: number;
};
type Cursor = {
  partition: number;
  record: number;
  counts: Counts;
  partitionStart: Counts;
  manifest: WarehouseReceiptManifest;
  partitionStartManifest: WarehouseReceiptManifest;
};
type RecordEnvelope = FileSourceRecord & { partition: number };
type InputBatch = { readonly records: readonly RecordEnvelope[] };
type ProjectedEnvelope = {
  readonly rows: readonly CanonicalRow[];
  readonly batchId: string;
  readonly evidence: WarehouseBatchEvidence;
};
export type PipelineResult = {
  readonly executionId: string;
  readonly state: "published" | "partial";
  readonly inputCount: number;
  readonly outputCount: number;
  readonly rejectedCount: number;
  readonly filteredCount: number;
  readonly snapshotId: string | null;
};

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
};
const digest = (value: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
const canQuarantine = (error: unknown): error is Problem =>
  error instanceof Problem && error.category === ProblemCategory.ValidationError;
const zeroCounts = (): Counts => ({ input: 0, output: 0, rejected: 0, filtered: 0, batches: 0 });
const initialCursor = (bindingHash: string): Cursor => ({
  partition: 0,
  record: 0,
  counts: zeroCounts(),
  partitionStart: zeroCounts(),
  manifest: createWarehouseReceiptManifest(bindingHash),
  partitionStartManifest: createWarehouseReceiptManifest(bindingHash),
});

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertCursor(
  cursor: Cursor,
  readers: readonly FileSourceReader[],
  chunkSize: number,
  bindingHash: string,
): void {
  const validCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const validCounts = (value: Counts) =>
    value &&
    [value.input, value.output, value.rejected, value.filtered, value.batches].every(validCount) &&
    Object.values(value).every(validCount) &&
    value.batches <= value.input &&
    value.input === value.output + value.rejected + value.filtered;
  const prefix = readers
    .slice(0, cursor.partition)
    .reduce((sum, reader) => sum + reader.recordCount, 0);
  if (
    !validCount(cursor.record) ||
    cursor.record > (readers[cursor.partition]?.recordCount ?? 0) ||
    !validCounts(cursor.counts) ||
    !validCounts(cursor.partitionStart) ||
    cursor.counts.input !== prefix + cursor.record ||
    cursor.partitionStart.input !== prefix ||
    ![cursor.manifest, cursor.partitionStartManifest].every(
      (manifest) =>
        manifest &&
        manifest.formatVersion === 1 &&
        manifest.bindingHash === bindingHash &&
        validCount(manifest.count) &&
        /^[a-f0-9]{64}$/.test(manifest.hash) &&
        (manifest.count !== 0 || manifest.hash === bindingHash),
    ) ||
    cursor.manifest.count !== cursor.counts.batches ||
    cursor.manifest.count !==
      readers
        .slice(0, cursor.partition)
        .reduce((sum, reader) => sum + Math.ceil(reader.recordCount / chunkSize), 0) +
        Math.ceil(cursor.record / chunkSize) ||
    cursor.partitionStartManifest.count !== cursor.partitionStart.batches ||
    (cursor.record % chunkSize !== 0 && cursor.record !== readers[cursor.partition]?.recordCount) ||
    Object.keys(cursor.partitionStart).some(
      (key) => cursor.partitionStart[key as keyof Counts] > cursor.counts[key as keyof Counts],
    )
  )
    throw new PipelineProblem("invalid-checkpoint");
}

export function definePipeline(definition: PipelineDefinition): PipelineDefinition {
  if (
    !definition.id.trim() ||
    !Number.isSafeInteger(definition.version) ||
    definition.version < 1 ||
    !definition.source.id ||
    definition.source.coverage.sourceRef !== definition.source.id ||
    !definition.source.partitions.length ||
    !["strict", "quarantine"].includes(definition.load) ||
    !["checkpoint", "restart-partition"].includes(definition.resume)
  )
    throw new PipelineProblem("invalid-definition");
  const ids = new Set<string>();
  for (const partition of definition.source.partitions) {
    if (
      ids.has(partition.id) ||
      digest(partition.schema) !== digest(definition.project.source) ||
      (partition.replayability === "mutable" && definition.resume !== "restart-partition")
    )
      throw new PipelineProblem("invalid-definition");
    ids.add(partition.id);
  }
  if (
    definition.processor &&
    (!/^[a-f0-9]{64}$/.test(definition.processor.artifactHash) ||
      definition.processor.dependencies.some((ref) => !ref))
  )
    throw new PipelineProblem("invalid-definition");
  return Object.freeze({
    ...definition,
    source: freeze(structuredClone(definition.source)),
    ...(definition.partitionSelection
      ? { partitionSelection: freeze(structuredClone(definition.partitionSelection)) }
      : {}),
    ...(definition.processor
      ? {
          processor: Object.freeze({
            ...definition.processor,
            dependencies: Object.freeze([...definition.processor.dependencies]),
          }),
        }
      : {}),
  });
}

export function createPipelineOperations(input: PipelineDefinition, runtime: PipelineRuntime) {
  const definition = definePipeline(input);
  for (const limit of [
    runtime.chunkSize,
    runtime.maxAttempts,
    runtime.previewLimit,
    runtime.maxInputRecords,
  ])
    if (!Number.isSafeInteger(limit) || limit < 1) throw new PipelineProblem("invalid-definition");
  if (runtime.chunkSize > 10_000) throw new PipelineProblem("invalid-definition");
  if (runtime.publication.executions !== runtime.executions)
    throw new PipelineProblem("execution-fencing-required");
  if (!runtime.executions.supportsAttemptFencing())
    throw new PipelineProblem("execution-fencing-required");
  async function identities() {
    const target = await compileFact(definition.project.target);
    const transformHash = digest([
      await definition.project.artifactHash(),
      definition.processor?.artifactHash ?? null,
      definition.processor?.dependencies ?? [],
      definition.load,
    ]);
    const sourceRevision = digest(
      definition.source.partitions.map((partition) => [
        partition.id,
        partition.revision,
        partition.replayability,
      ]),
    );
    return {
      targetModelVersion: target.semanticHash,
      transformHash,
      sourceRevision,
      inputHash: digest([
        sourceRevision,
        definition.source.coverage,
        definition.partitionSelection ?? null,
      ]),
    };
  }
  async function open() {
    const readers: FileSourceReader[] = [];
    try {
      for (const source of definition.source.partitions) readers.push(await openFileSource(source));
      if (readers.reduce((sum, reader) => sum + reader.recordCount, 0) > runtime.maxInputRecords)
        throw new PipelineProblem("invalid-definition");
      return readers;
    } catch (error) {
      await Promise.all(readers.map((reader) => reader.close()));
      throw error;
    }
  }
  async function project(record: RecordEnvelope): Promise<CanonicalRow | null> {
    const row = definition.project.project(record.row);
    const output = definition.processor ? await definition.processor.process(row) : row;
    return output === null ? null : validateRow(definition.project.target, output);
  }
  async function validate() {
    const readers = await open();
    let rejectedCount = 0;
    try {
      for (let partition = 0; partition < readers.length; partition++) {
        let record;
        while ((record = await readers[partition].read()) !== null) {
          try {
            definition.project.project(record.row);
          } catch (error) {
            if (definition.load === "strict" || !canQuarantine(error)) throw error;
            rejectedCount++;
          }
        }
      }
      return {
        pipelineId: definition.id,
        ...(await identities()),
        inputCount: readers.reduce((sum, reader) => sum + reader.recordCount, 0),
        rejectedCount,
        validity: rejectedCount ? "partial" : "valid",
      };
    } finally {
      await Promise.all(readers.map((reader) => reader.close()));
    }
  }
  async function preview() {
    const readers = await open();
    const rows: CanonicalRow[] = [];
    const rejected: PipelineRejection[] = [];
    let inputCount = 0;
    try {
      outer: for (let partition = 0; partition < readers.length; partition++) {
        let record;
        while ((record = await readers[partition].read()) !== null) {
          if (inputCount >= runtime.previewLimit) break outer;
          inputCount++;
          try {
            const row = await project({ ...record, partition });
            if (row !== null) rows.push(row);
          } catch (error) {
            if (definition.load === "strict" || !canQuarantine(error)) throw error;
            rejected.push({
              sourceId: definition.source.partitions[partition].id,
              record: record.record,
              reason: error.code,
              sensitivity: "sensitive",
            });
          }
        }
      }
      return {
        pipelineId: definition.id,
        inputCount,
        rows,
        rejected,
        coverage: "preview" as const,
      };
    } finally {
      await Promise.all(readers.map((reader) => reader.close()));
    }
  }
  async function execute(executionId: string): Promise<PipelineResult> {
    const previous = await runtime.executions.get(executionId);
    const binding = previous.payload as RunBinding;
    const current = await identities();
    const access = runtime.resolveAccess();
    if (
      !binding ||
      binding.formatVersion !== 3 ||
      binding.chunkSize !== runtime.chunkSize ||
      binding.pipelineId !== definition.id ||
      binding.pipelineVersion !== definition.version ||
      Object.entries(current).some(
        ([name, value]) => binding[name as keyof RunBinding] !== value,
      ) ||
      binding.accessHash !== digest(access)
    )
      throw new PipelineProblem("binding-changed");
    if (
      previous.attempts > 0 &&
      definition.source.partitions.some((source) => source.replayability === "non-replayable")
    )
      throw new PipelineProblem("replay-unavailable");
    const readers = await open();
    let execution: Execution | undefined;
    let publicationStarted = false;
    let result: PipelineResult | undefined;
    const reportSecondaryFailure = (
      phase: "execution-state" | "failure-record" | "reader-close",
      readerIndex?: number,
    ): void => {
      try {
        // Error messages, stacks and arbitrary properties can contain source rows or credentials.
        console.error("[Pipeline] Secondary failure", {
          code: "etl-core/pipeline-secondary-failure",
          executionId,
          phase,
          outcome: result?.state ?? (publicationStarted ? "indeterminate" : "failed"),
          snapshotId: result?.snapshotId ?? null,
          ...(readerIndex === undefined ? {} : { readerIndex }),
        });
      } catch {
        // A failing diagnostic sink must not replace the primary error or committed publication.
        return;
      }
    };
    try {
      execution = await runtime.executions.start(executionId);
      const token = { executionId, attempt: execution.attempts };
      const bindingHash = digest(binding);
      const descriptor = await compileFact(definition.project.target);
      let cursor = initialCursor(bindingHash);
      const assertActive = async () => {
        const state = await runtime.executions.get(executionId);
        if (
          runtime.signal?.aborted ||
          state.status !== "running" ||
          state.attempts !== token.attempt ||
          digest(runtime.resolveAccess()) !== binding.accessHash
        )
          throw new PipelineProblem("interrupted");
      };
      const processedBatches = () =>
        readers
          .slice(0, cursor.partition)
          .reduce((sum, source) => sum + Math.ceil(source.recordCount / binding.chunkSize), 0) +
        Math.ceil(cursor.record / binding.chunkSize);
      const reader: ItemReader<InputBatch> & Checkpointable = {
        async read() {
          await assertActive();
          while (cursor.partition < readers.length) {
            const records: RecordEnvelope[] = [];
            while (records.length < binding.chunkSize) {
              await assertActive();
              const record = await readers[cursor.partition].read();
              if (record === null) break;
              cursor.record = record.record;
              records.push({ ...record, partition: cursor.partition });
            }
            if (records.length) return { records };
            cursor.partition++;
            cursor.record = 0;
            cursor.partitionStart = { ...cursor.counts };
            cursor.partitionStartManifest = { ...cursor.manifest };
          }
          return null;
        },
        getCheckpoint() {
          return {
            formatVersion: 3,
            bindingHash: digest(binding),
            cursor: structuredClone(cursor),
          };
        },
        getRestoredProcessedCount() {
          return processedBatches();
        },
        restoreCheckpoint(value: unknown) {
          const saved = value as { formatVersion: number; bindingHash: string; cursor: Cursor };
          if (
            !saved ||
            saved.formatVersion !== 3 ||
            saved.bindingHash !== digest(binding) ||
            !saved.cursor ||
            !Number.isSafeInteger(saved.cursor.partition) ||
            saved.cursor.partition < 0 ||
            saved.cursor.partition > readers.length
          )
            throw new PipelineProblem("invalid-checkpoint");
          assertCursor(saved.cursor, readers, binding.chunkSize, bindingHash);
          cursor = structuredClone(saved.cursor);
          while (
            cursor.partition < readers.length &&
            cursor.record === readers[cursor.partition].recordCount
          ) {
            cursor.partition++;
            cursor.record = 0;
            cursor.partitionStart = { ...cursor.counts };
            cursor.partitionStartManifest = { ...cursor.manifest };
          }
          if (cursor.partition < readers.length) {
            const source = definition.source.partitions[cursor.partition];
            if (source.replayability === "mutable" || definition.resume === "restart-partition") {
              cursor.record = 0;
              cursor.counts = { ...cursor.partitionStart };
              cursor.manifest = { ...cursor.partitionStartManifest };
            }
            readers[cursor.partition].restoreCheckpoint({
              sourceId: source.id,
              revision: source.revision,
              record: cursor.record,
            });
          }
        },
      };
      let unresolvedReceipt = false;
      const facade: ExecutionManager = {
        get: (id) => runtime.executions.get(id),
        create: (params) => runtime.executions.create(params),
        findMatching: (params) => runtime.executions.findMatching(params),
        start: (id) => runtime.executions.start(id),
        complete: (_id, result) => runtime.executions.completeAttempt(token, result),
        fail: (_id, error) =>
          runtime.executions.failAttempt(token, {
            ...error,
            message: "Pipeline attempt failed.",
            stack: undefined,
            ...(unresolvedReceipt ? { indeterminate: true } : {}),
          }),
        cancel: (id, reason) => runtime.executions.cancel(id, reason),
        retry: (id) => runtime.executions.retry(id),
        updateProgress: (_id, progress) =>
          runtime.executions.updateProgressAttempt(token, progress),
        checkpoint: (_id, checkpointKey, value) =>
          runtime.executions.checkpointAttempt(token, checkpointKey, value),
        timeout: (id) => runtime.executions.timeout(id),
        reconcileTimedOut: (options) => runtime.executions.reconcileTimedOut(options),
      };
      const candidateId = `etl:${executionId}`;
      const audit = (action: string) => ({
        reason: `Pipeline ${definition.id} ${action}`,
        expectedRevision: binding.expectedRevision,
        idempotencyKey: `${candidateId}:${action}`,
      });
      const candidate = await runtime.catalog.createCandidate({
        access,
        id: candidateId,
        transformHash: binding.transformHash,
        sourceRefs: [definition.source.id],
        expectedHead: binding.expectedHead,
        partitionSelection: definition.partitionSelection ?? null,
        audit: audit("create"),
      });
      const request = { access, candidateId, fence: candidate.fence };
      const step = new Step<InputBatch, ProjectedEnvelope>({
        name: definition.id,
        // One executor item is already a bounded, partition-local input range.
        chunkSize: 1,
        reader,
        processor: {
          async process({ records }) {
            const rows: CanonicalRow[] = [];
            const rejections: PipelineRejection[] = [];
            let filtered = 0;
            for (const record of records) {
              await assertActive();
              cursor.counts.input++;
              try {
                const row = await project(record);
                if (row === null) {
                  cursor.counts.filtered++;
                  filtered++;
                } else {
                  cursor.counts.output++;
                  rows.push(row);
                }
              } catch (error) {
                if (definition.load === "strict" || !canQuarantine(error)) throw error;
                cursor.counts.rejected++;
                rejections.push({
                  sourceId: definition.source.partitions[record.partition].id,
                  record: record.record,
                  reason: error.code,
                  sensitivity: "sensitive",
                });
              }
            }
            cursor.counts.batches++;
            const first = records[0];
            const last = records[records.length - 1];
            const batchId = digest([
              "etl-input-batch/v2",
              binding.sourceRevision,
              binding.transformHash,
              binding.targetModelVersion,
              definition.source.partitions[first.partition].id,
              first.record,
              last.record,
            ]);
            const next = await appendWarehouseReceiptManifest(cursor.manifest, {
              batchId,
              payloadHash: createHash("sha256")
                .update(JSON.stringify(rows.map((row) => canonicalPayload(descriptor, row))))
                .digest("hex"),
              sourceId: definition.source.partitions[first.partition].id,
              from: first.record,
              through: last.record,
              rejected: rejections.length,
              filtered,
              rejections,
            });
            cursor.manifest = next.manifest;
            return { rows, batchId, evidence: next.evidence };
          },
        },
        writer: {
          async write(items) {
            for (const item of items) {
              await assertActive();
              let receipt = await runtime.writer.write({
                ...request,
                batchId: item.batchId,
                attempt: token.attempt,
                rows: item.rows,
                evidence: item.evidence,
              });
              if (receipt.state === "indeterminate") {
                unresolvedReceipt = true;
                const reconciled = await runtime.writer.reconcileReceipt({
                  ...request,
                  batchId: item.batchId,
                  attempt: token.attempt,
                });
                if (reconciled !== null) receipt = reconciled;
                if (receipt.state === "durable") unresolvedReceipt = false;
              }
              if (
                receipt.state === "durable" &&
                (receipt.batchId !== item.batchId ||
                  !Number.isSafeInteger(receipt.attempt) ||
                  receipt.attempt < 1 ||
                  receipt.attempt > token.attempt ||
                  !receipt.evidence ||
                  digest(receipt.evidence) !== digest(item.evidence))
              )
                throw new PipelineProblem("receipt-unresolved");
              if (receipt.state !== "durable") {
                unresolvedReceipt = receipt.state === "indeterminate";
                throw new PipelineProblem("receipt-unresolved");
              }
            }
          },
        },
        classifyFailure: () => ({ retryable: false }),
      });
      const executor = new ChunkExecutor(facade);
      await executor.execute(executionId, step, {
        startExecution: false,
        completeExecution: false,
      });
      await assertActive();
      await executor.saveCheckpoint(
        executionId,
        step.name,
        reader.getCheckpoint(),
        processedBatches(),
      );
      const coverage = definition.source.coverage;
      const complete =
        cursor.counts.rejected === 0 &&
        ["complete", "empty"].includes(coverage.state) &&
        !coverage.gaps.length &&
        !coverage.late;
      const candidateResult: PipelineResult = {
        executionId,
        state: complete ? "published" : "partial",
        inputCount: cursor.counts.input,
        outputCount: cursor.counts.output,
        rejectedCount: cursor.counts.rejected,
        filteredCount: cursor.counts.filtered,
        snapshotId: null,
      };
      if (!complete) {
        await runtime.catalog.failCandidate({ ...request, audit: audit("partial") });
        await runtime.executions.failAttempt(token, {
          code: "etl-core/partial-coverage",
          message: "Pipeline coverage is partial; candidate was not published.",
          retryable: false,
        });
        result = candidateResult;
        return result;
      }
      const quality: WarehouseQuality = {
        freshness: { observedAt: previous.metadata?.observedAt as string, newestEventAt: null },
        temporalCompleteness: "complete",
        populationCoverage: "complete",
        validity: "valid",
        reproducibility: "reproducible",
        sourceCoverage: [{ ...coverage, state: cursor.counts.input === 0 ? "empty" : "complete" }],
      };
      await runtime.catalog.sealCandidate({
        ...request,
        expectedManifest: cursor.manifest,
        attempt: token.attempt,
        quality,
        audit: audit("seal"),
      });
      await assertActive();
      publicationStarted = true;
      result = await runtime.publication.publish({
        request: { ...request, audit: audit("publish") },
        token,
        result: candidateResult,
        signal: runtime.signal,
      });
      return result;
    } catch (error) {
      if (execution) {
        let phase: "execution-state" | "failure-record" = "execution-state";
        try {
          const state = await runtime.executions.get(executionId);
          if (state.status === "running" && state.attempts === execution.attempts) {
            phase = "failure-record";
            await runtime.executions.failAttempt(
              { executionId, attempt: execution.attempts },
              {
                code: error instanceof Problem ? error.code : "etl-core/pipeline-failed",
                message: "Pipeline attempt failed.",
                retryable: false,
                indeterminate:
                  publicationStarted ||
                  (error instanceof Problem && error.code === "WAREHOUSE_COMMIT_INDETERMINATE") ||
                  (error instanceof PipelineProblem && error.reason === "receipt-unresolved"),
              },
            );
          }
        } catch {
          reportSecondaryFailure(phase);
        }
      }
      throw error;
    } finally {
      const cleanup = await Promise.allSettled(readers.map(async (reader) => reader.close()));
      for (const [index, closed] of cleanup.entries())
        if (closed.status === "rejected") reportSecondaryFailure("reader-close", index);
    }
  }

  async function run() {
    await validate();
    const access = runtime.resolveAccess();
    const dataset = await runtime.catalog.describeDataset({ access });
    const identity = await identities();
    if (dataset.descriptor.semanticHash !== identity.targetModelVersion)
      throw new PipelineProblem("binding-changed");
    const binding: RunBinding = {
      formatVersion: 3,
      chunkSize: runtime.chunkSize,
      pipelineId: definition.id,
      pipelineVersion: definition.version,
      ...identity,
      expectedHead: dataset.headId,
      expectedRevision: dataset.revision,
      scope: access.scope,
      accessHash: digest(access),
    };
    const execution = await runtime.executions.create({
      type: "etl",
      payload: binding,
      maxAttempts: runtime.maxAttempts,
      metadata: { observedAt: runtime.clock().toISOString() },
    });
    return execute(execution.id);
  }
  async function retry(executionId: string) {
    const execution = await runtime.executions.get(executionId);
    if ((execution.payload as RunBinding)?.pipelineId !== definition.id)
      throw new PipelineProblem("binding-changed");
    const binding = execution.payload as RunBinding;
    const current = await identities();
    if (
      binding.formatVersion !== 3 ||
      binding.chunkSize !== runtime.chunkSize ||
      binding.pipelineVersion !== definition.version ||
      Object.entries(current).some(
        ([name, value]) => binding[name as keyof RunBinding] !== value,
      ) ||
      binding.accessHash !== digest(runtime.resolveAccess())
    )
      throw new PipelineProblem("binding-changed");
    if (definition.source.partitions.some((source) => source.replayability === "non-replayable"))
      throw new PipelineProblem("replay-unavailable");
    await validate();
    await runtime.executions.retry(executionId);
    return execute(executionId);
  }
  async function status(executionId: string) {
    const execution = await runtime.executions.get(executionId);
    if ((execution.payload as RunBinding)?.pipelineId !== definition.id)
      throw new PipelineProblem("binding-changed");
    const access = runtime.resolveAccess();
    if (
      !access.roles.includes("read") ||
      digest((execution.payload as RunBinding).scope) !== digest(access.scope)
    )
      throw new PipelineProblem("binding-changed");
    return execution;
  }
  return { validate, preview, run, retry, status };
}
