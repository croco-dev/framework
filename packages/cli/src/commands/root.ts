import { defineCommand, renderUsage, runCommand } from "citty";
import type { ArgsDef, CommandContext, CommandDef, Resolvable, SubCommandsDef } from "citty";
import {
  createCrocoCommandRuntime,
  isCrocoCommandExit,
  runWithCrocoCommandRuntime,
} from "../libs/cliRuntime.js";
import type { CrocoCommandDependencies, CrocoCommandRuntime } from "../libs/cliRuntime.js";
import { getDelegatedCommandRuntimeOptions } from "../libs/delegatedCommand.js";
import { parseContractCommandArgs } from "./contractCommandArgs.js";
import { desktopRemoved, runDesktopRemoved } from "./desktopRemoved.js";
import { doctor } from "./doctor.js";
import {
  createMigrateCommand,
  isMigrateCommand,
  migrateArgumentsAreValid,
  migrateOptionConsumesNextArgument,
} from "./migrate.js";
import {
  CONTRACTS_DIFF_OPTIONS,
  DI_CHECK_FILE_OPTIONS,
  GLOBAL_OPTIONS,
  isDiCheckOptionValue,
} from "./options.js";

type LoadedCommand = Awaited<Extract<SubCommandsDef[string], Promise<unknown>>>;
type CommandLoader = () => Promise<LoadedCommand>;

export type CrocoRunResult = {
  readonly exitCode: number;
};

export function createCrocoCommand(
  dependencies: CrocoCommandDependencies = {},
): CommandDef<typeof GLOBAL_OPTIONS> {
  return createBoundCrocoCommand(createCrocoCommandRuntime(dependencies));
}

export async function runCroco(
  argv: readonly string[],
  dependencies: CrocoCommandDependencies = {},
): Promise<CrocoRunResult> {
  const runtime = createCrocoCommandRuntime(dependencies);
  const command = createBoundCrocoCommand(runtime);
  const rootCommandIndex = findRootCommandIndex(argv);
  if (rootCommandIndex !== undefined && argv[rootCommandIndex] === "desktop") {
    return runDesktopRemoved(runtime);
  }
  const migrateArgs = normalizeMigrateRootArgs(argv);
  const diffArgs = normalizeContractsDiffRootArgs(migrateArgs);
  const rawArgs = diffArgs?.args ?? migrateArgs;
  const invalidPrefix = diffArgs?.invalidPrefix ?? false;

  try {
    const diIndex = findDiCheckCommandIndex(argv, "di", 0);
    if (diIndex !== undefined) {
      const checkIndex = findDiCheckCommandIndex(argv, "check", diIndex + 1);
      if (checkIndex !== undefined) {
        const { runDiCheckAtRoot } = await import("./diCheck.js");
        const prefixArgs = [argv.slice(0, diIndex), argv.slice(diIndex + 1, checkIndex)];
        const result = runWithCrocoCommandRuntime(runtime, () =>
          runDiCheckAtRoot(argv.slice(checkIndex + 1), prefixArgs),
        );
        return toRunResult(result);
      }
    }

    const projectIndex = argv.findIndex((arg) => !arg.startsWith("-"));
    if (argv[projectIndex] === "project") {
      const mapIndex = argv.findIndex((arg, index) => index > projectIndex && !arg.startsWith("-"));
      if (argv[mapIndex] === "map") {
        const prefix = [...argv.slice(0, projectIndex), ...argv.slice(projectIndex + 1, mapIndex)];
        if (!prefix.every((arg) => arg === "--help" || arg === "-h")) {
          throw createCliError(
            "Pass all arguments after 'project map'.",
            "E_PROJECT_MAP_ARGUMENTS",
          );
        }
        const { runProjectMap } = await import("./projectMap.js");
        const mapArgs = [...prefix, ...argv.slice(mapIndex + 1)];
        const result = await runWithCrocoCommandRuntime(runtime, () => runProjectMap(mapArgs));
        return toRunResult(result);
      }
    }

    if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
      await validateGeneratorOptions(rawArgs.filter((arg) => arg !== "--help" && arg !== "-h"));
      const helpCommandIndex = findRootCommandIndex(rawArgs);
      const helpArgs = helpCommandIndex === undefined ? [] : rawArgs.slice(helpCommandIndex);
      runtime.stdout(`${await renderHelpUsage(command, helpArgs)}\n`);
      return toRunResult(runtime.getExitCode());
    }

    if (invalidPrefix) {
      throw createInvalidContractsDiffPrefixError();
    }

    if (rawArgs.length === 1 && rawArgs[0] === "--version") {
      const meta = await resolveValue(command.meta);
      if (!meta?.version) {
        throw createCliError("No version specified", "E_NO_VERSION");
      }
      runtime.stdout(meta.version);
      return toRunResult(runtime.getExitCode());
    }

    await runCommand(command, { rawArgs });
    return toRunResult(runtime.getExitCode());
  } catch (error) {
    if (isCrocoCommandExit(error)) {
      return toRunResult(error.exitCode);
    }

    if (isCliError(error)) {
      runtime.stdout(`${await renderHelpUsage(command, rawArgs)}\n`);
      runtime.stderr(error.message);
    } else {
      runtime.stderr(error instanceof Error ? (error.stack ?? error.message) : String(error));
    }

    return toRunResult(1);
  }
}

