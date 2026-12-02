import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { Problem, ProblemCategory } from "@croco/problems-core";
export const ARCHITECTURE_POLICY_SCHEMA_VERSION = "croco.architecture-policy/v1";

export class ArchitecturePolicyManifestShapeProblem extends Problem {
  constructor(field?: string, expected?: string) {
    super(
      "architecture-policy/manifest-shape",
      ProblemCategory.ValidationError,
      field
        ? `Architecture policy manifest field '${field}' must be ${expected}.`
        : "Architecture policy manifest must be a JSON object.",
      field
        ? {
            extensions: {
              field,
              recovery: `Set ${field} to ${expected}; do not omit invalid policy conditions.`,
            },
          }
        : undefined,
    );
  }
}

export class ArchitecturePolicyManifestJsonParseProblem extends Problem {
  constructor(cause?: Error) {
    super(
      "architecture-policy/manifest-json-parse",
      ProblemCategory.ValidationError,
      "Architecture policy manifest must contain valid JSON.",
      { cause },
    );
  }
}

export class ArchitecturePolicyManifestSchemaVersionProblem extends Problem {
  constructor(actualSchemaVersion: unknown) {
    super(
      "architecture-policy/manifest-schema-version",
      ProblemCategory.ValidationError,
      `Architecture policy manifest schemaVersion must be '${ARCHITECTURE_POLICY_SCHEMA_VERSION}'.`,
      {
        extensions: {
          actualSchemaVersion,
          expectedSchemaVersion: ARCHITECTURE_POLICY_SCHEMA_VERSION,
        },
      },
    );
  }
}

export class ArchitecturePolicyPackageJsonParseProblem extends Problem {
  constructor(packageJsonPath: string, cause?: Error) {
    super(
      "architecture-policy/package-json-parse",
      ProblemCategory.ValidationError,
      `Architecture policy package.json must contain valid JSON: ${packageJsonPath}.`,
      {
        cause,
        extensions: {
          packageJsonPath,
        },
      },
    );
  }
}

class ArchitecturePolicyTsconfigProblem extends Problem {
  constructor(tsconfigPath: string, diagnostics: readonly ts.Diagnostic[]) {
    const details = diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    }));
    const recovery =
      "Correct the TypeScript configuration and its extends chain, then rerun the policy check.";
    super(
      "architecture-policy/tsconfig",
      ProblemCategory.ValidationError,
      [
        `architecture-policy/tsconfig: Cannot resolve imports with invalid TypeScript configuration: ${tsconfigPath}.`,
        ...details.map(({ code, message }) => `TS${code}: ${message}`),
        recovery,
      ].join("\n"),
      {
        extensions: {
          tsconfigPath,
          diagnostics: details,
          recovery,
        },
      },
    );
  }
}

export type ArchitecturePolicyPackageGroup = {
  readonly description?: string;
  readonly packages?: readonly string[];
  readonly paths?: readonly string[];
};

export type ArchitecturePolicyMatcher = {
  readonly groups?: readonly string[];
  readonly packages?: readonly string[];
  readonly paths?: readonly string[];
  readonly specifiers?: readonly string[];
};

export type ArchitectureForbiddenImportRule = {
  readonly id: string;
  readonly description?: string;
  readonly from: ArchitecturePolicyMatcher;
  readonly to: ArchitecturePolicyMatcher;
  readonly message?: string;
  readonly recovery?: string;
  readonly appliesTo?: readonly ArchitectureImportSourceKind[];
};

export type ArchitectureAllowedGroupImportRule = {
  readonly id: string;
  readonly description?: string;
  readonly fromGroups: readonly string[];
  readonly allowGroups: readonly string[];
  readonly allowPackages?: readonly string[];
  readonly allowSpecifiers?: readonly string[];
  readonly allowExternal?: boolean;
  readonly allowSameGroup?: boolean;
  readonly message?: string;
  readonly recovery?: string;
  readonly appliesTo?: readonly ArchitectureImportSourceKind[];
};

export type ArchitectureEntrypointIgnore = {
  readonly paths?: readonly string[];
  readonly packages?: readonly string[];
  readonly specifiers?: readonly string[];
};

export type ArchitecturePublicEntrypointRule = {
  readonly id: string;
  readonly description?: string;
  readonly includePackages?: readonly string[];
  readonly ignoreImports?: readonly ArchitectureEntrypointIgnore[];
  readonly message?: string;
  readonly recovery?: string;
};

export type ArchitecturePolicyManifest = {
  readonly schemaVersion: typeof ARCHITECTURE_POLICY_SCHEMA_VERSION;
  readonly policyName?: string;
  readonly packageRoots?: readonly string[];
  readonly include?: readonly string[];
  readonly ignore?: readonly string[];
  readonly packageGroups?: Readonly<Record<string, ArchitecturePolicyPackageGroup>>;
  readonly packageCatalogGroupOverrides?: unknown;
  readonly rules?: {
    readonly forbiddenImports?: readonly ArchitectureForbiddenImportRule[];
    readonly allowedGroupImports?: readonly ArchitectureAllowedGroupImportRule[];
    readonly publicEntrypoints?: ArchitecturePublicEntrypointRule;
  };
};

export type ArchitectureImportSourceKind = "source" | "package-manifest";

export type ArchitecturePolicyDiagnosticCode =
  | "architecture-policy/disallowed-dependency-edge"
  | "architecture-policy/forbidden-import"
  | "architecture-policy/private-entrypoint-import";

export type ArchitecturePolicyDiagnostic = {
  readonly code: ArchitecturePolicyDiagnosticCode;
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly excerpt: string;
  readonly importSpecifier: string;
  readonly sourceKind: ArchitectureImportSourceKind;
  readonly sourcePackage: string | null;
  readonly sourceGroup: string | null;
  readonly targetPackage: string | null;
  readonly targetGroup: string | null;
  readonly recovery?: string;
};

