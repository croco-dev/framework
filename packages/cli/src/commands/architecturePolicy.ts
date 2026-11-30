import { readFileSync } from "node:fs";
import { isAbsolute, resolve, win32 } from "node:path";
import { parseArgs } from "node:util";
import { defineCommand } from "citty";
import {
  checkArchitecturePolicy,
  formatArchitecturePolicyDiagnostic,
  parseArchitecturePolicyManifest,
} from "@croco/architecture-policy";
import { GLOBAL_OPTIONS } from "./options.js";
import { getCrocoCommandRuntime } from "../libs/cliRuntime.js";
import type { ArchitecturePolicyReport } from "@croco/architecture-policy";

export type ArchitecturePolicyCheckIo = {
  readonly stdout: (message: string) => void;
  readonly stderr: (message: string) => void;
  readonly readFile: (path: string) => string;
  readonly cwd: string;
};

type ArchitecturePolicyCheckOptions = {
  readonly manifest: string;
  readonly root: string | null;
  readonly cwd?: string;
  readonly json: boolean;
};

type ArchitecturePolicyCheckParseResult =
  | { readonly kind: "help" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "run"; readonly options: ArchitecturePolicyCheckOptions };

const ARCHITECTURE_POLICY_CHECK_OPTIONS = {
  cwd: GLOBAL_OPTIONS.cwd,
  manifest: { type: "string", description: "Architecture policy manifest" },
  root: { type: "string", description: "Repository or generated app root" },
  json: { type: "boolean", description: "Print a stable JSON report" },
} as const;

function createDefaultIo(): ArchitecturePolicyCheckIo {
  const runtime = getCrocoCommandRuntime();
  return {
    stdout: runtime.stdout,
    stderr: runtime.stderr,
    readFile: (path) => readFileSync(path, "utf-8"),
    cwd: runtime.cwd,
  };
}

export const architecturePolicyCheck = defineCommand({
  meta: {
    name: "check",
    description: "Validate static architecture policy manifests",
  },
  args: ARCHITECTURE_POLICY_CHECK_OPTIONS,
  async run({ rawArgs }) {
    getCrocoCommandRuntime().setExitCode(await runArchitecturePolicyCheck(rawArgs));
  },
});

export const architecturePolicy = defineCommand({
  meta: {
    name: "architecture-policy",
    description: "Validate static architecture policy manifests",
  },
  subCommands: {
    check: architecturePolicyCheck,
  },
});

export async function runArchitecturePolicyCheck(
  args: readonly string[],
  options: {
    readonly io?: Partial<ArchitecturePolicyCheckIo>;
  } = {},
): Promise<number> {
  const parsed = parseArchitecturePolicyCheckArgs(args);
  const io = { ...createDefaultIo(), ...options.io };

  if (parsed.kind === "help") {
    printArchitecturePolicyCheckHelp(io);
    return 0;
  }

  if (parsed.kind === "invalid") {
    io.stderr(parsed.message);
    printArchitecturePolicyCheckHelp(io);
    return 1;
  }

  try {
    const cwd = resolvePath(parsed.options.cwd ?? ".", io.cwd);
    const manifestPath = resolvePath(parsed.options.manifest, cwd);
    const rootDir = resolvePath(parsed.options.root ?? ".", cwd);
    const manifest = parseArchitecturePolicyManifest(io.readFile(manifestPath));
    const report = checkArchitecturePolicy({ rootDir, manifest });

    if (parsed.options.json) {
      printJsonReport(io, report);
    } else if (report.diagnostics.length > 0) {
      for (const diagnostic of report.diagnostics) {
        io.stdout(formatArchitecturePolicyDiagnostic(diagnostic));
        if (diagnostic.recovery) {
          io.stdout(`  action: ${diagnostic.recovery}`);
        }
        io.stdout(`  evidence: ${diagnostic.excerpt}`);
      }
      io.stdout(`Architecture policy check failed with ${report.diagnostics.length} error(s).`);
    } else {
      io.stdout(
        `Architecture policy check passed for ${report.importCount} import(s) across ${report.packageCount} package(s).`,
      );
    }

    return report.status === "pass" ? 0 : 1;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export function parseArchitecturePolicyCheckArgs(
  args: readonly string[],
): ArchitecturePolicyCheckParseResult {
  if (args.includes("--help") || args.includes("-h")) {
    return { kind: "help" };
  }

  try {
    const { values, positionals, tokens } = parseArgs({
      args: [...args],
      options: ARCHITECTURE_POLICY_CHECK_OPTIONS,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
    for (const token of tokens) {
      if (token.kind === "option" && token.value === "") {
        return { kind: "invalid", message: `Option ${token.rawName} requires a nonempty value.` };
      }
    }

    const manifest = values.manifest ?? positionals[0];
    if (!manifest) {
      return {
        kind: "invalid",
        message: "Missing architecture policy manifest. Pass --manifest <path>.",
      };
    }
    const extra = positionals[values.manifest === undefined ? 1 : 0];
    if (extra !== undefined) {
      return { kind: "invalid", message: `Unexpected positional argument '${extra}'.` };
    }
    return {
      kind: "run",
      options: {
        manifest,
        root: values.root ?? null,
        json: values.json ?? false,
        ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
      },
    };
  } catch (error) {
    return { kind: "invalid", message: error instanceof Error ? error.message : String(error) };
  }
}

function printArchitecturePolicyCheckHelp(io: ArchitecturePolicyCheckIo): void {
  io.stdout(`Usage: croco architecture-policy check --manifest <croco.arch.json> [--root <dir>] [--cwd <dir>] [--json]
       croco architecture-policy check <croco.arch.json> [--root <dir>] [--cwd <dir>] [--json]

Options:
  --manifest <path> Architecture policy manifest
  --root <dir>      Repository or generated app root. Defaults to the current directory.
  --cwd <dir>       Resolve the manifest and root from this working directory.
  --json            Print a stable JSON report
  --help, -h        Show this help message`);
}

function printJsonReport(io: ArchitecturePolicyCheckIo, report: ArchitecturePolicyReport): void {
  io.stdout(`${JSON.stringify(report, null, 2)}\n`);
}

function resolvePath(path: string, cwd: string): string {
  return isAbsolute(path) || win32.isAbsolute(path) ? path : resolve(cwd, path);
}