function createBoundCrocoCommand(runtime: CrocoCommandRuntime): CommandDef<typeof GLOBAL_OPTIONS> {
  const migrateCommand = createMigrateCommand({
    runOptions: getDelegatedCommandRuntimeOptions(runtime),
    onResult(result) {
      if (result.status === "failed" && result.message !== undefined) {
        runtime.stderr(result.message);
      }
      runtime.setExitCode(result.exitCode);
    },
  });
  const command = defineCommand({
    meta: {
      name: "croco",
      description: "Croco framework CLI",
    },
    args: {
      ...GLOBAL_OPTIONS,
    },
    async setup({ rawArgs }) {
      await validateGeneratorOptions(rawArgs);
      // Match Citty's dispatch before it discards arguments preceding the command names.
      const dispatchIndex = rawArgs.findIndex((arg) => !arg.startsWith("-"));
      const dispatchName = rawArgs[dispatchIndex];
      if (dispatchName === "contracts" || dispatchName === "test") {
        const childIndex = rawArgs.findIndex(
          (arg, index) => index > dispatchIndex && !arg.startsWith("-"),
        );
        const childName = rawArgs[childIndex];
        if (
          childIndex > 1 &&
          dispatchName === "contracts" &&
          childName === "diff" &&
          (normalizeContractsDiffPrefix(rawArgs.slice(0, dispatchIndex)) === null ||
            normalizeContractsDiffPrefix(rawArgs.slice(dispatchIndex + 1, childIndex)) === null)
        ) {
          throw createInvalidContractsDiffPrefixError();
        }
        if (
          childIndex > 1 &&
          ((dispatchName === "contracts" && childName === "check") ||
            (dispatchName === "test" && childName === "plan"))
        ) {
          throw createCliError(
            `Pass all arguments after '${dispatchName} ${childName}'.`,
            dispatchName === "contracts" ? "E_CONTRACTS_CHECK_ARGUMENTS" : "E_TEST_PLAN_ARGUMENTS",
          );
        }
      }

      const commandIndex = findRootCommandIndex(rawArgs);
      if (
        commandIndex !== undefined &&
        (rawArgs[commandIndex] === "pipeline" || rawArgs[commandIndex] === "data") &&
        commandIndex > 0
      ) {
        throw createCliError(
          `${rawArgs[commandIndex] === "data" ? "Data" : "Pipeline"} options must follow the ${rawArgs[commandIndex]} subcommand`,
          "E_PIPELINE_ARGUMENTS",
        );
      }
    },
    subCommands: {
      seo: lazyCommand(
        "seo",
        "Inspect registered public pages",
        async () => (await import("./seo.js")).seo as LoadedCommand,
      ),
      make: lazyCommand("make", "Generate application source files", GENERATORS.make),
      create: lazyCommand("create", "Create Croco project files", GENERATORS.create),
      generate: lazyCommand("generate", "Generate bundled Croco scaffolds", GENERATORS.generate),
      codegen: lazyCommand(
        "codegen",
        "Generate Croco clients and specs",
        async () => (await import("./codegen.js")).codegen as LoadedCommand,
      ),
      contracts: lazyCommand(
        "contracts",
        "Validate Croco contract graph artifacts",
        async () => (await import("./contracts.js")).contracts as LoadedCommand,
      ),
      data: lazyCommand(
        "data",
        "Validate and generate offline data artifacts",
        async () => (await import("./data.js")).data as LoadedCommand,
      ),
      desktop: desktopRemoved,
      "architecture-policy": lazyCommand(
        "architecture-policy",
        "Validate Croco static architecture policy manifests",
        async () => (await import("./architecturePolicy.js")).architecturePolicy as LoadedCommand,
      ),
      di: lazyCommand(
        "di",
        "Validate Croco DI graph artifacts",
        async () => (await import("./di.js")).di as LoadedCommand,
      ),
      "runtime-policy": lazyCommand(
        "runtime-policy",
        "Validate Croco runtime policy capability manifests",
        async () => (await import("./runtimePolicy.js")).runtimePolicy as LoadedCommand,
      ),
      doctor,
      migrate: migrateCommand,
      ops: lazyCommand(
        "ops",
        "Inspect Croco operational endpoints",
        async () => (await import("./ops.js")).ops as LoadedCommand,
      ),
      jobs: lazyCommand(
        "jobs",
        "Inspect and recover Croco background jobs",
        async () => (await import("./jobs.js")).jobs as LoadedCommand,
      ),
      pipeline: lazyCommand(
        "pipeline",
        "Validate, preview, execute and inspect application data pipelines",
        async () => (await import("./pipeline.js")).pipeline as LoadedCommand,
      ),
      project: lazyCommand(
        "project",
        "Inspect Croco project artifacts",
        async () => (await import("./project.js")).project as LoadedCommand,
      ),
      test: lazyCommand(
        "test",
        "Plan Croco test execution from executable assurance artifacts",
        async () => (await import("./test.js")).test as LoadedCommand,
      ),
      upgrade: lazyCommand(
        "upgrade",
        "Report and apply safe Croco version migration codemods",
        async () => (await import("./upgrade.js")).upgrade as LoadedCommand,
      ),
    },
  });

  return bindCommandRuntime(command, runtime);
}