export type ArchitecturePolicyReport = {
  readonly status: "pass" | "fail";
  readonly policyName: string | null;
  readonly packageCount: number;
  readonly checkedFileCount: number;
  readonly checkedPackageManifestCount: number;
  readonly importCount: number;
  readonly diagnostics: readonly ArchitecturePolicyDiagnostic[];
};

export type ArchitecturePolicyCheckOptions = {
  readonly rootDir: string;
  readonly manifest: ArchitecturePolicyManifest;
};

type PackageInfo = {
  readonly name: string;
  readonly relativeDir: string;
  readonly group: string | null;
  readonly packageJsonPath: string;
  readonly packageJson: Record<string, unknown>;
  readonly exportSubpaths: Readonly<Record<string, unknown>>;
};

type ImportRecord = {
  readonly sourceKind: ArchitectureImportSourceKind;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly excerpt: string;
  readonly specifier: string;
  readonly importedPackageName: string | null;
  readonly importedSubpath: string | null;
  readonly matchesResolvedExport?: (target: string) => boolean;
  readonly sourcePackage: PackageInfo | null;
};

type NormalizedPolicy = {
  readonly rootDir: string;
  readonly manifest: ArchitecturePolicyManifest;
  readonly includePatterns: readonly string[];
  readonly ignorePatterns: readonly string[];
  readonly packageGroups: Readonly<Record<string, ArchitecturePolicyPackageGroup>>;
};

const sourceFilePattern = /\.[cm]?[jt]sx?$/;
const dependencySections = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export function parseArchitecturePolicyManifest(content: string): ArchitecturePolicyManifest {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    throw new ArchitecturePolicyManifestJsonParseProblem(
      error instanceof Error ? error : undefined,
    );
  }

  if (!isRecord(parsed)) {
    throw new ArchitecturePolicyManifestShapeProblem();
  }

  if (parsed.schemaVersion !== ARCHITECTURE_POLICY_SCHEMA_VERSION) {
    throw new ArchitecturePolicyManifestSchemaVersionProblem(parsed.schemaVersion);
  }

  validateManifestFields(parsed);

  return {
    schemaVersion: ARCHITECTURE_POLICY_SCHEMA_VERSION,
    policyName: readOptionalString(parsed.policyName),
    packageRoots: readStringArray(parsed.packageRoots),
    include: readStringArray(parsed.include),
    ignore: readStringArray(parsed.ignore),
    packageGroups: readPackageGroups(parsed.packageGroups),
    packageCatalogGroupOverrides: parsed.packageCatalogGroupOverrides,
    rules: readRules(parsed.rules),
  };
}

export function readArchitecturePolicyManifest(path: string): ArchitecturePolicyManifest {
  return parseArchitecturePolicyManifest(readFileSync(path, "utf-8"));
}

export function checkArchitecturePolicy(
  options: ArchitecturePolicyCheckOptions,
): ArchitecturePolicyReport {
  validateManifestFields(options.manifest);
  const normalized = normalizePolicy(options);
  const packages = readPackages(normalized);
  const imports = [
    ...collectSourceImports(normalized, packages),
    ...collectPackageManifestImports(normalized, packages),
  ].sort(compareImportRecords);
  const diagnostics = [...runPolicyRules(normalized, packages, imports)].sort(compareDiagnostics);

  return {
    status: diagnostics.length > 0 ? "fail" : "pass",
    policyName: normalized.manifest.policyName ?? null,
    packageCount: packages.length,
    checkedFileCount: new Set(
      imports.filter((entry) => entry.sourceKind === "source").map((entry) => entry.file),
    ).size,
    checkedPackageManifestCount: new Set(
      imports.filter((entry) => entry.sourceKind === "package-manifest").map((entry) => entry.file),
    ).size,
    importCount: imports.length,
    diagnostics,
  };
}

export function formatArchitecturePolicyDiagnostic(
  diagnostic: ArchitecturePolicyDiagnostic,
): string {
  const target = diagnostic.targetPackage ? ` target=${diagnostic.targetPackage}` : "";
  const group = diagnostic.sourceGroup ? ` sourceGroup=${diagnostic.sourceGroup}` : "";

  return `ERROR ${diagnostic.code} ${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.message} import='${diagnostic.importSpecifier}'${target}${group}`;
}

function normalizePolicy(options: ArchitecturePolicyCheckOptions): NormalizedPolicy {
  const rootDir = resolve(options.rootDir);

  return {
    rootDir,
    manifest: options.manifest,
    includePatterns:
      options.manifest.include && options.manifest.include.length > 0
        ? options.manifest.include
        : [
            "packages/*/src/**/*.ts",
            "packages/*/src/**/*.tsx",
            "packages/*/src/**/*.mts",
            "packages/*/src/**/*.cts",
          ],
    ignorePatterns: options.manifest.ignore ?? [],
    packageGroups: options.manifest.packageGroups ?? {},
  };
}

