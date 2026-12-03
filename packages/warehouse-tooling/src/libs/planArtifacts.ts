import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseDescriptor } from "@croco/warehouse-core";
import { hash, hashText } from "./artifactHash";
import { DataConfigProblem } from "./DataConfigProblem";
import type { FactDescriptor } from "@croco/warehouse-core";
import type { DataManifest } from "./types";

export type ReviewedDataArtifacts = {
  readonly manifest: DataManifest;
  readonly descriptors: ReadonlyMap<string, FactDescriptor>;
};

const DIGEST = /^[a-f0-9]{64}$/;
const LOGICAL_ID = /^[A-Za-z][A-Za-z0-9_.-]*$/;
function relativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !Array.from(value).some(
      (character) => character < " " || ["\u007f", "\\", ":"].includes(character),
    ) &&
    value.split("/").every((segment) => segment && segment !== "." && segment !== "..")
  );
}

export function requirePlanInput(condition: unknown, reason: string): asserts condition {
  if (!condition)
    throw new DataConfigProblem(reason, `Data planning input failed validation (${reason}).`);
}

export async function readPlanArtifact(root: string, file: string): Promise<string> {
  requirePlanInput(relativePath(file), "invalid-artifact-path");
  try {
    let path = await realpath(root);
    const parts = file.split("/");
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      requirePlanInput((await lstat(path)).isDirectory(), "invalid-artifact-path");
    }
    path = join(path, parts[parts.length - 1]);
    const expected = await lstat(path);
    requirePlanInput(expected.isFile(), "invalid-artifact-path");
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const actual = await handle.stat();
      requirePlanInput(
        actual.isFile() &&
          actual.dev === expected.dev &&
          actual.ino === expected.ino &&
          (await realpath(path)) === path,
        "invalid-artifact-path",
      );
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await handle.readFile(),
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof DataConfigProblem) throw error;
    throw new DataConfigProblem("artifact-unavailable", "A reviewed artifact could not be read.");
  }
}

export function parsePlanJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DataConfigProblem("invalid-artifact-json", "A reviewed artifact is not valid JSON.");
  }
}

export function readReviewedDataArtifacts(directory: string): Promise<ReviewedDataArtifacts> {
  return readDataArtifacts((file) => readPlanArtifact(directory, file));
}

export function readWorkspaceDataArtifacts(
  workspace: string,
  directory: string,
  approvedManifest: string,
): Promise<ReviewedDataArtifacts> {
  requirePlanInput(relativePath(directory), "invalid-artifact-path");
  return readDataArtifacts(
    (file) => readPlanArtifact(workspace, `${directory}/${file}`),
    approvedManifest,
  );
}

async function readDataArtifacts(
  read: (file: string) => Promise<string>,
  approvedManifest?: string,
): Promise<ReviewedDataArtifacts> {
  const manifest = parsePlanJson(await read("manifest.json")) as DataManifest;
  requirePlanInput(
    manifest?.formatVersion === 1 &&
      manifest.compilerVersion === "1" &&
      manifest.providerVersion === "postgres-facts-v1" &&
      Array.isArray(manifest.nodes) &&
      Array.isArray(manifest.connections) &&
      manifest.artifacts &&
      typeof manifest.artifacts === "object" &&
      !Array.isArray(manifest.artifacts),
    "invalid-data-manifest",
  );
  requirePlanInput(
    approvedManifest === undefined || hash(manifest) === approvedManifest,
    "execution-manifest-mismatch",
  );
  const verified = new Map<string, string>();
  for (const [file, digest] of Object.entries(manifest.artifacts)) {
    requirePlanInput(typeof digest === "string" && DIGEST.test(digest), "invalid-artifact-digest");
    requirePlanInput(relativePath(file), "invalid-artifact-path");
    const contents = await read(file);
    requirePlanInput(hashText(contents) === digest, "artifact-hash-mismatch");
    if (file.startsWith("descriptors/")) verified.set(file, contents);
  }

  const descriptors = new Map<string, FactDescriptor>();
  const ids = new Set<string>();
  const connections = new Set<string>();
  for (const connection of manifest.connections) {
    requirePlanInput(
      connection &&
        LOGICAL_ID.test(connection.id) &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(connection.env) &&
        !connections.has(connection.id),
      "invalid-plan-connection",
    );
    connections.add(connection.id);
  }
  for (const node of manifest.nodes) {
    requirePlanInput(
      node &&
        ["source", "model", "pipeline", "metadata"].includes(node.kind) &&
        typeof node.id === "string" &&
        node.id.startsWith(`${node.kind}:`) &&
        LOGICAL_ID.test(node.id.slice(node.kind.length + 1)) &&
        !ids.has(node.id) &&
        Number.isSafeInteger(node.version) &&
        node.version > 0 &&
        DIGEST.test(node.semanticHash) &&
        DIGEST.test(node.physicalHash) &&
        DIGEST.test(node.documentationHash) &&
        node.definition &&
        typeof node.definition === "object" &&
        Array.isArray(node.dependencies) &&
        node.location &&
        relativePath(node.location.file) &&
        Number.isSafeInteger(node.location.line) &&
        node.location.line > 0 &&
        Number.isSafeInteger(node.location.column) &&
        node.location.column > 0,
      "invalid-plan-node",
    );
    ids.add(node.id);
    if (node.kind === "model") {
      const name = node.id.slice("model:".length);
      const contents = verified.get(`descriptors/${name}.json`);
      requirePlanInput(contents !== undefined, "missing-plan-descriptor");
      const descriptor = await parseDescriptor(contents);
      requirePlanInput(
        descriptor.name === name &&
          descriptor.version === node.version &&
          descriptor.semanticHash === node.semanticHash,
        "invalid-plan-descriptor",
      );
      descriptors.set(node.id, descriptor);
    }
  }
  requirePlanInput(
    manifest.nodes.every((node) =>
      node.dependencies.every((id: unknown) => typeof id === "string" && ids.has(id)),
    ),
    "invalid-plan-dependencies",
  );
  return { manifest, descriptors };
}
