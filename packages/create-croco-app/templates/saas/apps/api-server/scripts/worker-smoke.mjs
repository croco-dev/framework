import { createServer } from "node:http";
import { unstable_dev } from "wrangler";
const artifact = process.argv.includes("--artifact");
const entry = artifact ? "dist/wrangler/worker.js" : "src/worker.ts";
const options = {
  bundle: !artifact,
  port: 0,
  inspectorPort: 0,
  config: "wrangler.toml",
  local: true,
  logLevel: "error",
  vars: {
    SAAS_PROVIDER_PROFILE: "saas-cloudflare",
    PRIVATE_SENTINEL: "private-worker-binding",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
    CROCO_WORKER_OTLP_AUTHORIZATION: "",
  },
  experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
};
const worker = await unstable_dev(entry, options);
try {
  await Promise.all(
    ["fixture-request-one", "fixture-request-two"].map(async (requestId) => {
      const response = await worker.fetch("http://example.com/ops/health", {
        headers: { "x-request-id": requestId },
      });
      const body = await response.json();
      if (
        response.status !== 200 ||
        body.requestId !== requestId ||
        body.scope !== "bootstrap-only" ||
        body.fullSaas !== false ||
        body.capabilities.filter((entry) => entry.state === "unavailable").length !== 8
      )
        throw new Error(`Invalid bootstrap readiness or request scope: ${JSON.stringify(body)}`);
    }),
  );
  const denied = await worker.fetch("http://example.com/webhooks/polar", {
    method: "POST",
    headers: { "polar-signature": "private-worker-binding" },
    body: "private-worker-binding",
  });
  const failure = await denied.text();
  if (
    denied.status !== 501 ||
    !failure.includes("CROCO_SAAS_PROFILE_CAPABILITY_UNAVAILABLE") ||
    failure.includes("private-worker-binding")
  )
    throw new Error(`Unsafe unsupported webhook result: ${failure}`);
} finally {
  await worker.stop();
}
const invalid = await unstable_dev(entry, {
  ...options,
  vars: { ...options.vars, SAAS_PROVIDER_PROFILE: "private-invalid-profile" },
});
try {
  const response = await invalid.fetch("http://example.com/ops/health");
  const body = await response.text();
  if (
    response.status !== 500 ||
    !body.includes("CROCO_SAAS_PROFILE_BOOTSTRAP_FAILED") ||
    body.includes("private-invalid-profile")
  )
    throw new Error(`Unsafe bootstrap failure: ${body}`);
} finally {
  await invalid.stop();
}

let resolveExport;
const exported = new Promise((resolve) => {
  resolveExport = resolve;
});
const collector = createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    resolveExport({
      path: request.url,
      method: request.method,
      contentType: request.headers["content-type"],
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    response.setHeader("content-type", "application/json");
    response.end("{}");
  } catch {
    response.writeHead(400).end();
  }
});
await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
let configured;
let timeout;
try {
  const { port } = collector.address();
  configured = await unstable_dev(entry, {
    ...options,
    vars: {
      ...options.vars,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      CROCO_WORKER_OTLP_AUTHORIZATION: "Bearer private-test-collector",
    },
  });
  const response = await configured.fetch("http://example.com/ops/health?credential=private-query");
  const body = await response.json();
  if (
    response.status !== 200 ||
    body.fullSaas !== false ||
    body.capabilities.find(({ capability }) => capability === "telemetry")?.state !==
      "configured-production-plugin"
  ) {
    throw new Error("Invalid Worker telemetry readiness");
  }
  const delivery = await Promise.race([
    exported,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error("Worker span did not reach the OTLP receiver")),
        5000,
      );
    }),
  ]);
  const spans = JSON.parse(delivery.body).resourceSpans.flatMap(({ scopeSpans }) =>
    scopeSpans.flatMap(({ spans }) => spans),
  );
  if (
    delivery.path !== "/v1/traces" ||
    delivery.method !== "POST" ||
    delivery.contentType !== "application/json" ||
    delivery.authorization !== "Bearer private-test-collector" ||
    delivery.body.includes("private-") ||
    !spans.some(
      ({ name, attributes }) =>
        name === "worker.fetch" &&
        attributes.some(
          ({ key, value }) => key === "http.response.status_code" && Number(value.intValue) === 200,
        ),
    )
  ) {
    throw new Error("Invalid Worker OTLP trace");
  }
} finally {
  clearTimeout(timeout);
  await configured?.stop();
  collector.closeAllConnections();
  await new Promise((resolve) => collector.close(resolve));
}