// Validate before normalization: dropping an invalid selector can broaden an exemption.
function validateManifestFields(manifest: Record<string, unknown>): void {
  validateKnownFields(manifest, "", [
    "schemaVersion",
    "policyName",
    "packageRoots",
    "include",
    "ignore",
    "packageGroups",
    "packageCatalogGroupOverrides",
    "rules",
  ]);
  validateFields(manifest, "", {
    policyName: "string",
    packageRoots: "strings",
    include: "strings",
    ignore: "strings",
  });
  if (manifest.packageGroups !== undefined) {
    const groups = requireRecord(manifest.packageGroups, "packageGroups");
    for (const [name, group] of Object.entries(groups)) {
      const path = `packageGroups.${name}`;
      validateKnownFields(requireRecord(group, path), path, ["description", "packages", "paths"]);
      validateFields(requireRecord(group, path), path, {
        description: "string",
        packages: "strings",
        paths: "strings",
      });
    }
  }
  if (manifest.rules === undefined) return;
  const rules = requireRecord(manifest.rules, "rules");
  validateKnownFields(rules, "rules", [
    "forbiddenImports",
    "allowedGroupImports",
    "publicEntrypoints",
  ]);
  for (const kind of ["forbiddenImports", "allowedGroupImports"] as const) {
    if (rules[kind] === undefined) continue;
    const entries = requireArray(rules[kind], `rules.${kind}`);
    Array.from(entries).forEach((value, index) => {
      const path = `rules.${kind}[${index}]`;
      const rule = requireRecord(value, path);
      validateKnownFields(rule, path, [
        "id",
        "description",
        "message",
        "recovery",
        "appliesTo",
        ...(kind === "forbiddenImports"
          ? ["from", "to"]
          : [
              "fromGroups",
              "allowGroups",
              "allowPackages",
              "allowSpecifiers",
              "allowExternal",
              "allowSameGroup",
            ]),
      ]);
      validateFields(
        rule,
        path,
        {
          id: "string",
          description: "string",
          message: "string",
          recovery: "string",
          appliesTo: "strings",
        },
        ["id"],
      );
      if (
        rule.appliesTo !== undefined &&
        ((rule.appliesTo as string[]).length === 0 ||
          (rule.appliesTo as string[]).some(
            (entry) => entry !== "source" && entry !== "package-manifest",
          ))
      ) {
        throw new ArchitecturePolicyManifestShapeProblem(
          `${path}.appliesTo`,
          "a non-empty array containing only source or package-manifest",
        );
      }
      if (kind === "forbiddenImports") {
        for (const side of ["from", "to"]) {
          validateKnownFields(requireRecord(rule[side], `${path}.${side}`), `${path}.${side}`, [
            "groups",
            "packages",
            "paths",
            "specifiers",
          ]);
          validateFields(requireRecord(rule[side], `${path}.${side}`), `${path}.${side}`, {
            groups: "strings",
            packages: "strings",
            paths: "strings",
            specifiers: "strings",
          });
        }
      } else {
        validateFields(
          rule,
          path,
          {
            fromGroups: "strings",
            allowGroups: "strings",
            allowPackages: "strings",
            allowSpecifiers: "strings",
            allowExternal: "boolean",
            allowSameGroup: "boolean",
          },
          ["fromGroups", "allowGroups"],
        );
      }
    });
  }
  if (rules.publicEntrypoints === undefined) return;
  const path = "rules.publicEntrypoints";
  const rule = requireRecord(rules.publicEntrypoints, path);
  validateKnownFields(rule, path, [
    "id",
    "description",
    "includePackages",
    "message",
    "recovery",
    "ignoreImports",
  ]);
  validateFields(
    rule,
    path,
    {
      id: "string",
      description: "string",
      includePackages: "strings",
      message: "string",
      recovery: "string",
    },
    ["id"],
  );
  if (rule.ignoreImports === undefined) return;
  Array.from(requireArray(rule.ignoreImports, `${path}.ignoreImports`)).forEach((value, index) => {
    const ignorePath = `${path}.ignoreImports[${index}]`;
    const ignore = requireRecord(value, ignorePath);
    validateKnownFields(ignore, ignorePath, ["paths", "packages", "specifiers"]);
    validateFields(ignore, ignorePath, {
      paths: "strings",
      packages: "strings",
      specifiers: "strings",
    });
    if (
      ![ignore.paths, ignore.packages, ignore.specifiers].some(
        (entry) => Array.isArray(entry) && entry.length > 0,
      )
    ) {
      throw new ArchitecturePolicyManifestShapeProblem(
        ignorePath,
        "an ignore with at least one non-empty paths, packages or specifiers array",
      );
    }
  });
}

function validateKnownFields(
  value: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new ArchitecturePolicyManifestShapeProblem(
        path ? `${path}.${key}` : key,
        `a recognized field (${allowed.join(", ")})`,
      );
    }
  }
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ArchitecturePolicyManifestShapeProblem(path, "a JSON object");
  return value;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ArchitecturePolicyManifestShapeProblem(path, "an array");
  return value;
}

function validateFields(
  value: Record<string, unknown>,
  path: string,
  fields: Readonly<Record<string, "string" | "strings" | "boolean">>,
  required: readonly string[] = [],
): void {
  for (const [key, kind] of Object.entries(fields)) {
    const field = value[key];
    if (field === undefined && !required.includes(key)) continue;
    const valid =
      kind === "strings"
        ? Array.isArray(field) &&
          Array.from(field).every((entry) => typeof entry === "string" && entry.trim().length > 0)
        : kind === "string"
          ? typeof field === "string" && field.trim().length > 0
          : typeof field === "boolean";
    if (!valid) {
      throw new ArchitecturePolicyManifestShapeProblem(
        path ? `${path}.${key}` : key,
        kind === "strings"
          ? "an array of non-empty strings"
          : kind === "string"
            ? "a non-empty string"
            : "a boolean",
      );
    }
  }
}

function readRules(value: unknown): ArchitecturePolicyManifest["rules"] {
  if (!isRecord(value)) {
    return undefined;
  }

  return {
    forbiddenImports: readForbiddenImportRules(value.forbiddenImports),
    allowedGroupImports: readAllowedGroupImportRules(value.allowedGroupImports),
    publicEntrypoints: readPublicEntrypointRule(value.publicEntrypoints),
  };
}

function readForbiddenImportRules(value: unknown): readonly ArchitectureForbiddenImportRule[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      return [];
    }

    return [
      {
        id: entry.id,
        description: readOptionalString(entry.description),
        from: readMatcher(entry.from),
        to: readMatcher(entry.to),
        message: readOptionalString(entry.message),
        recovery: readOptionalString(entry.recovery),
        appliesTo: readSourceKinds(entry.appliesTo),
      },
    ];
  });
}

