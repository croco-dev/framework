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

export function findWorkspaceRoot(filename: string, cwd: string): string {
  if (typeof cliConfigPath === "string") {
    const configDirectory = path.dirname(path.resolve(cwd, cliConfigPath));
    if (!isOutsideWorkspace(path.relative(configDirectory, filename))) {
      return configDirectory;
    }
  }

  let directory = path.dirname(filename);
  while (directory !== path.dirname(directory)) {
    if (
      existsSync(path.join(directory, ".oxlintrc.json")) ||
      existsSync(path.join(directory, ".oxlintrc.jsonc"))
    ) {
      return directory;
    }
    directory = path.dirname(directory);
  }
  return cwd;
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