export function normalizeMigrateRootArgs(rawArgs: readonly string[]): string[] {
  const migrateIndex = findRootMigrateIndex(rawArgs);
  if (migrateIndex !== undefined) {
    const subcommandIndex = findMigrateSubcommandIndex(rawArgs, migrateIndex);
    if (subcommandIndex !== undefined) {
      const subcommand = rawArgs[subcommandIndex];
      if (subcommand === undefined || !isMigrateCommand(subcommand)) {
        return [...rawArgs];
      }
      const prefixArgs = rawArgs.slice(0, migrateIndex);
      const parentArgs = rawArgs.slice(migrateIndex + 1, subcommandIndex);
      const leafArgs = rawArgs.slice(subcommandIndex + 1);
      const rootConsumedOption = rawArgs[migrateIndex - 1];
      const parentConsumedOption = rawArgs[subcommandIndex - 1];
      const rootOptionConsumedAsCommand =
        rootConsumedOption !== undefined && migrateOptionConsumesNextArgument(rootConsumedOption);
      const parentOptionConsumedAsCommand =
        parentConsumedOption !== undefined &&
        migrateOptionConsumesNextArgument(parentConsumedOption);

      if (rootOptionConsumedAsCommand || parentOptionConsumedAsCommand) {
        const movedArgs = [...prefixArgs, ...parentArgs].filter(
          (_, index, args) =>
            !(
              (rootOptionConsumedAsCommand && index === prefixArgs.length - 1) ||
              (parentOptionConsumedAsCommand && index === args.length - 1)
            ),
        );
        const consumedOption = parentOptionConsumedAsCommand
          ? parentConsumedOption
          : rootConsumedOption;
        if (consumedOption === undefined) {
          return [...rawArgs];
        }

        const normalizedArgs = [...leafArgs, ...movedArgs, consumedOption];
        return migrateArgumentsAreValid(subcommand, normalizedArgs)
          ? ["migrate", subcommand, consumedOption]
          : ["migrate", subcommand, ...normalizedArgs];
      }

      return ["migrate", subcommand, ...prefixArgs, ...parentArgs, ...leafArgs];
    }
  }

  return [...rawArgs];
}