function readAllowedGroupImportRules(
  value: unknown,
): readonly ArchitectureAllowedGroupImportRule[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      return [];
    }

    return [
      {
        id: entry.id,
        description: readOptionalString(entry.description),
        fromGroups: readStringArray(entry.fromGroups) ?? [],
        allowGroups: readStringArray(entry.allowGroups) ?? [],
        allowPackages: readStringArray(entry.allowPackages),
        allowSpecifiers: readStringArray(entry.allowSpecifiers),
        allowExternal: typeof entry.allowExternal === "boolean" ? entry.allowExternal : undefined,
        allowSameGroup:
          typeof entry.allowSameGroup === "boolean" ? entry.allowSameGroup : undefined,
        message: readOptionalString(entry.message),
        recovery: readOptionalString(entry.recovery),
        appliesTo: readSourceKinds(entry.appliesTo),
      },
    ];
  });
}

function readPublicEntrypointRule(value: unknown): ArchitecturePublicEntrypointRule | undefined {
  if (!isRecord(value) || typeof value.id !== "string") {
    return undefined;
  }

  return {
    id: value.id,
    description: readOptionalString(value.description),
    includePackages: readStringArray(value.includePackages),
    ignoreImports: readEntrypointIgnores(value.ignoreImports),
    message: readOptionalString(value.message),
    recovery: readOptionalString(value.recovery),
  };
}

function readEntrypointIgnores(value: unknown): readonly ArchitectureEntrypointIgnore[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!isRecord(entry)) {
      return [];
    }

    return [
      {
        paths: readStringArray(entry.paths),
        packages: readStringArray(entry.packages),
        specifiers: readStringArray(entry.specifiers),
      },
    ];
  });
}

function readMatcher(value: unknown): ArchitecturePolicyMatcher {
  if (!isRecord(value)) {
    return {};
  }

  return {
    groups: readStringArray(value.groups),
    packages: readStringArray(value.packages),
    paths: readStringArray(value.paths),
    specifiers: readStringArray(value.specifiers),
  };
}

function readPackageGroups(
  value: unknown,
): Readonly<Record<string, ArchitecturePolicyPackageGroup>> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const groups: Record<string, ArchitecturePolicyPackageGroup> = {};

  for (const [groupName, groupValue] of Object.entries(value).sort(([left], [right]) =>
    left.localeCompare(right, "en-US"),
  )) {
    if (!isRecord(groupValue)) {
      continue;
    }

    groups[groupName] = {
      description: readOptionalString(groupValue.description),
      packages: readStringArray(groupValue.packages),
      paths: readStringArray(groupValue.paths),
    };
  }

  return groups;
}

function readSourceKinds(value: unknown): readonly ArchitectureImportSourceKind[] | undefined {
  const values = readStringArray(value);
  const sourceKinds = values?.filter(
    (entry): entry is ArchitectureImportSourceKind =>
      entry === "source" || entry === "package-manifest",
  );

  return sourceKinds && sourceKinds.length > 0 ? sourceKinds : undefined;
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPackages(policy: NormalizedPolicy): readonly PackageInfo[] {
  const packageRoots = policy.manifest.packageRoots ?? ["packages"];
  const packageJsonFiles = packageRoots.flatMap((packageRoot) =>
    findPackageJsonFiles(join(policy.rootDir, packageRoot)),
  );

  return packageJsonFiles
    .flatMap((packageJsonPath) => {
      const packageJson = readJsonFile(packageJsonPath);
      if (!isRecord(packageJson) || typeof packageJson.name !== "string") {
        return [];
      }

      const relativeDir = toPosixPath(relative(policy.rootDir, dirname(packageJsonPath)));

      return [
        {
          name: packageJson.name,
          relativeDir,
          group: findPackageGroup(policy, packageJson.name, relativeDir),
          packageJsonPath,
          packageJson,
          exportSubpaths: readPackageExportSubpaths(packageJson),
        },
      ];
    })
    .sort((left, right) => left.relativeDir.localeCompare(right.relativeDir, "en-US"));
}

function findPackageJsonFiles(dir: string, results: string[] = []): string[] {
  if (!existsSync(dir)) {
    return results;
  }

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (shouldSkipDirectory(entry.name)) {
        continue;
      }
      findPackageJsonFiles(fullPath, results);
      continue;
    }

    if (entry.isFile() && entry.name === "package.json") {
      results.push(fullPath);
    }
  }

  return results.sort();
}

function readJsonFile(path: string): unknown {
  const content = readFileSync(path, "utf-8");

  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    throw new ArchitecturePolicyPackageJsonParseProblem(
      path,
      error instanceof Error ? error : undefined,
    );
  }
}

function readPackageExportSubpaths(
  packageJson: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
  const publishConfig = isRecord(packageJson.publishConfig) ? packageJson.publishConfig : undefined;
  const exportsField = publishConfig?.exports ?? packageJson.exports;

  if (isRecord(exportsField) && Object.keys(exportsField).some((key) => key.startsWith("."))) {
    return exportsField;
  }

  return { ".": exportsField };
}

