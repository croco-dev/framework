import type { DeferredRegionDefinition, DeferredRegionLoaderInput } from "../routes/shell";
import { isObservableDuration } from "./shellStream";

// Match declarations and readers across the published ESM and CommonJS entry points.
export const readPlacedRegion = Symbol.for("@croco/meta-vite.readPlacedRegion");
export const placedRegion = Symbol.for("@croco/meta-vite.placedRegion");

export function isPlacedRegion(definition: DeferredRegionDefinition): boolean {
  return Object.hasOwn(definition, placedRegion);
}

export type PlacedRegionResult<Value> =
  | { readonly status: "loaded"; readonly value: Value }
  | { readonly status: "failed" };

/**
 * Per-request deferred region store.
 * RenderServer creates one store per request and passes its reader through
 * component props, so parallel fetches and cancellation never mix tenant,
 * auth, or request data across concurrent requests.
 */
export type DeferredRegionReader = {
  readonly signal: AbortSignal;
  readRegion(id: string): Promise<unknown>;
  [readPlacedRegion]?<Value>(
    definition: DeferredRegionDefinition<Value>,
  ): Promise<PlacedRegionResult<Value>>;
};

export function createDeferredRegionStore(
  regions: readonly DeferredRegionDefinition[],
  signal: AbortSignal,
  regionTimeoutMs: number,
  input?: Omit<DeferredRegionLoaderInput, "signal"> & {
    readonly onPlacedRegionFailure?: (id: string, error: unknown) => void;
  },
): { readonly reader: DeferredRegionReader; readonly settle: () => Promise<RegionSettleCounts> } {
  const { reader, settle } = createRenderDeferredRegionStore(
    regions,
    signal,
    regionTimeoutMs,
    input,
  );
  return { reader, settle };
}

export function createRenderDeferredRegionStore(
  regions: readonly DeferredRegionDefinition[],
  signal: AbortSignal,
  regionTimeoutMs: number,
  input?: Parameters<typeof createDeferredRegionStore>[3],
) {
  const { onPlacedRegionFailure, ...loaderInput } = input ?? {};
  const started = new Map<string, Promise<unknown>>();
  const placedResults = new Map<string, Promise<PlacedRegionResult<unknown>>>();
  const counts: RegionSettleCounts = { settled: 0, failed: 0, cancelled: 0 };
  let firstRegionStartedAt: number | undefined;
  let lastRegionSettledAt: number | undefined;
  const recordSettlement = (outcome: "settled" | "failed" | "cancelled") => {
    counts[outcome] += 1;
    lastRegionSettledAt = signal.aborted ? undefined : performance.now();
  };

  const reader: DeferredRegionReader = {
    signal,
    readRegion(id: string): Promise<unknown> {
      const existing = started.get(id);
      if (existing) {
        return existing;
      }

      const definition = regions.find((region) => region.id === id);
      if (!definition) {
        return Promise.reject(new DeferredRegionUnknownError(id));
      }

      if (!signal.aborted) firstRegionStartedAt ??= performance.now();
      const task = runRegion(definition, signal, regionTimeoutMs, loaderInput).then(
        (value) => {
          recordSettlement("settled");
          return value;
        },
        (error) => {
          recordSettlement(isCancelError(error, signal) ? "cancelled" : "failed");
          throw error;
        },
      );
      started.set(id, task);
      return task;
    },
    [readPlacedRegion]<Value>(definition: DeferredRegionDefinition<Value>) {
      const { id } = definition;
      if (regions.find((region) => region.id === id) !== definition) {
        throw new DeferredRegionUnknownError(id);
      }

      let result = placedResults.get(id);
      if (!result) {
        result = reader.readRegion(id).then(
          (value) => ({ status: "loaded", value }),
          (error: unknown) => {
            onPlacedRegionFailure?.(id, error);
            return { status: "failed" };
          },
        );
        placedResults.set(id, result);
      }
      // Identity validation above ties this result to the definition's loader.
      return result as Promise<PlacedRegionResult<Value>>;
    },
  };

  const settleStarted = async (): Promise<RegionSettleCounts> => {
    await Promise.allSettled(started.values());
    if (
      firstRegionStartedAt !== undefined &&
      lastRegionSettledAt !== undefined &&
      counts.settled + counts.failed + counts.cancelled === started.size
    ) {
      const elapsed = lastRegionSettledAt - firstRegionStartedAt;
      if (isObservableDuration(elapsed, input?.context?.platform)) {
        counts.regionsDurationMs = elapsed;
      }
    }
    return { ...counts };
  };

  return {
    reader,
    settleStarted,
    settle: () => {
      for (const region of regions) {
        if (!isPlacedRegion(region)) {
          void reader.readRegion(region.id);
        }
      }
      return settleStarted();
    },
  };
}

export type RegionSettleCounts = {
  settled: number;
  failed: number;
  cancelled: number;
  regionsDurationMs?: number;
};

export class DeferredRegionUnknownError extends Error {
  readonly code = "meta-vite/deferred-region-unknown" as const;

  constructor(regionId: string) {
    super(`Unknown deferred region '${regionId}'`);
    this.name = "DeferredRegionUnknownError";
  }
}

export class DeferredRegionTimeoutError extends Error {
  readonly code = "meta-vite/deferred-region-timeout" as const;

  constructor(regionId: string, timeoutMs: number) {
    super(`Deferred region '${regionId}' timed out after ${timeoutMs}ms`);
    this.name = "DeferredRegionTimeoutError";
  }
}

export class DeferredRegionCancelledError extends Error {
  readonly code = "meta-vite/deferred-region-cancelled" as const;

  constructor(reason?: unknown) {
    super("Deferred region cancelled");
    this.name = "DeferredRegionCancelledError";
    if (reason !== undefined) {
      this.cause = reason;
    }
  }
}

async function runRegion(
  definition: DeferredRegionDefinition,
  signal: AbortSignal,
  defaultTimeoutMs: number,
  input?: Omit<DeferredRegionLoaderInput, "signal">,
): Promise<unknown> {
  if (signal.aborted) {
    throw toDeferredRegionAbortError(signal.reason);
  }

  const timeoutMs = normalizeTimeout(definition.timeoutMs, defaultTimeoutMs);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const regionController = new AbortController();
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abortRegion = (reason: unknown) => {
    rejectAbort?.(toDeferredRegionAbortError(reason));
    regionController.abort(reason);
  };
  const forwardAbort = () => abortRegion(signal.reason);
  signal.addEventListener("abort", forwardAbort, { once: true });

  try {
    const loaderResult = new Promise<unknown>((resolve) => {
      resolve(definition.loader({ ...input, signal: regionController.signal }));
    });
    if (timeoutMs !== undefined) {
      timeoutId = setTimeout(
        () => abortRegion(new DeferredRegionTimeoutError(definition.id, timeoutMs)),
        timeoutMs,
      );
    }
    return await Promise.race([loaderResult, aborted]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    signal.removeEventListener("abort", forwardAbort);
  }
}

function normalizeTimeout(value: number | undefined, fallback: number): number | undefined {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return undefined;
  }

  return Math.floor(candidate);
}

function isCancelError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted && error === signal.reason) {
    return true;
  }

  return (
    error instanceof DeferredRegionTimeoutError ||
    error instanceof DeferredRegionCancelledError ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
  );
}

function toDeferredRegionAbortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new DeferredRegionCancelledError(reason);
}