function normalizeContractsDiffRootArgs(rawArgs: readonly string[]): {
  readonly args: string[];
  readonly invalidPrefix: boolean;
} | null {
  const rootIndex = findRootCommandIndex(rawArgs, "contracts");
  if (rootIndex === undefined) {
    return null;
  }
  const parentArgs = rawArgs.slice(rootIndex + 1);
  const childOffset = findRootCommandIndex(parentArgs, "diff");
  if (childOffset === undefined) {
    return null;
  }
  const rootPrefix = rawArgs.slice(0, rootIndex);
  const parentPrefix = parentArgs.slice(0, childOffset);
  const normalizedRoot = normalizeContractsDiffPrefix(rootPrefix);
  const normalizedParent = normalizeContractsDiffPrefix(parentPrefix);
  return {
    args: [
      "contracts",
      "diff",
      ...(normalizedRoot ?? rootPrefix),
      ...(normalizedParent ?? parentPrefix),
      ...parentArgs.slice(childOffset + 1),
    ],
    invalidPrefix: normalizedRoot === null || normalizedParent === null,
  };
}

function normalizeContractsDiffPrefix(args: readonly string[]): readonly string[] | null {
  const parsed = parseContractCommandArgs(args, CONTRACTS_DIFF_OPTIONS);
  if (parsed.kind === "invalid" || parsed.positionals.length > 0) return null;

  return args.at(-1) === "--" ? args.slice(0, -1) : args;
}

function createInvalidContractsDiffPrefixError() {
  return createCliError("Pass all arguments after 'contracts diff'.", "E_CONTRACTS_DIFF_ARGUMENTS");
}

function findRootMigrateIndex(rawArgs: readonly string[]): number | undefined {
  return findCommandIndex(rawArgs, 0, (argument) => argument === "migrate");
}

function findDiCheckCommandIndex(
  args: readonly string[],
  command: "di" | "check",
  startIndex: number,
): number | undefined {
  let optionsEnded = false;
  let possibleCommand: number | undefined;
  for (let index = startIndex; index < args.length; index++) {
    const arg = args[index];
    if (!arg) continue;
    if (arg === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && (arg === "--cwd" || DI_CHECK_FILE_OPTIONS.has(arg))) {
      const value = args[index + 1];
      if (isDiCheckOptionValue(value)) {
        // If no command follows the value, validate the ambiguous prefix at this boundary.
        if (value === command) possibleCommand ??= index + 1;
        index++;
      }
      continue;
    }
    if (!arg.startsWith("-")) return arg === command ? index : possibleCommand;
  }
  return possibleCommand;
}