function collectSourceImports(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
): readonly ImportRecord[] {
  const files = collectIncludedFiles(policy);
  const getModuleResolver = createModuleResolver(policy.rootDir);
  const realpath = ts.sys.realpath ?? ((path: string) => path);
  const canonicalRoot = realpath(policy.rootDir);

  return files.flatMap((filePath) => {
    const relativeFile = toPosixPath(relative(policy.rootDir, filePath));
    const sourcePackage = findSourcePackage(packages, relativeFile);
    const source = ts.createSourceFile(
      filePath,
      readFileSync(filePath, "utf-8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const lineStarts = source.getLineStarts();
    let resolveModule: ReturnType<typeof getModuleResolver> | undefined;

    return extractImportSpecifiers(source).map((entry) => {
      const specifier = entry.node.text;
      const relativeImport = ts.isExternalModuleNameRelative(specifier);
      const resolveImport = (resolveModule ??= getModuleResolver(source));
      const relativeTarget = relativeImport
        ? resolve(canonicalRoot, dirname(relativeFile), specifier)
        : undefined;
      const lexicalTarget =
        relativeTarget &&
        realpath(join(realpath(dirname(relativeTarget)), basename(relativeTarget)));
      const resolvedFile = resolveImport.resolve(entry.node) ?? lexicalTarget;
      const canonicalTarget = resolvedFile && realpath(resolvedFile);
      const targetFile = canonicalTarget
        ? toPosixPath(relative(canonicalRoot, canonicalTarget))
        : null;
      const targetPackage =
        targetFile === null || targetFile.split("/").includes("node_modules")
          ? null
          : findSourcePackage(packages, targetFile);
      let imported = splitPackageSpecifier(specifier);
      let matchesResolvedExport: ImportRecord["matchesResolvedExport"];
      if (targetPackage && targetFile !== null) {
        const lexicalFile = relativeTarget && toPosixPath(relative(canonicalRoot, relativeTarget));
        const entrypointFile =
          lexicalFile && findSourcePackage(packages, lexicalFile) === targetPackage
            ? lexicalFile
            : targetFile;
        const targetSubpath = toPosixPath(relative(targetPackage.relativeDir, entrypointFile));
        if (imported.packageName !== targetPackage.name) {
          imported =
            targetPackage === sourcePackage
              ? { packageName: null, subpath: null }
              : { packageName: targetPackage.name, subpath: targetSubpath };
        } else {
          const targetRoot = resolve(canonicalRoot, targetPackage.relativeDir);
          const bareFile =
            resolveImport.resolveWithoutAliases(entry.node) ??
            resolveImport.resolveWithoutAliases(entry.node, join(targetRoot, basename(filePath)));
          if (!bareFile || realpath(bareFile) !== canonicalTarget) {
            if (targetPackage === sourcePackage) {
              imported = { packageName: null, subpath: null };
            } else {
              matchesResolvedExport = (target) => {
                if (bareFile) return false;
                const declaredFile = resolveImport.resolve(entry.node, resolve(targetRoot, target));
                return declaredFile !== undefined && realpath(declaredFile) === canonicalTarget;
              };
            }
          }
        }
      }

      return {
        sourceKind: "source",
        file: relativeFile,
        line: entry.line,
        column: entry.column,
        excerpt: source.text.slice(lineStarts[entry.line - 1], lineStarts[entry.line]).trim(),
        specifier,
        importedPackageName: imported.packageName,
        importedSubpath: imported.subpath,
        matchesResolvedExport,
        sourcePackage,
      } satisfies ImportRecord;
    });
  });
}

function createModuleResolver(rootDir: string) {
  const createResolution = (options: ts.CompilerOptions) => ({
    options,
    cache: ts.createModuleResolutionCache(
      rootDir,
      (path) => (ts.sys.useCaseSensitiveFileNames ? path : path.toLowerCase()),
      options,
    ),
  });
  type Resolution = ReturnType<typeof createResolution>;
  const configPaths = new Map<string, string | undefined>();
  const projects = new Map<string, { configured: Resolution; withoutAliases: Resolution }>();

  return (source: ts.SourceFile) => {
    const filePath = source.fileName;
    const directory = dirname(filePath);
    if (!configPaths.has(directory)) {
      configPaths.set(
        directory,
        ts.findConfigFile(directory, (candidate) => {
          const relativePath = relative(rootDir, candidate);
          return !relativePath.startsWith("..") && ts.sys.fileExists(candidate);
        }),
      );
    }
    const configPath = configPaths.get(directory);
    const projectKey = configPath ?? rootDir;
    let project = projects.get(projectKey);
    if (!project) {
      let options: ts.CompilerOptions = {};
      if (configPath) {
        const config = ts.readJsonConfigFile(configPath, ts.sys.readFile);
        const parsed = ts.parseJsonSourceFileConfigFileContent(
          config,
          ts.sys,
          dirname(configPath),
          {},
          configPath,
        );
        const errors = parsed.errors.filter((diagnostic) => diagnostic.code !== 18003);
        if (errors.length === 0 && parsed.options.paths) {
          // TypeScript validates paths substitutions in its compiler options pass, after parsing.
          const program = ts.createProgram({
            rootNames: [],
            options: { ...parsed.options, noLib: true, types: [] },
          });
          errors.push(
            ...program
              .getOptionsDiagnostics()
              .filter(({ code }) => (code >= 5061 && code <= 5066) || code === 5090),
          );
        }
        if (errors.length > 0) throw new ArchitecturePolicyTsconfigProblem(configPath, errors);
        options = parsed.options;
      }
      const configured = createResolution(options);
      const withoutAliases =
        options.paths || options.baseUrl
          ? createResolution({ ...options, paths: undefined, baseUrl: undefined })
          : configured;
      project = { configured, withoutAliases };
      projects.set(projectKey, project);
    }
    const { configured, withoutAliases } = project;
    source.impliedNodeFormat = ts.getImpliedNodeFormatForFile(
      filePath,
      configured.cache.getPackageJsonInfoCache(),
      ts.sys,
      configured.options,
    );
    const resolveUsing = (
      { options, cache }: Resolution,
      usage: ts.StringLiteralLike,
      specifier: string,
      containingFile = filePath,
    ): string | undefined =>
      ts.resolveModuleName(
        specifier,
        containingFile,
        options,
        ts.sys,
        cache,
        undefined,
        ts.getModeForUsageLocation(source, usage, options),
      ).resolvedModule?.resolvedFileName;
    return {
      resolve: (usage: ts.StringLiteralLike, specifier = usage.text) =>
        resolveUsing(configured, usage, specifier),
      resolveWithoutAliases: (usage: ts.StringLiteralLike, containingFile?: string) =>
        resolveUsing(withoutAliases, usage, usage.text, containingFile),
    };
  };
}

function collectPackageManifestImports(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
): readonly ImportRecord[] {
  return packages.flatMap((pkg) => {
    const relativeFile = toPosixPath(relative(policy.rootDir, pkg.packageJsonPath));
    const source = readFileSync(pkg.packageJsonPath, "utf-8");
    const lines = source.split(/\r?\n/);

    return dependencySections.flatMap((section) => {
      const dependencies = pkg.packageJson[section];
      if (!isRecord(dependencies)) {
        return [];
      }

      return Object.keys(dependencies)
        .sort()
        .map((specifier) => {
          const location = findJsonPropertyLocation(lines, specifier);
          const imported = splitPackageSpecifier(specifier);

          return {
            sourceKind: "package-manifest",
            file: relativeFile,
            line: location.line,
            column: location.column,
            excerpt: lines[location.line - 1]?.trim() ?? `"${specifier}"`,
            specifier,
            importedPackageName: imported.packageName,
            importedSubpath: imported.subpath,
            sourcePackage: pkg,
          } satisfies ImportRecord;
        });
    });
  });
}

function collectIncludedFiles(policy: NormalizedPolicy): readonly string[] {
  const files = new Set<string>();

  for (const pattern of policy.includePatterns) {
    const absoluteRoot = join(policy.rootDir, getStaticPatternPrefix(pattern));
    for (const filePath of walkFiles(absoluteRoot)) {
      const relativeFile = toPosixPath(relative(policy.rootDir, filePath));
      if (
        sourceFilePattern.test(relativeFile) &&
        matchesPattern(relativeFile, pattern) &&
        !policy.ignorePatterns.some((ignorePattern) => matchesPattern(relativeFile, ignorePattern))
      ) {
        files.add(filePath);
      }
    }
  }

  return [...files].sort((left, right) => left.localeCompare(right, "en-US"));
}

function walkFiles(dir: string, results: string[] = []): string[] {
  if (!existsSync(dir)) {
    return results;
  }

  const stat = statSync(dir);
  if (stat.isFile()) {
    results.push(dir);
    return results;
  }

  if (!stat.isDirectory()) {
    return results;
  }

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (shouldSkipDirectory(entry.name)) {
        continue;
      }
      walkFiles(fullPath, results);
      continue;
    }

    if (entry.isFile()) {
      results.push(fullPath);
    }
  }

  return results.sort();
}

