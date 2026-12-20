import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseAllDocuments } from "yaml";

const RESOURCES = "kubernetes/resources.yaml";

function docker(args: readonly string[], timeout: number, input?: Buffer): string {
  const result = spawnSync("docker", args, {
    timeout,
    killSignal: "SIGKILL",
    encoding: "utf8",
    input,
    stdio: [input ? "pipe" : "ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Docker ${args[0]} failed with ${result.signal ?? result.status}: ${result.stdout}`,
    );
  }
  return result.stdout.trim();
}

function checkSchema(): void {
  const manifest = readFileSync(RESOURCES);
  const resources = parseAllDocuments(manifest.toString()).map((document) => document.toJS());
  const deployment = resources.find(({ kind }) => kind === "Deployment");
  const service = resources.find(({ kind }) => kind === "Service");
  const selectors = Object.entries(service?.spec?.selector ?? {});
  const labels = deployment?.spec?.template?.metadata?.labels;
  assert.ok(
    selectors.length > 0 && selectors.every(([key, value]) => labels?.[key] === value),
    "Kubernetes Service selector must match the Deployment pod template labels",
  );
  const output = docker(
    [
      "run",
      "--rm",
      "-i",
      "ghcr.io/yannh/kubeconform:v0.7.0@sha256:85dbef6b4b312b99133decc9c6fc9495e9fc5f92293d4ff3b7e1b30f5611823c",
      "-strict",
      "-verbose",
      "-summary",
      "-output",
      "json",
      "-kubernetes-version",
      "1.34.0",
    ],
    90_000,
    manifest,
  );
  const result = JSON.parse(output);
  assert.equal(result.summary.skipped, 0);
  assert.deepEqual(result.resources.map(({ kind }: { kind: string }) => kind).sort(), [
    "ConfigMap",
    "Deployment",
    "Service",
  ]);
  console.log(output);
}

async function waitForReadiness(url: string, status: number): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (response?.status === status) {
      await response.body?.cancel();
      return;
    }
    await response?.body?.cancel();
    await delay(100);
  }
  throw new Error(`Generated container readiness did not reach ${status}`);
}

async function checkContainer(): Promise<void> {
  const resources = parseAllDocuments(readFileSync(RESOURCES, "utf8")).map((document) =>
    document.toJS(),
  );
  const deployment = resources.find(({ kind }) => kind === "Deployment");
  const pod = deployment.spec.template.spec;
  const [api] = pod.containers;
  const [port] = api.ports;
  const config = resources.find(
    ({ kind, metadata }) =>
      kind === "ConfigMap" && metadata.name === api.envFrom[0]?.configMapRef?.name,
  );
  const service = resources.find(({ kind }) => kind === "Service");
  assert.equal(service.spec.ports[0].targetPort, port.name);
  assert.equal(Number(config.data.PORT), port.containerPort);
  for (const probe of [api.startupProbe, api.readinessProbe, api.livenessProbe]) {
    assert.equal(probe.httpGet.port, port.name);
  }
  const tag = `croco-generated-kubernetes-smoke:${randomUUID()}`;
  console.log(
    `Generated Docker fixture image: ${tag}; context: ${docker(["context", "show"], 5_000)}`,
  );
  let container: string | undefined;
  let imageBuilt = false;
  try {
    docker(["build", "--tag", tag, "--file", "apps/api-server/Dockerfile", "."], 330_000);
    imageBuilt = true;
    container = docker(
      [
        "create",
        "--publish",
        `127.0.0.1::${port.containerPort}`,
        "--user",
        `${pod.securityContext.runAsUser}:${pod.securityContext.runAsGroup}`,
        "--read-only",
        "--tmpfs",
        "/tmp",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        ...Object.entries(config.data).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
        tag,
      ],
      10_000,
    );
    console.log(`Generated Docker fixture container: ${container}`);
    docker(["start", container], 10_000);
    const address = docker(["port", container, `${port.containerPort}/tcp`], 5_000);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const base = `http://${address}`;
    const ready = `${base}${api.readinessProbe.httpGet.path}`;
    await waitForReadiness(ready, 200);
    const live = await fetch(`${base}${api.livenessProbe.httpGet.path}`, {
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(live.status, 200);
    await live.body?.cancel();
    const list = await fetch(`${base}/users`, { signal: AbortSignal.timeout(2000) });
    assert.equal(list.status, 200);
    assert.ok((await list.json()).some(({ id }: { id: string }) => id === "user-1"));
    const problem = await fetch(`${base}/users/not-present`, { signal: AbortSignal.timeout(2000) });
    assert.equal(problem.status, 404);
    assert.equal((await problem.json()).code, "starter/user-not-found");
    docker(["kill", "--signal=TERM", container], 5_000);
    await waitForReadiness(ready, 503);
    assert.equal(docker(["wait", container], 25_000), "0");
    console.log(
      `Generated Docker Node Host served HTTP/Problem and drained on SIGTERM (${docker(["image", "inspect", "--format={{.Id}}", tag], 5_000)}). Live cluster: not-run.`,
    );
  } finally {
    try {
      if (container) {
        try {
          console.log(docker(["logs", container], 5_000));
        } finally {
          docker(["container", "rm", "--force", container], 10_000);
        }
      }
    } finally {
      if (imageBuilt) docker(["image", "rm", tag], 10_000);
    }
  }
}

switch (process.argv[2]) {
  case "schema":
    checkSchema();
    break;
  case "container":
    await checkContainer();
    break;
  default:
    throw new Error("Expected the generated Kubernetes schema or container fixture");
}
