import {
  PagePerformanceProblem,
  isPagePerformanceDocumentId,
  isPagePerformanceToken,
  pagePerformanceVisitId,
  pagePerformanceSoftVisitId,
  parsePagePerformanceBrowserCoverage,
  parsePagePerformanceObservation,
} from "@croco/metrics-core";
import { CROCO_PROBLEM_CODE_REGISTRY, Problem } from "@croco/problems-core";
import type { PagePerformanceBrowserCoverage, PagePerformanceSample } from "@croco/metrics-core";

const MAX_BYTES = 16_384;
const MAX_ROWS = 32;
const RECEIVE_TIMEOUT_MS = 5_000;

export type PagePerformanceCollectionAuthority = Readonly<{
  scope: { application: string; environment: string; tenant: string };
  subjectRef: string;
  documentId: string;
  pageTemplate: string;
  allowedPageTemplates?: readonly string[];
  device: string;
  deployRef: string;
  libraryVersion: string;
  samplingPolicy: string;
  consent: boolean;
}>;

type PersistedObservation = Omit<PagePerformanceSample, "revision" | "value"> &
  Readonly<{
    revision: string;
    value: string;
    subjectRef: string;
  }>;

async function readBatch(
  request: Request,
  signal: AbortSignal,
): Promise<{ observations: unknown[]; coverage: PagePerformanceBrowserCoverage }> {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !request.body
  )
    throw new PagePerformanceProblem();

  signal.throwIfAborted();
  const reader = request.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const body = new Uint8Array(MAX_BYTES);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      if (length + chunk.value.length > body.length) {
        cancel();
        throw new PagePerformanceProblem();
      }
      body.set(chunk.value, length);
      length += chunk.value.length;
    }
    const data: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, length)),
    );
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      Object.keys(data).length !== 2 ||
      !Object.hasOwn(data, "observations") ||
      !Object.hasOwn(data, "coverage")
    )
      throw new PagePerformanceProblem();
    const batch = data as Record<string, unknown>;
    if (!Array.isArray(batch.observations) || batch.observations.length > MAX_ROWS)
      throw new PagePerformanceProblem();
    return {
      observations: batch.observations,
      coverage: parsePagePerformanceBrowserCoverage(batch.coverage),
    };
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export function createPagePerformanceIngest(options: {
  allowedOrigins: readonly string[];
  maxAgeMs: number;
  maxClockSkewMs: number;
  authorize: (request: Request) => Promise<PagePerformanceCollectionAuthority | null>;
  /** Reserve one request against the application's bounded ingest quota. */
  admit: (authority: PagePerformanceCollectionAuthority) => Promise<boolean>;
  /** Commit only while the visit is currently eligible. The application must fence this write
   * against concurrent consent withdrawal or visit deletion using its durable authorization state.
   * Preserve identical replay and reject conflicting revisions. Record browser loss as reported evidence.
   * Coverage-only batches have no observation rows and must not create an empty warehouse publication.
   */
  append: (
    authority: PagePerformanceCollectionAuthority,
    rows: readonly PersistedObservation[],
    coverage: PagePerformanceBrowserCoverage,
  ) => Promise<"accepted" | "conflict" | "denied">;
  /** Stable application and adapter Problem codes that may be included in diagnostics. */
  diagnosticProblemCodes?: readonly string[];
  /** Observe operational failures without receiving request data or exception messages. */
  onFailure?: (failure: {
    phase: "authorize" | "admit" | "clock" | "append";
    code: string;
  }) => void | Promise<void>;
  clock?: () => number;
}): (request: Request) => Promise<Response> {
  const { maxAgeMs, maxClockSkewMs, onFailure } = options;
  const allowedOrigins = new Set(options.allowedOrigins);
  const diagnosticProblemCodes = new Set(options.diagnosticProblemCodes);
  if (
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs < 1 ||
    !Number.isSafeInteger(maxClockSkewMs) ||
    maxClockSkewMs < 0 ||
    !allowedOrigins.size ||
    allowedOrigins.has("null")
  )
    throw new PagePerformanceProblem();

  type Phase = Parameters<NonNullable<typeof onFailure>>[0]["phase"];
  function unavailable(phase: Phase, fallbackCode: string, error?: unknown) {
    if (onFailure) {
      // Diagnostics must preserve the original ingest response, even if the observer fails.
      void Promise.resolve()
        .then(() => {
          const problemCode = error instanceof Problem ? error.code : undefined;
          const code =
            problemCode &&
            (diagnosticProblemCodes.has(problemCode) ||
              CROCO_PROBLEM_CODE_REGISTRY.problems.some((entry) => entry.code === problemCode))
              ? problemCode
              : fallbackCode;
          return onFailure({ phase, code });
        })
        .catch(() => undefined);
    }
    return new Response(null, { status: 503 });
  }

  return async (request) => {
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const origin = request.headers.get("origin");
    if (!origin || !allowedOrigins.has(origin)) return new Response(null, { status: 403 });
    let phase: Phase = "authorize";
    try {
      const authority = structuredClone(await options.authorize(request));
      if (!authority || !authority.consent) return new Response(null, { status: 403 });
      phase = "admit";
      if (!(await options.admit(authority))) return new Response(null, { status: 429 });
      let batch: Awaited<ReturnType<typeof readBatch>>;
      const deadline = new AbortController();
      const signal = AbortSignal.any([request.signal, deadline.signal]);
      const timeout = setTimeout(() => deadline.abort(), RECEIVE_TIMEOUT_MS);
      try {
        batch = await readBatch(request, signal);
      } catch {
        return new Response(null, { status: signal.aborted ? 408 : 400 });
      } finally {
        clearTimeout(timeout);
      }
      phase = "authorize";
      const current = structuredClone(await options.authorize(request));
      if (
        !current ||
        !current.consent ||
        JSON.stringify([
          current.scope.application,
          current.scope.environment,
          current.scope.tenant,
          current.subjectRef,
          current.documentId,
        ]) !==
          JSON.stringify([
            authority.scope.application,
            authority.scope.environment,
            authority.scope.tenant,
            authority.subjectRef,
            authority.documentId,
          ])
      )
        return new Response(null, { status: 403 });
      const {
        pageTemplate,
        device,
        deployRef,
        libraryVersion,
        samplingPolicy,
        subjectRef,
        documentId,
      } = current;
      if (
        ![pageTemplate, device, deployRef, libraryVersion, samplingPolicy, subjectRef].every(
          isPagePerformanceToken,
        ) ||
        !isPagePerformanceDocumentId(documentId) ||
        subjectRef === documentId ||
        subjectRef.startsWith(documentId + ":")
      )
        return unavailable("authorize", "invalid-authority");
      phase = "clock";
      const now = (options.clock ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0) return unavailable("clock", "invalid-clock");
      let rows: PersistedObservation[];
      try {
        rows = batch.observations.map((entry) => {
          const { pageTemplateHint, ...observation } = parsePagePerformanceObservation(entry);
          let template = pageTemplate;
          const prefix = documentId + ":soft:";
          const knownDocument =
            observation.navigationType === "back-forward-cache"
              ? /^[1-9]\d{0,6}$/.test(observation.pageInstance.slice(documentId.length + 9)) &&
                pagePerformanceVisitId(
                  documentId,
                  Number(observation.pageInstance.slice(documentId.length + 9)),
                ) === observation.pageInstance
              : observation.navigationType === "soft-navigation"
                ? observation.pageInstance.startsWith(prefix) &&
                  /^[1-9]\d{0,15}$/.test(observation.pageInstance.slice(prefix.length)) &&
                  pagePerformanceSoftVisitId(
                    documentId,
                    Number(observation.pageInstance.slice(prefix.length)),
                  ) === observation.pageInstance
                : pagePerformanceVisitId(documentId) === observation.pageInstance;
          if (pageTemplateHint) {
            if (!current.allowedPageTemplates?.includes(pageTemplateHint))
              throw new PagePerformanceProblem();
            template = pageTemplateHint;
          } else if (observation.navigationType === "soft-navigation") {
            throw new PagePerformanceProblem();
          }
          if (
            !knownDocument ||
            Date.parse(observation.startedAt) < now - maxAgeMs ||
            Date.parse(observation.observedAt) > now + maxClockSkewMs
          )
            throw new PagePerformanceProblem();
          return {
            ...observation,
            revision: String(observation.revision),
            value: String(observation.value),
            pageTemplate: template,
            device,
            deployRef,
            libraryVersion,
            samplingPolicy,
            subjectRef,
          };
        });
      } catch {
        return new Response(null, { status: 400 });
      }
      phase = "append";
      const result = await options.append(current, rows, batch.coverage);
      return new Response(null, {
        status: result === "accepted" ? 204 : result === "conflict" ? 409 : 403,
      });
    } catch (error) {
      return unavailable(phase, "unexpected", error);
    }
  };
}