function shouldSkipDirectory(name: string): boolean {
  return (
    name === "node_modules" ||
    name === "dist" ||
    name === "coverage" ||
    name === ".turbo" ||
    name === ".git"
  );
}

function runPolicyRules(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
  imports: readonly ImportRecord[],
): readonly ArchitecturePolicyDiagnostic[] {
  return [
    ...runForbiddenImportRules(policy, packages, imports),
    ...runAllowedGroupImportRules(policy, packages, imports),
    ...runPublicEntrypointRule(policy, packages, imports),
  ];
}

function runForbiddenImportRules(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
  imports: readonly ImportRecord[],
): readonly ArchitecturePolicyDiagnostic[] {
  const rules = policy.manifest.rules?.forbiddenImports ?? [];

  return imports.flatMap((entry) =>
    rules.flatMap((rule) => {
      if (!ruleAppliesToSourceKind(rule.appliesTo, entry.sourceKind)) {
        return [];
      }

      const context = createImportContext(policy, packages, entry);
      if (!matchesSourceMatcher(rule.from, context) || !matchesTargetMatcher(rule.to, context)) {
        return [];
      }

      return [
        createDiagnostic(
          "architecture-policy/forbidden-import",
          rule.id,
          entry,
          context,
          rule.message ??
            `${context.sourcePackageName ?? "Unknown package"} cannot import ${entry.specifier}.`,
          rule.recovery,
        ),
      ];
    }),
  );
}

function runAllowedGroupImportRules(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
  imports: readonly ImportRecord[],
): readonly ArchitecturePolicyDiagnostic[] {
  const rules = policy.manifest.rules?.allowedGroupImports ?? [];

  return imports.flatMap((entry) =>
    rules.flatMap((rule) => {
      if (!ruleAppliesToSourceKind(rule.appliesTo, entry.sourceKind)) {
        return [];
      }

      const context = createImportContext(policy, packages, entry);
      if (!context.sourceGroup || !rule.fromGroups.includes(context.sourceGroup)) {
        return [];
      }

      if (!entry.importedPackageName) {
        return [];
      }

      if (matchesAnyPattern(entry.specifier, rule.allowSpecifiers ?? [])) {
        return [];
      }

      if (matchesAnyPattern(entry.importedPackageName, rule.allowPackages ?? [])) {
        return [];
      }

      if (
        rule.allowSameGroup !== false &&
        context.targetGroup !== null &&
        context.sourceGroup === context.targetGroup
      ) {
        return [];
      }

      if (context.targetGroup && rule.allowGroups.includes(context.targetGroup)) {
        return [];
      }

      if (
        !context.targetGroup &&
        !context.targetIsWorkspacePackage &&
        rule.allowExternal === true
      ) {
        return [];
      }

      return [
        createDiagnostic(
          "architecture-policy/disallowed-dependency-edge",
          rule.id,
          entry,
          context,
          rule.message ??
            `Group '${context.sourceGroup}' cannot import '${context.targetGroup ?? entry.importedPackageName}'.`,
          rule.recovery,
        ),
      ];
    }),
  );
}

function runPublicEntrypointRule(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
  imports: readonly ImportRecord[],
): readonly ArchitecturePolicyDiagnostic[] {
  const rule = policy.manifest.rules?.publicEntrypoints;
  if (!rule) {
    return [];
  }

  return imports.flatMap((entry) => {
    if (
      !entry.importedPackageName ||
      (entry.sourceKind === "package-manifest" && !entry.importedSubpath)
    ) {
      return [];
    }

    if (
      rule.includePackages &&
      !matchesAnyPattern(entry.importedPackageName, rule.includePackages)
    ) {
      return [];
    }

    const targetPackage = packages.find((pkg) => pkg.name === entry.importedPackageName);
    if (!targetPackage) {
      return [];
    }

    if (isEntrypointImportIgnored(rule, entry)) {
      return [];
    }

    if (isExportedSubpath(targetPackage, entry.importedSubpath, entry.matchesResolvedExport)) {
      return [];
    }

    const context = createImportContext(policy, packages, entry);

    return [
      createDiagnostic(
        "architecture-policy/private-entrypoint-import",
        rule.id,
        entry,
        context,
        rule.message ??
          `${entry.importedPackageName}${entry.importedSubpath ? `/${entry.importedSubpath}` : ""} is not a declared public export.`,
        rule.recovery,
      ),
    ];
  });
}

