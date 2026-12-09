import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { Pool } from "pg";
import { build } from "tsup";
import { createPagePerformanceIngest } from "@croco/analytics-core";
import { PagePerformanceProblem, parsePagePerformanceGroupBy } from "@croco/metrics-core";
import { postgresResource } from "@croco/testing-resources";
import { MetricReadProblem } from "@croco/metrics-core/runtime";
import { WarehouseContractError } from "@croco/warehouse-core";
import { createPerformanceCoverage, performanceReportWindow } from "./performanceCoverage";
import { createPerformanceWarehouse, PERFORMANCE_REPORT_TIMEOUT_MS } from "./performanceWarehouse";

async function main() {
  const shutdown = new AbortController();
  const requestShutdown = () => shutdown.abort();
  process.once("SIGTERM", requestShutdown);
  process.once("SIGINT", requestShutdown);
  if (process.send) {
    process.once("disconnect", requestShutdown);
    if (!process.connected) requestShutdown();
  }
  const releaseShutdownListeners = () => {
    process.off("SIGTERM", requestShutdown);
    process.off("SIGINT", requestShutdown);
    process.off("disconnect", requestShutdown);
    if (process.connected) process.disconnect?.();
  };
  if (shutdown.signal.aborted) {
    releaseShutdownListeners();
    return;
  }
  let directory: string | undefined;
  const runId = randomUUID();
  const fixtureToken = process.env.CROCO_PERFORMANCE_REPORT_TOKEN ?? randomUUID();
  console.log("Starting the local PostgreSQL performance fixture");
  const resource = await postgresResource({ id: "page-performance", mode: "commit" })
    .start({
      register: () => undefined,
      testId: runId,
      workerId: runId,
    })
    .catch((error: unknown) => {
      releaseShutdownListeners();
      throw error;
    });
  console.log("PostgreSQL fixture is ready. Building the browser bundle.");
  const pool = new Pool({
    connectionString: resource.connection.connectionString,
    max: 8,
    connectionTimeoutMillis: PERFORMANCE_REPORT_TIMEOUT_MS,
    statement_timeout: PERFORMANCE_REPORT_TIMEOUT_MS,
  });
  const cancellationPool = new Pool({
    connectionString: resource.connection.connectionString,
    max: 4,
    connectionTimeoutMillis: PERFORMANCE_REPORT_TIMEOUT_MS,
  });
  const server = createServer();
  try {
    if (shutdown.signal.aborted) return;
    directory = await mkdtemp(join(tmpdir(), "croco-page-performance-"));
    const documentLifetime = 60 * 60 * 1000;
    const coverage = createPerformanceCoverage(documentLifetime);
    const documents = new Map<
      string,
      {
        documentId: string;
        subjectRef: string;
        started: number;
        expires: number;
        messages: number;
        consent: boolean;
        collectionMode?: "document" | "soft-navigation";
        pageTemplate: string;
        dropped: number;
      }
    >();
    const documentById = (id: string) =>
      [...documents.values()].find((visit) => visit.documentId === id);
    const warehouse = await createPerformanceWarehouse(
      pool,
      cancellationPool,
      (id) => {
        const visit = documentById(id);
        return !!visit?.consent && visit.expires > Date.now();
      },
      (window) => {
        const start = Date.parse(window.from);
        const end = Date.parse(window.to);
        const consentDenied = [...documents.values()].filter(
          (visit) => !visit.consent && visit.started >= start && visit.started < end,
        ).length;
        return coverage.summarize(window, consentDenied);
      },
    );
    await build({
      entry: [resolve("src/performanceBrowser.tsx")],
      platform: "browser",
      format: ["iife"],
      outDir: directory,
      noExternal: [/.*/],
      minify: true,
      dts: false,
      config: false,
      define: { "process.env.NODE_ENV": '"production"' },
      esbuildOptions(options) {
        const require = createRequire(resolve("package.json"));
        options.alias = {
          react: dirname(require.resolve("react/package.json")),
          "react-dom": dirname(require.resolve("react-dom/package.json")),
        };
      },
    });
    const script = await readFile(join(directory, "performanceBrowser.global.js"));
    const startedAt = Date.now();
    if (shutdown.signal.aborted) return;
    const listening = once(server, "listening");
    server.listen(Number(process.env.PORT ?? 4396), "127.0.0.1");
    await listening;
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ingest = createPagePerformanceIngest({
      allowedOrigins: [origin],
      maxAgeMs: documentLifetime,
      maxClockSkewMs: 1000,
      onFailure({ phase, code }) {
        console.warn("Page performance ingest failed", { phase, code });
      },
      async authorize(request) {
        const visitProof = request.headers.get("x-visit") ?? "";
        const context = documents.get(visitProof);
        if (!context || context.expires <= Date.now()) return null;
        return {
          scope: {
            application: warehouse.scope.application,
            environment: warehouse.scope.environment,
            tenant: "fixture",
          },
          subjectRef: context.subjectRef,
          documentId: context.documentId,
          pageTemplate: context.pageTemplate,
          allowedPageTemplates: ["landing", "other"],
          device: "browser",
          deployRef: "local-fixture",
          libraryVersion: "6.2.3",
          samplingPolicy:
            context.collectionMode === "soft-navigation"
              ? "consented-fixture-soft"
              : "consented-fixture-document",
          consent: context.consent,
        };
      },
      async admit(authority) {
        const context = documentById(authority.documentId);
        if (!context || context.messages >= 128) return false;
        context.messages++;
        return true;
      },
      async append(authority, rows, browserCoverage) {
        if (
          authority.samplingPolicy === "consented-fixture-document" &&
          rows.some((row) => row.navigationType === "soft-navigation")
        )
          return "denied";
        const visit = documentById(authority.documentId);
        const result = await warehouse.append(authority, rows, browserCoverage);
        if (result === "accepted" && visit) {
          // Keep receipt evidence after the document expires. The live bindings
          // and per-document request quota bound the number of receipts per hour.
          visit.dropped = coverage.record(browserCoverage, visit.dropped);
        }
        return result;
      },
    });
    server.on("request", (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "origin");
      let operation: "request" | "report" | "ingest" = "request";
      void (async () => {
        let url: URL;
        try {
          url = new URL(req.url ?? "/", origin);
        } catch {
          res.writeHead(400).end();
          return;
        }
        if (url.pathname === "/performance/browser.js") {
          res.setHeader("Content-Type", "text/javascript");
          res.end(script);
        } else if (url.pathname === "/performance/consent") {
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" }).end();
            return;
          }
          const visitProof = req.headers["x-visit"];
          const visit = typeof visitProof === "string" ? documents.get(visitProof) : undefined;
          if (req.headers.origin !== origin || !visit || visit.expires <= Date.now()) {
            res.writeHead(403).end();
            return;
          }
          const mode = req.headers["x-collection-mode"];
          if (mode !== "document" && mode !== "soft-navigation") {
            res.writeHead(400).end();
            return;
          }
          if (visit.collectionMode && visit.collectionMode !== mode) {
            res.writeHead(409).end();
            return;
          }
          visit.collectionMode = mode;
          visit.consent = true;
          res.writeHead(204).end();
        } else if (url.pathname === "/performance/ingest") {
          operation = "ingest";
          const headers = new Headers();
          for (let index = 0; index < req.rawHeaders.length; index += 2)
            headers.append(req.rawHeaders[index], req.rawHeaders[index + 1]);
          const disconnected = new AbortController();
          res.once("close", () => disconnected.abort());
          const init = {
            method: req.method,
            headers,
            signal: disconnected.signal,
            ...(req.method === "POST"
              ? {
                  body: Readable.toWeb(
                    Readable.from(req.iterator({ destroyOnReturn: false })),
                  ) as ReadableStream<Uint8Array>,
                  duplex: "half" as const,
                }
              : {}),
          };
          const response = await ingest(new Request(new URL("/performance/ingest", origin), init));
          if (!req.complete) res.setHeader("Connection", "close");
          res.writeHead(response.status, Object.fromEntries(response.headers)).end();
        } else if (url.pathname === "/performance/report") {
          operation = "report";
          if (req.headers.authorization !== `Bearer ${fixtureToken}`) {
            res.writeHead(403).end();
            return;
          }
          const minutes = url.searchParams.get("minutes") ?? "60";
          if (!/^(?:[1-9]|[1-5][0-9]|60)$/.test(minutes)) {
            res.writeHead(400).end();
            return;
          }
          let groupBy: ReturnType<typeof parsePagePerformanceGroupBy>;
          try {
            groupBy = parsePagePerformanceGroupBy(
              url.searchParams.getAll("groupBy").filter(Boolean),
            );
          } catch (error) {
            if (!(error instanceof PagePerformanceProblem)) throw error;
            res.writeHead(400).end();
            return;
          }
          const window = performanceReportWindow(startedAt, Date.now(), Number(minutes));
          const disconnected = new AbortController();
          const abort = () => disconnected.abort();
          res.once("close", abort);
          try {
            if (res.destroyed) return;
            const report = await warehouse.report(groupBy, window, disconnected.signal);
            if (res.destroyed) return;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(report));
          } finally {
            res.off("close", abort);
          }
        } else if (url.pathname === "/" || url.pathname === "/other") {
          if (req.method !== "GET") {
            res.writeHead(405, { Allow: "GET" }).end();
            return;
          }
          const destination = req.headers["sec-fetch-dest"];
          const wantsDocument =
            destination === "document" ||
            (destination === undefined && req.headers.accept?.includes("text/html"));
          if (!wantsDocument) {
            res.writeHead(406).end();
            return;
          }
          const now = Date.now();
          for (const [id, context] of documents) if (context.expires < now) documents.delete(id);
          if (documents.size >= 128) {
            res.writeHead(429).end();
            return;
          }
          const documentId = randomUUID();
          const visitProof = randomUUID();
          documents.set(visitProof, {
            documentId,
            subjectRef: randomUUID(),
            started: now,
            expires: now + documentLifetime,
            messages: 0,
            consent: false,
            dropped: 0,
            pageTemplate: url.pathname === "/" ? "landing" : "other",
          });
          res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
          res.end(
            `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page performance</title><div style="width:min(100% - 2rem,68rem);margin:1rem auto"><button type="button" id="enable-collection" style="color:#192a2a">Enable performance collection</button> <button type="button" id="soft-navigation">Open another page</button><p id="collection-status" role="status" hidden></p><div id="route-content"></div></div><div id="root" data-document="${documentId}" data-visit-proof="${visitProof}"></div><script src="/performance/browser.js" defer></script></html>`,
          );
        } else {
          res.writeHead(404).end();
        }
      })().catch((error: unknown) => {
        if (res.destroyed) return;
        const code = safeDiagnosticCode(error);
        console.warn("Page performance request failed", { operation, code });
        const tooBroad =
          operation === "report" &&
          [
            "metrics-core/result-budget-exceeded",
            "WAREHOUSE_READ_LIMIT",
            "WAREHOUSE_READ_BYTES",
          ].includes(code);
        if (!res.headersSent) res.writeHead(tooBroad ? 413 : 503);
        res.end();
      });
    });
    console.log(`Page performance: ${origin}`);
    if (!shutdown.signal.aborted) await once(shutdown.signal, "abort");
  } finally {
    try {
      await close();
    } finally {
      releaseShutdownListeners();
    }
  }

  async function close() {
    try {
      if (server.listening) await new Promise<void>((closed) => server.close(() => closed()));
      const closed = await Promise.allSettled([cancellationPool.end(), pool.end()]);
      for (const result of closed) if (result.status === "rejected") throw result.reason;
    } finally {
      try {
        await resource.dispose?.();
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  }
}
function safeDiagnosticCode(error: unknown): string {
  if (error instanceof MetricReadProblem || error instanceof WarehouseContractError)
    return error.code;
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    const code = error.code;
    if (/^[0-9A-Z]{5}$/.test(code) || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(code))
      return code;
  }
  return "unexpected";
}

void main();
