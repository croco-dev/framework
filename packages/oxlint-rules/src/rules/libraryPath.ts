import { existsSync } from "node:fs";
import path from "node:path";

function isOutsideWorkspace(relativePath: string): boolean {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  );
}

export function findWorkspaceRoot(filename: string, cwd: string): string {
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