function createDiagnostic(
  code: ArchitecturePolicyDiagnosticCode,
  ruleId: string,
  entry: ImportRecord,
  context: ImportContext,
  message: string,
  recovery: string | undefined,
): ArchitecturePolicyDiagnostic {
  return {
    code,
    ruleId,
    file: entry.file,
    line: entry.line,
    column: entry.column,
    message,
    excerpt: entry.excerpt,
    importSpecifier: entry.specifier,
    sourceKind: entry.sourceKind,
    sourcePackage: context.sourcePackageName,
    sourceGroup: context.sourceGroup,
    targetPackage: context.targetPackageName,
    targetGroup: context.targetGroup,
    recovery,
  };
}

type ImportContext = {
  readonly sourcePackageName: string | null;
  readonly sourceGroup: string | null;
  readonly sourcePath: string;
  readonly targetPackageName: string | null;
  readonly targetGroup: string | null;
  readonly targetPath: string | null;
  readonly targetIsWorkspacePackage: boolean;
  readonly specifier: string;
};

function createImportContext(
  policy: NormalizedPolicy,
  packages: readonly PackageInfo[],
  entry: ImportRecord,
): ImportContext {
  const targetPackage = packages.find((pkg) => pkg.name === entry.importedPackageName);
  const targetGroup = entry.importedPackageName
    ? (targetPackage?.group ?? findPackageGroup(policy, entry.importedPackageName, null))
    : null;

  return {
    sourcePackageName: entry.sourcePackage?.name ?? null,
    sourceGroup: entry.sourcePackage?.group ?? null,
    sourcePath: entry.file,
    targetPackageName: entry.importedPackageName,
    targetGroup,
    targetPath: targetPackage?.relativeDir ?? null,
    targetIsWorkspacePackage: targetPackage !== undefined,
    specifier: entry.specifier,
  };
}

function matchesSourceMatcher(matcher: ArchitecturePolicyMatcher, context: ImportContext): boolean {
  return (
    matchesOptionalPatterns(context.sourceGroup, matcher.groups) &&
    matchesOptionalPatterns(context.sourcePackageName, matcher.packages) &&
    matchesOptionalPatterns(context.sourcePath, matcher.paths) &&
    matchesOptionalPatterns(context.specifier, matcher.specifiers)
  );
}

function matchesTargetMatcher(matcher: ArchitecturePolicyMatcher, context: ImportContext): boolean {
  const checks = [
    matcher.groups ? matchesOptionalPatterns(context.targetGroup, matcher.groups) : null,
    matcher.packages ? matchesOptionalPatterns(context.targetPackageName, matcher.packages) : null,
    matcher.paths ? matchesOptionalPatterns(context.targetPath, matcher.paths) : null,
    matcher.specifiers ? matchesOptionalPatterns(context.specifier, matcher.specifiers) : null,
  ].filter((value): value is boolean => value !== null);

  return checks.every(Boolean);
}

function matchesOptionalPatterns(
  value: string | null,
  patterns: readonly string[] | undefined,
): boolean {
  return (
    !patterns || patterns.length === 0 || (value !== null && matchesAnyPattern(value, patterns))
  );
}

function matchesAnyPattern(value: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesPattern(value, pattern));
}

function matchesPattern(value: string, pattern: string): boolean {
  return patternToRegExp(pattern).test(value);
}

function patternToRegExp(pattern: string): RegExp {
  let source = "^";

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    const next = pattern[index + 1];

    if (char === "*" && next === "*") {
      if (pattern[index + 2] === "/") {
        source += "(?:.*/)?";
        index += 2;
        continue;
      }
      source += ".*";
      index += 1;
      continue;
    }

    if (char === "*") {
      source += "[^/]*";
      continue;
    }

    source += escapeRegExp(char);
  }

  return new RegExp(`${source}$`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$+?.()|[\]{}]/g, "\\$&");
}

function findPackageGroup(
  policy: NormalizedPolicy,
  packageName: string,
  relativeDir: string | null,
): string | null {
  const groups = Object.entries(policy.packageGroups).sort(([left], [right]) =>
    left.localeCompare(right, "en-US"),
  );

  for (const [groupName, group] of groups) {
    if (matchesAnyPattern(packageName, group.packages ?? [])) {
      return groupName;
    }
  }

  for (const [groupName, group] of groups) {
    if (relativeDir && matchesAnyPattern(relativeDir, group.paths ?? [])) {
      return groupName;
    }
  }

  return null;
}

function splitPackageSpecifier(specifier: string): {
  readonly packageName: string | null;
  readonly subpath: string | null;
} {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.length === 0) {
    return { packageName: null, subpath: null };
  }

  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    const packageName = parts.length >= 2 ? parts.slice(0, 2).join("/") : specifier;
    const subpath = parts.length > 2 ? parts.slice(2).join("/") : null;
    return { packageName, subpath };
  }

  const [packageName, ...subpathParts] = specifier.split("/");
  return {
    packageName: packageName ?? null,
    subpath: subpathParts.length > 0 ? subpathParts.join("/") : null,
  };
}

