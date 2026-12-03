import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";

const MAX_BATCH_SIZE = 32;
const MAX_RESPONSE_BYTES = 4096;
const EXPORT_TIMEOUT_MS = 3000;
const MIN_RETRY_DELAY_MS = 150;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

export type TraceExportResult = {
  exported: number;
  dropped: number;
  retries: number;
  failedBatches: number;
};

export async function exportWorkerTraces(
  spans: ReadableSpan[],
  endpoint: URL,
  headers: Headers,
  totals: TraceExportResult,
): Promise<void> {
  // The deadline covers every batch, response read, and retry in this request.
  const deadline = Date.now() + EXPORT_TIMEOUT_MS;
  const signal = AbortSignal.timeout(EXPORT_TIMEOUT_MS);
  for (let offset = 0; offset < spans.length; offset += MAX_BATCH_SIZE) {
    const batch = spans.slice(offset, offset + MAX_BATCH_SIZE);
    const result = await sendBatch(batch, endpoint, headers, signal, deadline);
    totals.retries += result.retries;
    totals.exported += result.accepted;
    totals.dropped += batch.length - result.accepted;
    totals.failedBatches += Number(result.accepted < batch.length);
  }
}

async function sendBatch(
  batch: ReadableSpan[],
  endpoint: URL,
  headers: Headers,
  signal: AbortSignal,
  deadline: number,
): Promise<{ accepted: number; retries: number }> {
  let retries = 0;
  try {
    const serialized = JsonTraceSerializer.serializeRequest(batch);
    if (!serialized) return { accepted: 0, retries };
    const body = new Uint8Array(serialized);

    let response = await send(endpoint, headers, body, signal);
    if (!signal.aborted && (!response || RETRYABLE_STATUSES.has(response.status))) {
      const delay = retryDelay(response?.headers.get("retry-after"));
      await response?.body?.cancel();
      if (Date.now() + delay >= deadline) return { accepted: 0, retries };
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (signal.aborted) return { accepted: 0, retries };
      retries++;
      response = await send(endpoint, headers, body, signal);
    }
    if (!response || response.status !== 200) {
      await response?.body?.cancel();
      return { accepted: 0, retries };
    }
    const rejected = await readRejectedSpans(response, batch.length);
    return { accepted: batch.length - rejected, retries };
  } catch {
    // Transport and collector details are never included in diagnostics.
    return { accepted: 0, retries };
  }
}

async function send(
  endpoint: URL,
  headers: Headers,
  body: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
): Promise<Response | undefined> {
  if (signal.aborted) return undefined;
  return fetch(endpoint, { method: "POST", headers, body, redirect: "manual", signal }).catch(
    () => undefined,
  );
}

function retryDelay(header: string | null | undefined): number {
  if (header != null) {
    const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (!Number.isNaN(delay)) return Math.max(MIN_RETRY_DELAY_MS, delay);
  }
  return MIN_RETRY_DELAY_MS + Math.random() * MIN_RETRY_DELAY_MS;
}

async function readRejectedSpans(response: Response, size: number): Promise<number> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!response.body || contentType !== "application/json") {
    await response.body?.cancel();
    return size;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return size;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  text += decoder.decode();
  const result: unknown = JSON.parse(text);
  if (typeof result !== "object" || result === null || Array.isArray(result)) return size;
  if (!("partialSuccess" in result)) return 0;

  const { partialSuccess } = result;
  if (partialSuccess === null) return 0;
  if (typeof partialSuccess !== "object" || Array.isArray(partialSuccess)) return size;
  if (
    "errorMessage" in partialSuccess &&
    partialSuccess.errorMessage !== null &&
    typeof partialSuccess.errorMessage !== "string"
  ) {
    return size;
  }
  if (!("rejectedSpans" in partialSuccess)) return 0;
  const value = partialSuccess.rejectedSpans;
  if (value === null) return 0;
  if (typeof value === "string") return readQuotedCount(value, size);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(size, value)
    : size;
}

function readQuotedCount(value: string, size: number): number {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return size;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  if (digits.length === 0) return 0;

  // Check for a nonzero fractional part before any rounding by Number.
  const integerLength = digits.length + Number(exponent) - fraction.length;
  if (
    sign === "-" ||
    integerLength <= 0 ||
    integerLength > String(size).length ||
    /[1-9]/.test(digits.slice(integerLength))
  ) {
    return size;
  }
  const integer = digits.slice(0, integerLength).padEnd(integerLength, "0");
  return Math.min(size, Number(integer));
}
