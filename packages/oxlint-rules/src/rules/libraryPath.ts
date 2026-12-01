import { existsSync } from "node:fs";
import path from "node:path";

function readOxlintConfigPath(args: readonly string[]): string | undefined {
  for (const [index, argument] of args.entries()) {
    if (argument === "--config") {
      return args[index + 1];
    }
    if (argument.startsWith("--config=")) {
      return argument.slice("--config=".length);
    }

    const shortConfig = /^-c=?(.*)$/u.exec(argument);
    if (shortConfig) {
      return shortConfig[1] || args[index + 1];
    }
  }
  return undefined;
}

// Rule contexts expose the invocation directory, but not the explicitly selected config.
const args = path.basename(process.argv[1] ?? "") === "oxlint" ? process.argv.slice(2) : [];
const endOfOptions = args.indexOf("--");
const options = endOfOptions === -1 ? args : args.slice(0, endOfOptions);
const cliConfigPath = readOxlintConfigPath(options);
const disableNestedConfig = options.includes("--disable-nested-config");
const CONFIG_FILENAMES = [
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlint.config.ts",
  "oxlint.config.mts",
];

function isOutsideWorkspace(relativePath: string): boolean {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  );
}

function isWithinLibraryTree(workspaceRoot: string, directory: string): boolean {
  const relativePath = path.relative(workspaceRoot, directory);
  return !isOutsideWorkspace(relativePath) && relativePath.split(path.sep).includes("libs");
}

function constrainWorkspaceRoot(boundary: string, candidate: string | undefined): string {
  return candidate &&
    !isOutsideWorkspace(path.relative(boundary, candidate)) &&
    !isWithinLibraryTree(boundary, candidate)
    ? candidate
    : boundary;
}

function isLibrarySourcePath(relativePath: string | undefined): boolean {
  return relativePath?.split("/", 2).includes("src") === true;
}

function hasOwnLibraryCollection(directory: string, filename: string): boolean {
  if (path.basename(directory) === "src") {
    return false;
  }
  const relativeSource = path.relative(directory, filename).replace(/\\/g, "/");
  return (
    existsSync(path.join(directory, "libs")) ||
    (!isLibrarySourcePath(relativeSource) && getLibPathParts(directory, filename) !== null)
  );
}

function resolveUnmarkedWorkspace(directory: string, filename: string): string {
  if (hasOwnLibraryCollection(directory, filename)) {
    return directory;
  }
  let libraryDirectory: string | undefined;
  // Recover the conventional libs/<domain>/src layout when only a nested policy is present.
  for (
    let ancestor = directory;
    ancestor !== path.dirname(ancestor);
    ancestor = path.dirname(ancestor)
  ) {
    if (path.basename(ancestor) !== "libs") {
      continue;
    }

    const parent = path.dirname(ancestor);
    if (ancestor !== directory && !isLibrarySourcePath(getLibPathParts(parent, filename)?.[1])) {
      continue;
    }
    const nestedCollection = libraryDirectory && getLibPathParts(parent, libraryDirectory)?.[1];
    if (
      !libraryDirectory ||
      (nestedCollection && /^(?:[^/]+\/)?src\/libs$/.test(nestedCollection))
    ) {
      libraryDirectory = ancestor;
    }
  }

  return libraryDirectory ? path.dirname(libraryDirectory) : directory;
}

export function findWorkspaceRoot(filename: string, cwd: string): string {
  const explicitConfigDirectory = cliConfigPath && path.dirname(path.resolve(cwd, cliConfigPath));
  const configDirectory =
    explicitConfigDirectory && !isOutsideWorkspace(path.relative(explicitConfigDirectory, filename))
      ? explicitConfigDirectory
      : undefined;
  let discoveredRoot: string | undefined;
  let projectRoot: string | undefined;

  let directory = path.dirname(filename);
  while (directory !== path.dirname(directory)) {
    if (
      (!disableNestedConfig || !isOutsideWorkspace(path.relative(directory, cwd))) &&
      CONFIG_FILENAMES.some((name) => existsSync(path.join(directory, name)))
    ) {
      // A config inside a library can change its policy without changing the library boundary.
      if (
        !discoveredRoot ||
        (isWithinLibraryTree(directory, discoveredRoot) &&
          !hasOwnLibraryCollection(discoveredRoot, filename))
      ) {
        discoveredRoot = directory;
      }
    }
    if (
      existsSync(path.join(directory, ".git")) ||
      existsSync(path.join(directory, "pnpm-workspace.yaml"))
    ) {
      projectRoot = directory;
      break;
    }
    directory = path.dirname(directory);
  }
  // An explicit config inside the checkout disables automatic nested config discovery.
  if (
    projectRoot &&
    configDirectory &&
    !isOutsideWorkspace(path.relative(projectRoot, configDirectory))
  ) {
    return constrainWorkspaceRoot(projectRoot, configDirectory);
  }
  const explicitOwnsLibraries =
    configDirectory &&
    discoveredRoot &&
    hasOwnLibraryCollection(configDirectory, filename) &&
    !hasOwnLibraryCollection(discoveredRoot, filename);
  const configuredRoot =
    !discoveredRoot || explicitOwnsLibraries
      ? configDirectory
      : constrainWorkspaceRoot(discoveredRoot, configDirectory);
  if (projectRoot) {
    return constrainWorkspaceRoot(projectRoot, configuredRoot);
  }
  return configuredRoot ? resolveUnmarkedWorkspace(configuredRoot, filename) : cwd;
}

export function getLibPathParts(
  workspaceRoot: string,
  filename: string,
): readonly [domain: string, rest: string] | null {
  const relativePath = path.relative(workspaceRoot, filename);
  if (isOutsideWorkspace(relativePath)) {
    return null;
  }

  const match = relativePath.replace(/\\/g, "/").match(/(?:^|\/)libs\/([^/]+)(?:\/(.*))?$/);
  return match ? [match[1], match[2] ?? ""] : null;
}

export const isDatasourcePath = (pathRest: string): boolean =>
  pathRest.split("/").includes("datasource");