function extractImportSpecifiers(source: ts.SourceFile): readonly {
  readonly node: ts.StringLiteralLike;
  readonly line: number;
  readonly column: number;
}[] {
  const specifiers: { node: ts.StringLiteralLike; line: number; column: number }[] = [];

  function record(node: ts.Node | undefined): void {
    if (!node || !(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
      return;
    }
    const location = source.getLineAndCharacterOfPosition(node.getStart(source) + 1);
    specifiers.push({
      node,
      line: location.line + 1,
      column: location.character + 1,
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      record(node.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      record(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return specifiers;
}

function findSourcePackage(
  packages: readonly PackageInfo[],
  relativeFile: string,
): PackageInfo | null {
  return (
    [...packages]
      .sort((left, right) => right.relativeDir.length - left.relativeDir.length)
      .find(
        (pkg) => relativeFile === pkg.relativeDir || relativeFile.startsWith(`${pkg.relativeDir}/`),
      ) ?? null
  );
}

function getStaticPatternPrefix(pattern: string): string {
  const wildcardIndex = pattern.search(/[*]/);
  if (wildcardIndex === -1) {
    return pattern;
  }

  const slashIndex = pattern.slice(0, wildcardIndex).lastIndexOf("/");
  return slashIndex === -1 ? "." : pattern.slice(0, slashIndex);
}

function findJsonPropertyLocation(
  lines: readonly string[],
  propertyName: string,
): { readonly line: number; readonly column: number } {
  const quotedProperty = `"${propertyName}"`;

  for (const [index, line] of lines.entries()) {
    const column = line.indexOf(quotedProperty);
    if (column !== -1) {
      return { line: index + 1, column: column + 1 };
    }
  }

  return { line: 1, column: 1 };
}

function isExportedSubpath(
  pkg: PackageInfo,
  subpath: string | null,
  matchesResolvedExport?: ImportRecord["matchesResolvedExport"],
): boolean {
  const matchesTarget = (target: string, wildcard = ""): boolean => {
    // Built package exports keep their public specifier when TypeScript maps them to build sources.
    return (
      !matchesResolvedExport ||
      target.startsWith("./dist/") ||
      matchesResolvedExport(target.replaceAll("*", wildcard))
    );
  };
  if (subpath === null) {
    const publishConfig = isRecord(pkg.packageJson.publishConfig)
      ? pkg.packageJson.publishConfig
      : undefined;
    const exportsField = publishConfig?.exports ?? pkg.packageJson.exports;
    // Without an exports map, legacy main/index resolution remains available.
    return (
      exportsField == null ||
      publicExportTargetStatus(pkg.exportSubpaths["."], matchesTarget) === "public"
    );
  }

  const exportKey = `./${subpath}`;
  if (Object.hasOwn(pkg.exportSubpaths, exportKey)) {
    return publicExportTargetStatus(pkg.exportSubpaths[exportKey], matchesTarget) === "public";
  }

  // Node selects the longest prefix before *, then the longest complete key.
  // Only the selected target applies: a null exclusion cannot fall back to a broader key.
  const patterns = Object.keys(pkg.exportSubpaths)
    .filter((candidate) => {
      const star = candidate.indexOf("*");
      return (
        star !== -1 &&
        candidate.indexOf("*", star + 1) === -1 &&
        exportKey.startsWith(candidate.slice(0, star)) &&
        exportKey.endsWith(candidate.slice(star + 1)) &&
        exportKey.length >= candidate.length
      );
    })
    .sort((left, right) => right.indexOf("*") - left.indexOf("*") || right.length - left.length);
  const selected = patterns[0];
  if (selected === undefined) return false;
  const star = selected.indexOf("*");
  const wildcard = exportKey.slice(star, exportKey.length - (selected.length - star - 1));
  return (
    publicExportTargetStatus(pkg.exportSubpaths[selected], (target) =>
      matchesTarget(target, wildcard),
    ) === "public"
  );
}

function publicExportTargetStatus(
  target: unknown,
  matchesTarget: (target: string) => boolean,
): "public" | "blocked" | "unmatched" {
  if (typeof target === "string") return matchesTarget(target) ? "public" : "blocked";
  if (Array.isArray(target)) {
    let status: "blocked" | "unmatched" = target.length === 0 ? "blocked" : "unmatched";
    for (const value of target) {
      const candidate = publicExportTargetStatus(value, matchesTarget);
      if (candidate === "public") return "public";
      if (candidate === "blocked") status = "blocked";
    }
    return status;
  }
  if (isRecord(target)) {
    for (const [condition, value] of Object.entries(target)) {
      const status = publicExportTargetStatus(value, matchesTarget);
      if (status === "public") return "public";
      if (condition === "default" && status !== "unmatched") return status;
    }
    return "unmatched";
  }
  return "blocked";
}

function isEntrypointImportIgnored(
  rule: ArchitecturePublicEntrypointRule,
  entry: ImportRecord,
): boolean {
  return (rule.ignoreImports ?? []).some((ignore) => {
    const pathMatches = !ignore.paths || matchesAnyPattern(entry.file, ignore.paths);
    const packageMatches =
      !ignore.packages ||
      (entry.importedPackageName !== null &&
        matchesAnyPattern(entry.importedPackageName, ignore.packages));
    const specifierMatches =
      !ignore.specifiers || matchesAnyPattern(entry.specifier, ignore.specifiers);

    return pathMatches && packageMatches && specifierMatches;
  });
}

function ruleAppliesToSourceKind(
  appliesTo: readonly ArchitectureImportSourceKind[] | undefined,
  sourceKind: ArchitectureImportSourceKind,
): boolean {
  return !appliesTo || appliesTo.includes(sourceKind);
}

function compareImportRecords(left: ImportRecord, right: ImportRecord): number {
  return (
    left.file.localeCompare(right.file, "en-US") ||
    left.line - right.line ||
    left.column - right.column ||
    left.specifier.localeCompare(right.specifier, "en-US")
  );
}

function compareDiagnostics(
  left: ArchitecturePolicyDiagnostic,
  right: ArchitecturePolicyDiagnostic,
): number {
  return (
    left.file.localeCompare(right.file, "en-US") ||
    left.line - right.line ||
    left.column - right.column ||
    left.code.localeCompare(right.code, "en-US") ||
    left.ruleId.localeCompare(right.ruleId, "en-US") ||
    left.importSpecifier.localeCompare(right.importSpecifier, "en-US")
  );
}

function toPosixPath(path: string): string {
  return path.split("\\").join("/");
}