function findRootCommandIndex(
  rawArgs: readonly string[],
  expected?: "contracts" | "diff",
): number | undefined {
  let commandUsedAsCwd: number | undefined;
  for (let index = 0; index < rawArgs.length; index++) {
    const argument = rawArgs[index];
    if (argument === undefined) {
      continue;
    }

    if (argument === "--cwd") {
      if (expected !== undefined && rawArgs[index + 1] === expected) {
        commandUsedAsCwd ??= index + 1;
      }
      index++;
      continue;
    }

    if (argument.startsWith("-")) {
      continue;
    }

    if (expected === undefined || argument === expected) return index;
    const canRecoverCwdCommand =
      expected === "contracts" ? argument === "diff" : argument !== "check";
    return canRecoverCwdCommand ? commandUsedAsCwd : undefined;
  }

  return commandUsedAsCwd;
}

function findMigrateSubcommandIndex(
  rawArgs: readonly string[],
  migrateIndex: number,
): number | undefined {
  return findCommandIndex(rawArgs, migrateIndex + 1, isMigrateCommand);
}

function findCommandIndex(
  rawArgs: readonly string[],
  startIndex: number,
  matchesCommand: (argument: string) => boolean,
): number | undefined {
  for (let index = startIndex; index < rawArgs.length; index++) {
    const argument = rawArgs[index];
    if (argument === undefined) {
      continue;
    }

    if (migrateOptionConsumesNextArgument(argument)) {
      index++;
      continue;
    }

    if (argument.startsWith("-")) {
      continue;
    }

    if (matchesCommand(argument)) {
      return index;
    }
    break;
  }

  const cittyCommandIndex = rawArgs.findIndex(
    (argument, index) => index >= startIndex && !argument.startsWith("-"),
  );
  return cittyCommandIndex !== -1 && matchesCommand(rawArgs[cittyCommandIndex] ?? "")
    ? cittyCommandIndex
    : undefined;
}

const GENERATORS = {
  make: async () => (await import("./make.js")).make as LoadedCommand,
  create: async () => (await import("./create.js")).create as LoadedCommand,
  generate: async () => (await import("./generate.js")).generate as LoadedCommand,
};

async function validateGeneratorOptions(rawArgs: readonly string[]) {
  const groupName = rawArgs.find((arg) => !arg.startsWith("-"));
  if (!groupName || !Object.hasOwn(GENERATORS, groupName)) return;
  const name = rawArgs[1];
  const prefix = rawArgs[0] === groupName ? name : rawArgs[0];
  if (prefix?.startsWith("-")) {
    throw createCliError(
      `Pass ${prefix.split("=", 1)[0]} after the generator subcommand.`,
      "E_GENERATOR_ARGUMENTS",
    );
  }
  if (!name) return;
  const group = await GENERATORS[groupName as keyof typeof GENERATORS]();

  const children = await resolveValue(group.subCommands);
  const child: CommandDef | undefined = await resolveValue(children?.[name]);
  if (!child) return;
  const definitions = await resolveValue(child.args);
  const options = new Set<string>();
  for (const [key, definition] of Object.entries(definitions ?? {})) {
    if (definition.type === "positional") continue;
    const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    options.add(`--${key}`);
    options.add(`--${kebab}`);
    if (definition.type === "boolean") {
      options.add(`--no-${key}`);
      options.add(`--no-${kebab}`);
    }
  }
  for (const arg of rawArgs) {
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const [option] = arg.split("=", 1);
    if (!option || !options.has(option)) {
      throw createCliError(`Unknown option: ${option}`, "E_GENERATOR_ARGUMENTS");
    }
  }
}

function lazyCommand(name: string, description: string, loadCommand: CommandLoader): LoadedCommand {
  return defineCommand({
    meta: {
      name,
      description,
    },
    async run({ rawArgs, data }) {
      const command = await loadCommand();
      await runCommand(command, { rawArgs, data });
    },
  }) as LoadedCommand;
}

function bindCommandRuntime<T extends ArgsDef>(
  command: CommandDef<T>,
  runtime: CrocoCommandRuntime,
): CommandDef<T> {
  const subCommands = bindResolvableSubCommands(command.subCommands, runtime);
  const setup = bindCommandHook(command.setup, runtime);
  const cleanup = bindCommandHook(command.cleanup, runtime);
  const run = bindCommandHook(command.run, runtime);

  return {
    ...command,
    ...(subCommands === undefined ? {} : { subCommands }),
    ...(setup === undefined ? {} : { setup }),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(run === undefined ? {} : { run }),
  };
}

