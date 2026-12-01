import { existsSync } from "node:fs";
import path from "node:path";

function readOxlintConfigPath(args: readonly string[]): string | undefined {
  for (const [index, argument] of args.entries()) {
    if (argument === "--") {
      break;
    }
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
const cliConfigPath =
  path.basename(process.argv[1] ?? "") === "oxlint"
    ? readOxlintConfigPath(process.argv.slice(2))
    : undefined;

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

function findLibraryParent(directory: string): string | undefined {
  for (let parent = directory; parent !== path.dirname(parent); parent = path.dirname(parent)) {
    if (path.basename(parent) === "libs") {
      return path.dirname(parent);
    }
  }
  return undefined;
}

export function findWorkspaceRoot(filename: string, cwd: string): string {
  const configDirectory = cliConfigPath && path.dirname(path.resolve(cwd, cliConfigPath));
  let workspaceRoot =
    configDirectory && !isOutsideWorkspace(path.relative(configDirectory, filename))
      ? configDirectory
      : undefined;

  let directory = path.dirname(filename);
  while (directory !== path.dirname(directory)) {
    if (
      existsSync(path.join(directory, ".oxlintrc.json")) ||
      existsSync(path.join(directory, ".oxlintrc.jsonc"))
    ) {
      // A config inside a library can change its policy without changing the library boundary.
      if (!workspaceRoot || isWithinLibraryTree(directory, workspaceRoot)) {
        workspaceRoot = directory;
      }
    }
    if (existsSync(path.join(directory, ".git"))) {
      // A config outside the checkout or inside one of its libraries does not set the boundary.
      return workspaceRoot &&
        !isOutsideWorkspace(path.relative(directory, workspaceRoot)) &&
        !isWithinLibraryTree(directory, workspaceRoot)
        ? workspaceRoot
        : directory;
    }
    directory = path.dirname(directory);
  }
  // An exported workspace may have a policy in a library and no enclosing project marker.
  if (workspaceRoot && workspaceRoot !== cwd && !getLibPathParts(workspaceRoot, filename)) {
    return findLibraryParent(workspaceRoot) ?? workspaceRoot;
  }
  return workspaceRoot ?? cwd;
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
