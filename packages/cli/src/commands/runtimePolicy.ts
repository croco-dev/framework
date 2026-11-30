import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineCommand } from "citty";
import {
  checkPolicyTableRuntimeCapabilities,
  defineRuntimePolicyPreset,
  formatPolicyCapabilityDiagnostic,
  isKnownRuntimePlatform,
  RUNTIME_CAPABILITY_NAMES,
  type PolicySource,
  type PolicyTable,
  type RuntimeCapabilityName,
  type RuntimeCapabilityOverridesFor,
  type RuntimePlatform,
  type RuntimePolicyPresetConfig,
} from "@croco/framework-context";
import { CliError } from "../libs/CliError.js";
import { getCrocoCommandRuntime } from "../libs/cliRuntime.js";

export type RuntimePolicyCheckIo = {
  readonly stdout: (message: string) => void;
  readonly stderr: (message: string) => void;
  readonly readFile: (path: string) => string;
  readonly cwd: string;
};

type RuntimePolicyCheckOptions = {
  readonly manifest: string;
  readonly target: RuntimePlatform | null;
  readonly json: boolean;
};

type RuntimePolicyCheckParseResult =
  | { readonly kind: "help" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "run"; readonly options: RuntimePolicyCheckOptions };

type RuntimePolicyCheckManifest = {
  readonly version?: string;
  readonly target?: RuntimePlatform;
  readonly runtime?: {
    readonly platform?: RuntimePlatform;
    readonly capabilities?: Partial<Record<RuntimeCapabilityName, boolean>>;
    readonly source?: PolicySource;
  };
  readonly table?: PolicyTable;
  readonly plans?: PolicyTable["plans"];
};

const RUNTIME_POLICY_CHECK_OPTIONS = {
  manifest: {
    type: "string",
    description: "Runtime policy manifest containing a compiled PolicyTable",
  },
  target: {
    type: "string",
    description: "Target runtime platform: node, lambda, or cloudflare-workers",
  },
  json: { type: "boolean", description: "Print a stable JSON report" },
} as const;

function createDefaultIo(): RuntimePolicyCheckIo {
  const runtime = getCrocoCommandRuntime();
  return {
    stdout: runtime.stdout,
    stderr: runtime.stderr,
    readFile: (path) => readFileSync(path, "utf-8"),
    cwd: runtime.cwd,
  };
}

export const runtimePolicyCheck = defineCommand({
  meta: {
    name: "check",
    description: "Validate RuntimePolicy requirements against a target runtime",
  },
  args: RUNTIME_POLICY_CHECK_OPTIONS,
  async run({ rawArgs }) {
    getCrocoCommandRuntime().setExitCode(await runRuntimePolicyCheck(rawArgs));
  },
});

export const runtimePolicy = defineCommand({
  meta: {
    name: "runtime-policy",
    description: "Validate runtime policy capability manifests",
  },
  subCommands: {
    check: runtimePolicyCheck,
  },
});

export async function runRuntimePolicyCheck(
  args: readonly string[],
  options: {
    readonly io?: Partial<RuntimePolicyCheckIo>;
  } = {},
): Promise<number> {
  const parsed = parseRuntimePolicyCheckArgs(args);
  const io = { ...createDefaultIo(), ...options.io };

  if (parsed.kind === "help") {
    printRuntimePolicyCheckHelp(io);
    return 0;
  }

  if (parsed.kind === "invalid") {
    io.stderr(parsed.message);
    printRuntimePolicyCheckHelp(io);
    return 1;
  }

  try {
    const manifestPath = resolvePath(parsed.options.manifest, io.cwd);
    const manifest = parseManifest(io.readFile(manifestPath), manifestPath);
    const table = getManifestPolicyTable(manifest);
    const target = parsed.options.target ?? manifest.runtime?.platform ?? manifest.target;

    if (!target) {
      io.stderr("Missing target runtime. Pass --target <platform> or set runtime.platform.");
      return 1;
    }

    if (!isKnownRuntimePlatform(target)) {
      io.stderr(`Unsupported target runtime '${target}'.`);
      return 1;
    }

    const preset = defineRuntimePolicyPreset({
      platform: target,
      capabilities: manifest.runtime?.capabilities as RuntimeCapabilityOverridesFor<typeof target>,
      source: manifest.runtime?.source,
    } as RuntimePolicyPresetConfig<typeof target>);
    const diagnostics = checkPolicyTableRuntimeCapabilities(table, preset);

    if (parsed.options.json) {
      io.stdout(
        `${JSON.stringify(
          {
            status: diagnostics.length > 0 ? "fail" : "pass",
            target,
            planCount: table.plans.length,
            diagnostics,
          },
          null,
          2,
        )}\n`,
      );
    } else if (diagnostics.length > 0) {
      for (const diagnostic of diagnostics) {
        io.stdout(formatPolicyCapabilityDiagnostic(diagnostic));
      }
      io.stdout(`Runtime policy check failed with ${diagnostics.length} error(s).`);
    } else {
      io.stdout(
        `Runtime policy check passed for ${table.plans.length} plan(s) against target '${target}'.`,
      );
    }

    return diagnostics.length > 0 ? 1 : 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export function parseRuntimePolicyCheckArgs(
  args: readonly string[],
): RuntimePolicyCheckParseResult {
  if (args.includes("--help") || args.includes("-h")) {
    return { kind: "help" };
  }

  let namedManifest: string | undefined;
  let positionalManifest: string | undefined;
  let target: RuntimePlatform | null = null;
  let json = false;
  let optionsEnded = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) continue;

    if (optionsEnded || !argument.startsWith("-")) {
      if (positionalManifest !== undefined) {
        return { kind: "invalid", message: `Unexpected positional argument '${argument}'.` };
      }
      positionalManifest = argument;
      continue;
    }

    if (argument === "--") {
      optionsEnded = true;
      continue;
    }

    if (argument === "--json") {
      json = true;
      continue;
    }

    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex === -1 ? argument : argument.slice(0, equalsIndex);

    if (flag !== "--manifest" && flag !== "--target") {
      return { kind: "invalid", message: `Unsupported option '${argument}'.` };
    }

    const value = equalsIndex === -1 ? args[index + 1] : argument.slice(equalsIndex + 1);
    if (!value || (equalsIndex === -1 && value.startsWith("--"))) {
      return { kind: "invalid", message: `Option ${flag} requires a value.` };
    }

    if ((flag === "--manifest" ? namedManifest : target) != null) {
      return { kind: "invalid", message: `Option ${flag} may only be supplied once.` };
    }

    if (flag === "--manifest") {
      namedManifest = value;
    } else {
      if (!isKnownRuntimePlatform(value)) {
        return { kind: "invalid", message: `Unsupported target runtime '${value}'.` };
      }
      target = value;
    }
    if (equalsIndex === -1) index += 1;
  }

  if (namedManifest !== undefined && positionalManifest !== undefined) {
    return { kind: "invalid", message: `Unexpected positional argument '${positionalManifest}'.` };
  }

  const manifest = namedManifest ?? positionalManifest;

  if (!manifest) {
    return {
      kind: "invalid",
      message: "Missing runtime policy manifest. Pass --manifest <path>.",
    };
  }

  return {
    kind: "run",
    options: {
      manifest,
      target,
      json,
    },
  };
}