function bindResolvableSubCommands(
  subCommands: Resolvable<SubCommandsDef> | undefined,
  runtime: CrocoCommandRuntime,
): Resolvable<SubCommandsDef> | undefined {
  if (subCommands === undefined) {
    return undefined;
  }
  if (typeof subCommands === "function") {
    return async () => bindSubCommands(await resolveRequiredValue(subCommands), runtime);
  }
  if (isPromise(subCommands)) {
    return subCommands.then((resolved) => bindSubCommands(resolved, runtime));
  }
  return bindSubCommands(subCommands, runtime);
}

function bindSubCommands(
  subCommands: SubCommandsDef,
  runtime: CrocoCommandRuntime,
): SubCommandsDef {
  return Object.fromEntries(
    Object.entries(subCommands).map(([name, command]) => [
      name,
      bindResolvableCommand(command, runtime),
    ]),
  );
}

function bindResolvableCommand(
  command: SubCommandsDef[string],
  runtime: CrocoCommandRuntime,
): SubCommandsDef[string] {
  if (typeof command === "function") {
    return async () => bindCommandRuntime(await resolveRequiredValue(command), runtime);
  }
  if (isPromise(command)) {
    return command.then((resolved) => bindCommandRuntime(resolved, runtime));
  }
  return bindCommandRuntime(command, runtime);
}

function bindCommandHook<T extends ArgsDef>(
  hook: ((context: CommandContext<T>) => unknown | Promise<unknown>) | undefined,
  runtime: CrocoCommandRuntime,
): ((context: CommandContext<T>) => unknown | Promise<unknown>) | undefined {
  if (hook === undefined) {
    return undefined;
  }

  return (context) => runWithCrocoCommandRuntime(runtime, () => hook(context));
}

async function renderHelpUsage<T extends ArgsDef>(
  command: CommandDef<T>,
  rawArgs: readonly string[],
  parentMeta?: Awaited<ReturnType<typeof resolveCommandMeta>>,
): Promise<string> {
  const subCommands = await resolveValue(command.subCommands);
  if (subCommands !== undefined && Object.keys(subCommands).length > 0) {
    const subCommandIndex = rawArgs.findIndex((argument) => !argument.startsWith("-"));
    const subCommandName = rawArgs[subCommandIndex];
    const subCommand =
      subCommandName === undefined ? undefined : await resolveValue(subCommands[subCommandName]);
    if (subCommand !== undefined) {
      return renderHelpUsage(
        subCommand,
        rawArgs.slice(subCommandIndex + 1),
        await resolveCommandMeta(command),
      );
    }
  }

  const parent = parentMeta === undefined ? undefined : defineCommand<T>({ meta: parentMeta });
  return renderUsage(command, parent);
}

async function resolveCommandMeta<T extends ArgsDef>(command: CommandDef<T>) {
  return resolveValue(command.meta);
}

async function resolveRequiredValue<T>(value: Resolvable<T>): Promise<T> {
  const resolved = await resolveValue(value);
  if (resolved === undefined) {
    throw createCliError("Expected command definition to resolve", "E_COMMAND_RESOLUTION");
  }
  return resolved;
}

async function resolveValue<T>(value: Resolvable<T> | undefined): Promise<T | undefined> {
  if (typeof value === "function") {
    return (value as () => T | Promise<T>)();
  }
  return value;
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === "object" && value !== null && "then" in value;
}

function isCliError(error: unknown): error is Error & { readonly code: string } {
  return (
    error instanceof Error &&
    error.name === "CLIError" &&
    typeof (error as Error & { readonly code?: unknown }).code === "string"
  );
}

function createCliError(message: string, code: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { name: "CLIError", code });
}

function toRunResult(exitCode: number): CrocoRunResult {
  return { exitCode };
}