function printRuntimePolicyCheckHelp(io: RuntimePolicyCheckIo): void {
  io.stdout(`Usage: croco runtime-policy check --manifest <policy-table.json> [--target <platform>] [--json]
       croco runtime-policy check <policy-table.json> [--target <platform>] [--json]

Options:
  --manifest <path>   ${RUNTIME_POLICY_CHECK_OPTIONS.manifest.description}
  --target <platform> ${RUNTIME_POLICY_CHECK_OPTIONS.target.description}
  --json              ${RUNTIME_POLICY_CHECK_OPTIONS.json.description}
  --help, -h          Show this help message`);
}

function parseManifest(content: string, manifestPath: string): RuntimePolicyCheckManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(
      "CROCO_CLI_JSON_READ_FAILED",
      `Unable to read JSON '${manifestPath}': ${message}`,
    );
  }

  if (!isRecord(parsed)) {
    throw new CliError(
      "CROCO_CLI_MANIFEST_INVALID",
      `Runtime policy manifest at ${manifestPath} must be a JSON object.`,
    );
  }

  return {
    version: readOptionalString(parsed.version),
    target: readOptionalString(parsed.target),
    runtime: readRuntimeConfig(parsed.runtime),
    table: readPolicyTable(parsed.table),
    plans: readPolicyPlans(parsed.plans),
  };
}

function getManifestPolicyTable(manifest: RuntimePolicyCheckManifest): PolicyTable {
  if (manifest.table) {
    return manifest.table;
  }

  if (manifest.plans) {
    return { plans: manifest.plans };
  }

  throw new CliError(
    "CROCO_CLI_MANIFEST_INVALID",
    "Runtime policy manifest must contain table.plans or plans.",
  );
}

function readRuntimeConfig(value: unknown): RuntimePolicyCheckManifest["runtime"] {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    platform: readOptionalString(value.platform),
    capabilities: readCapabilities(value.capabilities),
    source: readPolicySource(value.source),
  };
}

function readPolicyTable(value: unknown): PolicyTable | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const plans = readPolicyPlans(value.plans);
  return plans ? { plans } : undefined;
}

function readPolicyPlans(value: unknown): PolicyTable["plans"] | undefined {
  return Array.isArray(value) ? (value as PolicyTable["plans"]) : undefined;
}

function readCapabilities(
  value: unknown,
): Partial<Record<RuntimeCapabilityName, boolean>> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const capabilities: Partial<Record<RuntimeCapabilityName, boolean>> = {};

  for (const capability of RUNTIME_CAPABILITY_NAMES) {
    const capabilityValue = value[capability];

    if (typeof capabilityValue === "boolean") {
      capabilities[capability] = capabilityValue;
    }
  }

  return capabilities;
}

function readPolicySource(value: unknown): PolicySource | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    packageName: readOptionalString(value.packageName),
    file: readOptionalString(value.file),
    symbol: readOptionalString(value.symbol),
    decorator: readOptionalString(value.decorator),
  };
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function resolvePath(path: string, cwd: string): string {
  return resolve(cwd, path);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
