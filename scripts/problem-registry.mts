#!/usr/bin/env node

import { compareStrings } from "../tooling/compareStrings.mjs";

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { argv, env, exit, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import { VERSIONS } from "../packages/create-croco-app/src/consts.ts";
import { getProblemCodeDeprecationValidationErrors } from "../packages/problems-core/src/libs/ProblemCodeRegistryValidation.mts";

export type ProblemRegistryMode = "check" | "write";
export type ProblemRegistryRunOptions = {
  readonly baseRef?: string;
  readonly baseRegistry?: ProblemCodeRegistry | null;
};
export type ProblemCategory = (typeof ProblemCategory)[keyof typeof ProblemCategory];
export type ProblemCodeRegistryVersion = "croco.problem-code-registry.v1";
export type ProblemCodeSourceKind =
  | "problem-class"
  | "problem-constructor"
  | "problem-factory"
  | "problem-metadata";
export type ProblemRetryability = "retryable" | "conditional" | "not-retryable";
export type ProblemRedactionPolicy = "public" | "safe-message" | "operator-only";
export type ProblemTelemetrySeverity = "info" | "warning" | "error";
export type ProblemLifecycleStatus = "active" | "deprecated";

export type ProblemStatusPolicy = {
  readonly kind: "runtime-configurable";
  readonly defaultStatus: number;
  readonly configuration: string;
};

export type ProblemDeprecationMetadata =
  | {
      readonly reason: string;
      readonly migrationNote: string;
      readonly replacementCode: string;
      readonly noReplacementReason?: never;
      readonly since?: string;
    }
  | {
      readonly reason: string;
      readonly migrationNote: string;
      readonly replacementCode?: never;
      readonly noReplacementReason: string;
      readonly since?: string;
    };

export type ProblemLifecycle = {
  readonly status: ProblemLifecycleStatus;
  readonly deprecation?: ProblemDeprecationMetadata;
};

export type ProblemCodeSource = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly kind: ProblemCodeSourceKind;
};

export type ProblemCategoryPolicy = {
  readonly kind: "runtime-dependent";
  readonly possibleCategories: readonly ProblemCategory[];
  readonly possibleStatuses: readonly number[];
};

export type ProblemCodeDiscovery = {
  readonly code: string;
  readonly category: ProblemCategory | null;
  readonly categoryPolicy?: ProblemCategoryPolicy;
  readonly sources: readonly ProblemCodeSource[];
};

export type ProblemRecoveryMetadata = {
  readonly cause: string;
  readonly userAction: string;
  readonly operatorAction: string;
  readonly retryability: ProblemRetryability;
  readonly redactionPolicy: ProblemRedactionPolicy;
  readonly telemetry: {
    readonly eventName: string;
    readonly severity: ProblemTelemetrySeverity;
    readonly attributes: readonly string[];
  };
};

export type ProblemCodeRegistryEntry = {
  readonly code: string;
  readonly category: ProblemCategory | null;
  readonly categoryPolicy?: ProblemCategoryPolicy;
  readonly status: number | null;
  readonly statusPolicy?: ProblemStatusPolicy;
  readonly title: string | null;
  readonly cookbookPath: string;
  readonly recovery: ProblemRecoveryMetadata;
  readonly lifecycle: ProblemLifecycle;
  readonly sources: readonly ProblemCodeSource[];
};

type DynamicCodeFactory = {
  readonly className: string;
  readonly source: ProblemCodeSource;
  readonly reason: string;
};

export type ProblemCodeRegistry = {
  readonly dynamicCodeFactories?: readonly DynamicCodeFactory[];
  readonly version: ProblemCodeRegistryVersion;
  readonly problemCount: number;
  readonly problems: readonly ProblemCodeRegistryEntry[];
};

export type ProblemRegistryRunResult = {
  readonly status: "pass" | "fail";
  readonly diagnostics: readonly string[];
  readonly discoveryCount: number;
  readonly problemCount: number;
  readonly registryPath: string;
  readonly cookbookPath: string;
};

type ProblemCodeDiscoveryCandidate = {
  readonly code: string;
  readonly category: ProblemCategory | null;
  readonly categoryPolicy?: ProblemCategoryPolicy;
  readonly kind: ProblemCodeSourceKind;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly routeProblemProjection?: boolean;
};

type StringConstants = {
  readonly identifiers: ReadonlyMap<string, string>;
  readonly propertyAccesses: ReadonlyMap<string, string>;
};

type ProblemConstructorForwarder = {
  readonly code?: string;
  readonly codeArgumentIndex?: number;
  readonly category?: ProblemCategory;
  readonly categoryArgumentIndex?: number;
};

type ProblemCauseAllowlistEntry = {
  readonly code: "problem-cause-not-forwarded";
  readonly file: string;
  readonly className: string;
  readonly parameter: string;
  readonly owner: string;
  readonly reason: string;
  readonly expiresOn: string;
};

const PROBLEM_CAUSE_ALLOWLIST_PATH = "scripts/problem-cause-allowlist.json";

const registryPath = join("docs", "problem-code-registry.json");
const generatedRegistrySourcePath = join(
  "packages",
  "problems-core",
  "src",
  "generated",
  "problem-code-registry.ts",
);
const repoRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cookbookPath = join(
  "packages",
  "docs",
  "src",
  "content",
  "docs",
  "en",
  "reference",
  "problem-recovery-cookbook.md",
);

export const ProblemCategory = {
  BadRequest: "BadRequest",
  Unauthorized: "Unauthorized",
  Forbidden: "Forbidden",
  NotFound: "NotFound",
  Conflict: "Conflict",
  Gone: "Gone",
  PayloadTooLarge: "PayloadTooLarge",
  UnsupportedMediaType: "UnsupportedMediaType",
  ValidationError: "ValidationError",
  BusinessRuleViolation: "BusinessRuleViolation",
  TooManyRequests: "TooManyRequests",
  InternalServerError: "InternalServerError",
  NotImplemented: "NotImplemented",
} as const;

class ProblemRegistryValidationProblem extends Error {
  public readonly errors: readonly string[];

  public constructor(errors: readonly string[]) {
    super(errors.join("\n"));
    this.name = "ProblemRegistryValidationProblem";
    this.errors = errors;
  }
}

const factoryMethodCategory = {
  badRequest: ProblemCategory.BadRequest,
  invalidArgument: ProblemCategory.BadRequest,
  unauthorized: ProblemCategory.Unauthorized,
  forbidden: ProblemCategory.Forbidden,
  notFound: ProblemCategory.NotFound,
  conflict: ProblemCategory.Conflict,
  gone: ProblemCategory.Gone,
  payloadTooLarge: ProblemCategory.PayloadTooLarge,
  unsupportedMediaType: ProblemCategory.UnsupportedMediaType,
  validationError: ProblemCategory.ValidationError,
  businessRuleViolation: ProblemCategory.BusinessRuleViolation,
  tooManyRequests: ProblemCategory.TooManyRequests,
  internalServerError: ProblemCategory.InternalServerError,
  notImplemented: ProblemCategory.NotImplemented,
} as const satisfies Record<string, ProblemCategory>;

export function runProblemRegistryCheck(
  rootDir = process.cwd(),
  mode: ProblemRegistryMode = "check",
  options: ProblemRegistryRunOptions = {},
): ProblemRegistryRunResult {
  const absoluteRootDir = resolve(rootDir);

  try {
    const { discoveries, dynamicCodeFactories } = discoverProblemCodeInventory(absoluteRootDir);
    const existingRegistry = readExistingProblemCodeRegistry(absoluteRootDir);
    const baseRegistry = readBaseProblemCodeRegistry(absoluteRootDir, options);
    const implementationBaselineRegistry = mergeProblemRegistryBaselines(
      baseRegistry,
      existingRegistry,
    );
    const generatedRegistry = createProblemCodeRegistry(
      discoveries,
      getApplicableStatusPolicies(absoluteRootDir),
    );
    const registry = {
      ...mergeDeprecatedProblemEntries(generatedRegistry, existingRegistry),
      ...(dynamicCodeFactories.length ? { dynamicCodeFactories } : {}),
    };
    const artifacts = formatProblemRegistryArtifacts(createProblemRegistryArtifacts(registry));
    const preflightDiagnostics = [
      ...getProblemCodeRegistryValidationErrors(registry),
      ...getRegistryImplementationDiagnostics(implementationBaselineRegistry, registry),
      ...getProblemContractChangeDiagnostics(
        absoluteRootDir,
        baseRegistry ?? existingRegistry,
        registry,
      ),
      ...getProblemRedactionDiagnostics(absoluteRootDir),
      ...getProblemCauseDiagnostics(absoluteRootDir),
    ];
    const syncDiagnostics =
      preflightDiagnostics.length === 0
        ? syncProblemRegistryArtifacts(absoluteRootDir, artifacts, mode)
        : [];
    const diagnostics = [...preflightDiagnostics, ...syncDiagnostics];

    return {
      status: diagnostics.length === 0 ? "pass" : "fail",
      diagnostics,
      discoveryCount: discoveries.reduce((count, discovery) => count + discovery.sources.length, 0),
      problemCount: registry.problemCount,
      registryPath,
      cookbookPath,
    };
  } catch (error) {
    return {
      status: "fail",
      diagnostics: formatProblemRegistryError(error),
      discoveryCount: 0,
      problemCount: 0,
      registryPath,
      cookbookPath,
    };
  }
}

export function discoverProblemCodes(rootDir = process.cwd()): readonly ProblemCodeDiscovery[] {
  return discoverProblemCodeInventory(rootDir).discoveries;
}

function discoverProblemCodeInventory(rootDir: string): {
  discoveries: readonly ProblemCodeDiscovery[];
  dynamicCodeFactories: readonly DynamicCodeFactory[];
} {
  const dynamicCodeFactories: DynamicCodeFactory[] = [];
  const candidates = getSourceFiles(rootDir).flatMap((file) =>
    discoverProblemCodeCandidates(rootDir, file),
  );
  candidates.push(...discoverUnaccountedProblemClasses(rootDir, candidates, dynamicCodeFactories));
  const implementedProblemKeys = new Set(
    candidates
      .filter((candidate) => !candidate.routeProblemProjection)
      .map((candidate) => getProblemDiscoveryKey(candidate)),
  );
  const effectiveCandidates = candidates.filter(
    (candidate) =>
      !candidate.routeProblemProjection ||
      !implementedProblemKeys.has(getProblemDiscoveryKey(candidate)),
  );
  const candidatesByCodeAndCategory = new Map<string, ProblemCodeDiscoveryCandidate[]>();

  for (const candidate of effectiveCandidates) {
    const key = getProblemDiscoveryKey(candidate);
    const existing = candidatesByCodeAndCategory.get(key) ?? [];
    candidatesByCodeAndCategory.set(key, [...existing, candidate]);
  }

  const discoveries = [...candidatesByCodeAndCategory.entries()]
    .map(([, groupedCandidates]) => {
      const [first] = groupedCandidates;

      if (!first) {
        throw new Error("Problem code discovery grouping produced an empty group.");
      }

      return {
        code: first.code,
        category: first.category,
        ...(first.categoryPolicy ? { categoryPolicy: first.categoryPolicy } : {}),
        sources: groupedCandidates
          .map((candidate) => ({
            file: candidate.file,
            line: candidate.line,
            column: candidate.column,
            kind: candidate.kind,
          }))
          .sort(compareSources),
      };
    })
    .sort(
      (left, right) =>
        compareStrings(left.code, right.code) ||
        compareStrings(String(left.category), String(right.category)),
    );
  return { discoveries, dynamicCodeFactories };
}

type ProblemClassNode = ts.ClassDeclaration | ts.ClassExpression;

function getWorkspaceProblemSourcePaths(rootDir: string): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  const packagesDir = join(rootDir, "packages");
  if (!existsSync(packagesDir)) return paths;
  function targets(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (!value || typeof value !== "object") return [];
    return Object.values(value).flatMap(targets);
  }
  for (const directory of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const packageDir = join(packagesDir, directory.name);
    const manifestFile = join(packageDir, "package.json");
    if (!existsSync(manifestFile)) continue;
    const manifest = JSON.parse(readFileSync(manifestFile, "utf-8")) as {
      name?: string;
      exports?: unknown;
    };
    if (!manifest.name) continue;
    const exports =
      manifest.exports &&
      typeof manifest.exports === "object" &&
      Object.keys(manifest.exports).some((key) => key.startsWith("."))
        ? Object.entries(manifest.exports)
        : ([[".", manifest.exports ?? "./src/index.ts"]] as const);
    for (const [subpath, exported] of exports) {
      const sources = new Set<string>();
      for (const target of targets(exported)) {
        if (!target.startsWith("./") || !/\.(?:[cm]?[jt]sx?)$/.test(target)) continue;
        const stem = target.replace(/^\.\/dist\//, "./src/").replace(/(?:\.d)?\.[cm]?[jt]sx?$/, "");
        for (const extension of [".ts", ".tsx", ".mts", ".cts"]) {
          for (const candidate of [
            join(packageDir, `${stem}${extension}`),
            join(packageDir, stem, `index${extension}`),
          ]) {
            if (isFile(candidate)) sources.add(candidate);
          }
        }
      }
      if (sources.size > 1)
        throw new ProblemRegistryValidationProblem([
          `${manifestFile}: '${subpath}' resolves to multiple source entrypoints.`,
        ]);
      if (sources.size === 1)
        paths[`${manifest.name}${subpath === "." ? "" : subpath.slice(1)}`] = [...sources];
    }
  }
  return paths;
}

function discoverUnaccountedProblemClasses(
  rootDir: string,
  existing: readonly ProblemCodeDiscoveryCandidate[],
  dynamicCodeFactories: DynamicCodeFactory[],
): ProblemCodeDiscoveryCandidate[] {
  const files = getSourceFiles(rootDir);
  const program = ts.createProgram(files, {
    noResolve: true,
    paths: getWorkspaceProblemSourcePaths(rootDir),
    noLib: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.Latest,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
  });
  const checker = program.getTypeChecker();
  const result: ProblemCodeDiscoveryCandidate[] = [];
  const diagnostics: string[] = [];
  function declaration(expression: ts.Node): ts.Declaration | undefined {
    let symbol = checker.getSymbolAtLocation(expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }
  function parentClass(node: ProblemClassNode): ProblemClassNode | "Problem" | undefined {
    const base = node.heritageClauses?.find(
      (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
    )?.types[0]?.expression;
    if (!base) return undefined;
    const resolved = declaration(base);
    if (resolved && (ts.isClassDeclaration(resolved) || ts.isClassExpression(resolved))) {
      if (
        resolved.name?.text === "Problem" &&
        resolved.getSourceFile().fileName.includes("problems-core")
      )
        return "Problem";
      return resolved;
    }
    if (ts.isPropertyAccessExpression(base) && base.name.text === "Problem") {
      const namespace = checker.getSymbolAtLocation(base.expression)?.declarations?.[0];
      if (namespace && ts.isNamespaceImport(namespace)) {
        const statement = namespace.parent.parent;
        if (
          ts.isImportDeclaration(statement) &&
          ts.isStringLiteral(statement.moduleSpecifier) &&
          statement.moduleSpecifier.text === "@croco/problems-core"
        )
          return "Problem";
      }
    }
    const imported = checker.getSymbolAtLocation(base)?.declarations?.[0];
    if (
      imported &&
      ts.isImportSpecifier(imported) &&
      (imported.propertyName ?? imported.name).text === "Problem"
    ) {
      const statement = imported.parent.parent.parent;
      if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === "@croco/problems-core"
      )
        return "Problem";
    }
    return undefined;
  }
  function isProblem(node: ProblemClassNode, seen = new Set<ts.Node>()): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    const parent = parentClass(node);
    return parent === "Problem" || Boolean(parent && isProblem(parent, seen));
  }
  type Bindings = ReadonlyMap<ts.ParameterDeclaration, ts.Expression | undefined>;
  const referencedMetadata = new Set<ts.Node>();
  function values(
    input: ts.Node | undefined,
    bindings: Bindings,
    seen = new Set<ts.Node>(),
  ): string[] | null {
    const node = unwrapExpression(input);
    if (!node || seen.has(node)) return null;
    const next = new Set(seen).add(node);
    if (ts.isStringLiteralLike(node)) return [node.text];
    const category = getProblemCategory(node.getSourceFile(), node);
    if (category) return [category];
    if (ts.isConditionalExpression(node)) {
      const left = values(node.whenTrue, bindings, next),
        right = values(node.whenFalse, bindings, next);
      return left && right ? [...left, ...right] : null;
    }
    if (ts.isCallExpression(node)) {
      const fn = declaration(node.expression);
      if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) return null;
      const callBindings = new Map(bindings);
      for (const [index, parameter] of fn.parameters.entries()) {
        const argument = node.arguments[index];
        callBindings.set(parameter, argument ?? parameter.initializer);
      }
      const returns: ts.Expression[] = [];
      function visit(child: ts.Node): void {
        if (ts.isReturnStatement(child) && child.expression) returns.push(child.expression);
        else if (!ts.isFunctionLike(child)) ts.forEachChild(child, visit);
      }
      ts.forEachChild(fn.body, visit);
      const resolved = returns.map((expression) => values(expression, callBindings, next));
      return resolved.length && resolved.every((value) => value !== null)
        ? resolved.flatMap((value) => value ?? [])
        : null;
    }
    if (ts.isTemplateExpression(node)) {
      let alternatives = [node.head.text];
      for (const span of node.templateSpans) {
        const parts = values(span.expression, bindings, next);
        if (!parts) return null;
        alternatives = alternatives.flatMap((prefix) =>
          parts.map((part) => `${prefix}${part}${span.literal.text}`),
        );
      }
      return alternatives;
    }
    const decl = declaration(node);
    if (decl && ts.isParameter(decl)) {
      const bound = bindings.get(decl);
      if (bindings.has(decl)) return values(bound, bindings, next);
      if (
        decl.type &&
        ts.isUnionTypeNode(decl.type) &&
        decl.type.types.every(
          (type) => ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal),
        )
      ) {
        return decl.type.types.flatMap((type) =>
          ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal) ? [type.literal.text] : [],
        );
      }
      return values(decl.initializer, bindings, next);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const owner = declaration(node.expression);
      const bound =
        owner && ts.isParameter(owner) ? unwrapExpression(bindings.get(owner)) : undefined;
      if (bound && ts.isObjectLiteralExpression(bound)) {
        referencedMetadata.add(bound);
        const field = bound.properties.find(
          (property) =>
            ts.isPropertyAssignment(property) && getPropertyName(property.name) === node.name.text,
        );
        return field && ts.isPropertyAssignment(field)
          ? values(field.initializer, bindings, next)
          : null;
      }
      const alias = declaration(node.expression);
      const indexed = ts.isElementAccessExpression(node.expression)
        ? node.expression
        : alias && ts.isVariableDeclaration(alias)
          ? unwrapExpression(alias.initializer)
          : undefined;
      if (indexed && ts.isElementAccessExpression(indexed)) {
        const table = declaration(indexed.expression);
        const object =
          table && ts.isVariableDeclaration(table)
            ? unwrapExpression(table.initializer)
            : undefined;
        if (object && ts.isObjectLiteralExpression(object)) {
          const selectedKeys = values(indexed.argumentExpression, bindings, next);
          const properties = selectedKeys
            ? object.properties.filter(
                (property) =>
                  ts.isPropertyAssignment(property) &&
                  selectedKeys.includes(getPropertyName(property.name) ?? ""),
              )
            : object.properties;
          const resolved = properties.map((property) => {
            const entry = ts.isPropertyAssignment(property)
              ? unwrapExpression(property.initializer)
              : undefined;
            if (entry && ts.isObjectLiteralExpression(entry)) referencedMetadata.add(entry);
            const field =
              entry && ts.isObjectLiteralExpression(entry)
                ? entry.properties.find(
                    (candidate) =>
                      ts.isPropertyAssignment(candidate) &&
                      getPropertyName(candidate.name) === node.name.text,
                  )
                : undefined;
            return field && ts.isPropertyAssignment(field)
              ? values(field.initializer, bindings, next)
              : null;
          });
          return resolved.length && resolved.every((value) => value !== null)
            ? resolved.flatMap((value) => value ?? [])
            : null;
        }
      }
    }
    if (
      decl &&
      (ts.isVariableDeclaration(decl) ||
        ts.isPropertyAssignment(decl) ||
        ts.isPropertyDeclaration(decl))
    )
      return values(decl.initializer, bindings, next);
    const constant = getStringValue(
      node.getSourceFile(),
      node,
      collectStringConstants(rootDir, node.getSourceFile()),
    );
    return constant ? [constant] : null;
  }
  function runtimeCodeParameter(
    input: ts.Node | undefined,
    bindings: Bindings,
    seen = new Set<ts.Node>(),
  ): boolean {
    const node = unwrapExpression(input);
    if (!node || seen.has(node)) return false;
    const next = new Set(seen).add(node);
    if (ts.isPropertyAccessExpression(node))
      return runtimeCodeParameter(node.expression, bindings, next);
    if (ts.isTemplateExpression(node))
      return node.templateSpans.some((span) =>
        runtimeCodeParameter(span.expression, bindings, next),
      );
    if (!ts.isIdentifier(node)) return false;
    const decl = declaration(node);
    if (decl && ts.isParameter(decl)) {
      const bound = bindings.get(decl);
      return bindings.has(decl) ? runtimeCodeParameter(bound, bindings, next) : true;
    }
    if (decl && ts.isBindingElement(decl)) {
      const owner = decl.parent.parent;
      return (
        ts.isParameter(owner) ||
        (ts.isVariableDeclaration(owner) && runtimeCodeParameter(owner.initializer, bindings, next))
      );
    }
    return Boolean(
      decl &&
      ts.isVariableDeclaration(decl) &&
      runtimeCodeParameter(decl.initializer, bindings, next),
    );
  }
  function metadataObjects(
    input: ts.Expression,
    bindings: Bindings,
  ): ts.ObjectLiteralExpression[] | null {
    const node = unwrapExpression(input);
    if (!node) return null;
    if (ts.isObjectLiteralExpression(node)) return [node];
    if (ts.isIdentifier(node)) {
      const owner = declaration(node);
      const initializer =
        owner && ts.isParameter(owner)
          ? bindings.get(owner)
          : owner && ts.isVariableDeclaration(owner)
            ? owner.initializer
            : undefined;
      return initializer ? metadataObjects(initializer, bindings) : null;
    }
    if (!ts.isElementAccessExpression(node)) return null;
    const tables = metadataObjects(node.expression, bindings);
    if (!tables) return null;
    const keys = values(node.argumentExpression, bindings);
    const entries: ts.ObjectLiteralExpression[] = [];
    for (const table of tables) {
      for (const property of table.properties) {
        if (!ts.isPropertyAssignment(property)) return null;
        if (keys && !keys.includes(getPropertyName(property.name) ?? "")) continue;
        const value = unwrapExpression(property.initializer);
        if (!value || !ts.isObjectLiteralExpression(value)) return null;
        entries.push(value);
      }
    }
    return entries;
  }
  function isStableReceiver(input: ts.Expression): boolean {
    const node = unwrapExpression(input);
    if (!node) return false;
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return true;
    if (ts.isIdentifier(node)) {
      const owner = declaration(node);
      return Boolean(
        owner &&
        (ts.isParameter(owner) ||
          (ts.isVariableDeclaration(owner) &&
            ts.isVariableDeclarationList(owner.parent) &&
            owner.parent.flags & ts.NodeFlags.Const)),
      );
    }
    return (
      ts.isElementAccessExpression(node) &&
      isStableReceiver(node.expression) &&
      Boolean(node.argumentExpression && isStableReceiver(node.argumentExpression))
    );
  }
  function isSideEffectFree(input: ts.Expression): boolean {
    const node = unwrapExpression(input);
    if (!node) return false;
    if (
      ts.isIdentifier(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isNumericLiteral(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword
    )
      return true;
    if (getProblemCategory(node.getSourceFile(), node)) return true;
    if (ts.isConditionalExpression(node))
      return (
        isSideEffectFree(node.condition) &&
        isSideEffectFree(node.whenTrue) &&
        isSideEffectFree(node.whenFalse)
      );
    if (ts.isPropertyAccessExpression(node) && isStableReceiver(node.expression)) {
      const objects = metadataObjects(node.expression, new Map());
      return Boolean(
        objects?.length &&
        objects.every((object) => {
          if (!object.properties.every(ts.isPropertyAssignment)) return false;
          const members = object.properties.filter(
            (property) =>
              ts.isPropertyAssignment(property) &&
              getPropertyName(property.name) === node.name.text,
          );
          const member = members[0];
          return (
            members.length === 1 &&
            member &&
            ts.isPropertyAssignment(member) &&
            isSideEffectFree(member.initializer)
          );
        }),
      );
    }
    return false;
  }
  function codeCategoryPairs(
    code: ts.Expression | undefined,
    category: ts.Expression | undefined,
    bindings: Bindings,
  ): { pairs: readonly [string, string][]; projection: boolean } | null {
    if (!code || !category) return null;
    if (
      ts.isConditionalExpression(code) &&
      ts.isConditionalExpression(category) &&
      ts.isIdentifier(code.condition) &&
      ts.isIdentifier(category.condition) &&
      isSideEffectFree(code) &&
      isSideEffectFree(category) &&
      declaration(code.condition) !== undefined &&
      declaration(code.condition) === declaration(category.condition)
    ) {
      const left = codeCategoryPairs(code.whenTrue, category.whenTrue, bindings);
      const right = codeCategoryPairs(code.whenFalse, category.whenFalse, bindings);
      return left && right ? { pairs: [...left.pairs, ...right.pairs], projection: true } : null;
    }
    if (
      ts.isPropertyAccessExpression(code) &&
      ts.isPropertyAccessExpression(category) &&
      isStableReceiver(code.expression) &&
      isStableReceiver(category.expression) &&
      code.name.text === "code" &&
      category.name.text === "category" &&
      code.expression.getSourceFile() === category.expression.getSourceFile() &&
      code.expression.getText() === category.expression.getText()
    ) {
      const objects = metadataObjects(code.expression, bindings);
      if (objects) {
        const pairs: [string, string][] = [];
        for (const object of objects) {
          const codeField = object.properties.find(
            (property) =>
              ts.isPropertyAssignment(property) && getPropertyName(property.name) === "code",
          );
          const categoryField = object.properties.find(
            (property) =>
              ts.isPropertyAssignment(property) && getPropertyName(property.name) === "category",
          );
          if (
            !codeField ||
            !categoryField ||
            !ts.isPropertyAssignment(codeField) ||
            !ts.isPropertyAssignment(categoryField)
          )
            return null;
          if (
            !isSideEffectFree(codeField.initializer) ||
            !isSideEffectFree(categoryField.initializer)
          )
            return null;
          const entry = codeCategoryPairs(
            codeField.initializer,
            categoryField.initializer,
            bindings,
          );
          if (!entry) return null;
          pairs.push(...entry.pairs);
        }
        return { pairs, projection: false };
      }
    }
    const codes = values(code, bindings),
      categories = values(category, bindings);
    return codes && categories
      ? {
          pairs: codes.flatMap((value) =>
            categories.map((categoryValue) => [value, categoryValue] as [string, string]),
          ),
          projection: false,
        }
      : null;
  }
  function contract(
    node: ProblemClassNode,
    bindings: Bindings = new Map(),
    seen = new Set<ts.Node>(),
  ): {
    codes: string[] | null;
    categories: string[] | null;
    dynamicCode: boolean;
    owner: ProblemClassNode;
    codeExpression: ts.Expression | undefined;
    categoryExpression: ts.Expression | undefined;
    bindings: Bindings;
  } | null {
    if (seen.has(node)) return null;
    const next = new Set(seen).add(node);
    const constructor = node.members.find(
      (member): member is ts.ConstructorDeclaration =>
        ts.isConstructorDeclaration(member) && Boolean(member.body),
    );
    let call: ts.CallExpression | undefined;
    function find(child: ts.Node): void {
      if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.SuperKeyword)
        call = child;
      else ts.forEachChild(child, find);
    }
    if (constructor) find(constructor);
    const parent = parentClass(node);
    let inherited: ReturnType<typeof contract> = null;
    if (parent === "Problem" && call) {
      inherited = {
        owner: node,
        codeExpression: call.arguments[0],
        categoryExpression: call.arguments[1],
        bindings,
        codes: values(call.arguments[0], bindings),
        categories: values(call.arguments[1], bindings),
        dynamicCode: runtimeCodeParameter(call.arguments[0], bindings),
      };
    } else if (parent && parent !== "Problem") {
      const bound = new Map(bindings);
      const parameters =
        parent.members.find(
          (member): member is ts.ConstructorDeclaration =>
            ts.isConstructorDeclaration(member) && Boolean(member.body),
        )?.parameters ?? [];
      for (const [index, parameter] of parameters.entries()) {
        const argument = call?.arguments[index];
        if (argument) bound.set(parameter, argument);
      }
      inherited = contract(parent, bound, next);
    }
    const fields = node.members.filter(ts.isPropertyDeclaration);
    const code = fields.find((field) => getPropertyName(field.name) === "code")?.initializer;
    const category = fields.find(
      (field) => getPropertyName(field.name) === "category",
    )?.initializer;
    return {
      owner: code ? node : (inherited?.owner ?? node),
      codeExpression: code ?? inherited?.codeExpression,
      categoryExpression: category ?? inherited?.categoryExpression,
      bindings: inherited?.bindings ?? bindings,
      codes: code ? values(code, bindings) : (inherited?.codes ?? null),
      categories: category ? values(category, bindings) : (inherited?.categories ?? null),
      dynamicCode: !code && Boolean(inherited?.dynamicCode),
    };
  }
  for (const file of files) {
    const parsedSource = program.getSourceFile(file);
    if (!parsedSource) continue;
    const source: ts.SourceFile = parsedSource;
    function visit(node: ts.Node): void {
      if (
        (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
        isProblem(node) &&
        !ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword)
      ) {
        const relativeFile = toPosixPath(relative(rootDir, file));
        const constants = collectStringConstants(rootDir, source);
        const fields = getProblemClassFields(source, node, constants);
        const constructor = node.members.find(
          (member): member is ts.ConstructorDeclaration =>
            ts.isConstructorDeclaration(member) && Boolean(member.body),
        );
        const directSuper = constructor?.body?.statements.find(
          (statement) =>
            ts.isExpressionStatement(statement) &&
            ts.isCallExpression(statement.expression) &&
            statement.expression.expression.kind === ts.SyntaxKind.SuperKeyword,
        );
        const covered = Boolean(
          fields ||
          (directSuper &&
            ts.isExpressionStatement(directSuper) &&
            ts.isCallExpression(directSuper.expression) &&
            getProblemConstructorCall(source, directSuper.expression, constants)),
        );
        if (!covered) {
          referencedMetadata.clear();
          const resolved = contract(node);
          if (
            resolved?.codes?.length &&
            resolved.categories?.length &&
            resolved.categories.every((category) => category in ProblemCategory)
          ) {
            const association = codeCategoryPairs(
              resolved.codeExpression,
              resolved.categoryExpression,
              resolved.bindings,
            );
            for (const code of new Set(resolved.codes)) {
              const categories = [
                ...new Set(
                  association
                    ? association.pairs
                        .filter(([candidateCode]) => candidateCode === code)
                        .map(([, category]) => category)
                    : resolved.categories,
                ),
              ].sort() as ProblemCategory[];
              const accounted = existing.some((candidate) => {
                if (
                  candidate.code !== code ||
                  !candidate.category ||
                  categories.length !== 1 ||
                  categories[0] !== candidate.category
                )
                  return false;
                if (
                  candidate.kind === "problem-metadata" &&
                  [...referencedMetadata].some((metadata) => {
                    const location = metadata
                      .getSourceFile()
                      .getLineAndCharacterOfPosition(metadata.getStart());
                    return (
                      candidate.file ===
                        toPosixPath(relative(rootDir, metadata.getSourceFile().fileName)) &&
                      candidate.line === location.line + 1 &&
                      candidate.column === location.character + 1
                    );
                  })
                )
                  return true;
                if (
                  candidate.kind === "problem-metadata" &&
                  candidate.file === relativeFile &&
                  association?.projection
                )
                  return true;
                if (resolved.owner === node || categories.length !== 1) return false;
                const ownerSource = resolved.owner.getSourceFile();
                const start =
                  ownerSource.getLineAndCharacterOfPosition(resolved.owner.getStart()).line + 1;
                const end = ownerSource.getLineAndCharacterOfPosition(resolved.owner.end).line + 1;
                return (
                  candidate.file === toPosixPath(relative(rootDir, ownerSource.fileName)) &&
                  candidate.line >= start &&
                  candidate.line <= end
                );
              });
              if (accounted) continue;
              result.push(
                createCandidate(rootDir, source, node, {
                  code,
                  category: categories.length === 1 ? (categories[0] ?? null) : null,
                  ...(categories.length > 1
                    ? {
                        categoryPolicy: {
                          kind: "runtime-dependent",
                          possibleCategories: categories,
                          possibleStatuses: [...new Set(categories.map(toHttpStatus))].sort(
                            (a, b) => a - b,
                          ),
                        },
                      }
                    : {}),
                  kind: "problem-class",
                }),
              );
            }
          } else if (!resolved?.codes?.length && resolved?.dynamicCode) {
            const candidate = createCandidate(rootDir, source, node, {
              code: "",
              category: null,
              kind: "problem-class",
            });
            dynamicCodeFactories.push({
              className: node.name?.text ?? "<anonymous>",
              source: {
                file: candidate.file,
                line: candidate.line,
                column: candidate.column,
                kind: candidate.kind,
              },
              reason:
                "The constructor derives its code from a runtime parameter; existing factory call-site discovery remains unchanged.",
            });
          } else {
            const position = source.getLineAndCharacterOfPosition(node.getStart(source));
            diagnostics.push(
              `problem-class-unaccounted at ${relativeFile}:${position.line + 1}:${position.character + 1}: ${node.name?.text ?? "<anonymous>"} has no registry entry or dynamic code parameter.`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  if (diagnostics.length) throw new ProblemRegistryValidationProblem(diagnostics);
  return result;
}

function getProblemDiscoveryKey(
  candidate: Pick<ProblemCodeDiscoveryCandidate, "category" | "code">,
): string {
  return `${candidate.code}\0${candidate.category}`;
}

export function createProblemCodeRegistry(
  discoveries: readonly ProblemCodeDiscovery[],
  statusPolicies: Readonly<Record<string, ProblemStatusPolicy>> = {},
): ProblemCodeRegistry {
  const errors: string[] = [];
  const discoveriesByCode = new Map<string, ProblemCodeDiscovery[]>();

  for (const discovery of discoveries) {
    const existing = discoveriesByCode.get(discovery.code) ?? [];
    discoveriesByCode.set(discovery.code, [...existing, discovery]);
  }

  const problems: ProblemCodeRegistryEntry[] = [];

  for (const code of Object.keys(statusPolicies).sort()) {
    if (!discoveriesByCode.has(code)) {
      errors.push(`Status policy references unknown Problem code '${code}'.`);
    }
  }

  for (const [code, codeDiscoveries] of discoveriesByCode) {
    const categories = new Set(codeDiscoveries.map((discovery) => discovery.category));
    const sources = codeDiscoveries.flatMap((discovery) => discovery.sources).sort(compareSources);

    if (categories.size !== 1) {
      errors.push(
        `Problem code '${code}' has multiple categories: ${[...categories].sort().join(", ")}.`,
      );
      continue;
    }

    const [category] = categories;

    const categoryPolicy = codeDiscoveries[0]?.categoryPolicy;

    if (!category && !categoryPolicy) {
      errors.push(`Problem code '${code}' did not resolve to a category.`);
      continue;
    }

    if (sources.length > 1) {
      errors.push(
        `Problem code '${code}' is declared ${sources.length} times: ${sources.map(formatSource).join(", ")}.`,
      );
      continue;
    }

    problems.push({
      code,
      category,
      status: category ? toHttpStatus(category) : null,
      ...(categoryPolicy ? { categoryPolicy } : {}),
      ...(statusPolicies[code] ? { statusPolicy: statusPolicies[code] } : {}),
      title: category ? toTitle(category) : null,
      cookbookPath: `/reference/problem-recovery-cookbook/#${slugifyProblemCode(code)}`,
      recovery:
        recoveryMetadataByCode[code] ??
        recoveryMetadataByCategory[category ?? ProblemCategory.InternalServerError],
      lifecycle: createActiveProblemLifecycle(),
      sources,
    });
  }

  const registry = {
    version: "croco.problem-code-registry.v1",
    problemCount: problems.length,
    problems: problems.sort((left, right) => compareStrings(left.code, right.code)),
  } as const satisfies ProblemCodeRegistry;

  errors.push(...getProblemCodeRegistryValidationErrors(registry));

  if (errors.length > 0) {
    throw new ProblemRegistryValidationProblem(errors);
  }

  return registry;
}

export function createProblemRegistryArtifacts(
  registry: ProblemCodeRegistry,
): ReadonlyMap<string, string> {
  return new Map([
    [registryPath, `${JSON.stringify(registry, null, 2)}\n`],
    [cookbookPath, formatProblemRecoveryCookbook(registry)],
    [generatedRegistrySourcePath, formatGeneratedProblemRegistrySource(registry)],
  ]);
}

export function formatProblemRegistryArtifacts(
  artifacts: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const tempRoot = mkdtempSync(join(tmpdir(), "croco-problem-registry-format-"));

  try {
    const tempFiles: string[] = [];

    for (const [relativePath, content] of artifacts) {
      const tempFile = join(tempRoot, relativePath);
      mkdirSync(dirname(tempFile), { recursive: true });
      writeFileSync(tempFile, content);
      tempFiles.push(tempFile);
    }

    const result = spawnSync("pnpm", ["exec", "oxfmt", "--write", ...tempFiles], {
      cwd: repoRootDir,
      encoding: "utf-8",
    });

    if (result.status !== 0) {
      throw new Error(
        [
          "Failed to format generated Problem registry artifacts with oxfmt.",
          result.stdout.trim(),
          result.stderr.trim(),
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    return new Map(
      [...artifacts.keys()].map((relativePath) => [
        relativePath,
        readFileSync(join(tempRoot, relativePath), "utf-8"),
      ]),
    );
  } finally {
    rmSync(tempRoot, { force: true, recursive: true });
  }
}

function syncProblemRegistryArtifacts(
  rootDir: string,
  artifacts: ReadonlyMap<string, string>,
  mode: ProblemRegistryMode,
): readonly string[] {
  const diagnostics: string[] = [];

  for (const [relativePath, content] of artifacts) {
    const absolutePath = join(rootDir, relativePath);

    if (mode === "write") {
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, content);
      continue;
    }

    if (!existsSync(absolutePath)) {
      diagnostics.push(`${relativePath} is missing; run pnpm problem-registry:write.`);
      continue;
    }

    const current = readFileSync(absolutePath, "utf-8");

    if (current !== content) {
      diagnostics.push(`${relativePath} drift detected; run pnpm problem-registry:write.`);
    }
  }

  return diagnostics;
}

function readExistingProblemCodeRegistry(rootDir: string): ProblemCodeRegistry | null {
  const absolutePath = join(rootDir, registryPath);

  if (!existsSync(absolutePath)) {
    return null;
  }

  try {
    const value = JSON.parse(readFileSync(absolutePath, "utf-8")) as unknown;

    return isProblemCodeRegistryLike(value) ? value : null;
  } catch {
    return null;
  }
}

function readBaseProblemCodeRegistry(
  rootDir: string,
  options: ProblemRegistryRunOptions,
): ProblemCodeRegistry | null {
  if ("baseRegistry" in options) {
    return options.baseRegistry ?? null;
  }

  const baseRef = options.baseRef ?? getDefaultProblemRegistryBaseRef(rootDir);

  if (!baseRef) {
    return null;
  }

  const content = readGitFile(rootDir, baseRef, registryPath);

  if (!content) {
    return null;
  }

  try {
    const value = JSON.parse(content) as unknown;

    return isProblemCodeRegistryLike(value) ? value : null;
  } catch {
    return null;
  }
}

function getDefaultProblemRegistryBaseRef(rootDir: string): string | null {
  const candidates = env.GITHUB_BASE_REF
    ? [`origin/${env.GITHUB_BASE_REF}`]
    : ["origin/trunk", "trunk"];

  return candidates.find((candidate) => isGitCommitRef(rootDir, candidate)) ?? null;
}

function isGitCommitRef(rootDir: string, ref: string): boolean {
  const result = spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: rootDir,
    encoding: "utf-8",
  });

  return result.status === 0;
}

function readGitFile(rootDir: string, ref: string, path: string): string | null {
  const result = spawnSync("git", ["show", `${ref}:${toPosixPath(path)}`], {
    cwd: rootDir,
    encoding: "utf-8",
  });

  return result.status === 0 ? result.stdout : null;
}

function isProblemCodeRegistryLike(value: unknown): value is ProblemCodeRegistry {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { readonly version?: unknown }).version === "croco.problem-code-registry.v1" &&
    Array.isArray((value as { readonly problems?: unknown }).problems)
  );
}

function mergeProblemRegistryBaselines(
  ...registries: readonly (ProblemCodeRegistry | null)[]
): ProblemCodeRegistry | null {
  const problemsByCode = new Map<string, ProblemCodeRegistryEntry>();
  const [firstRegistry] = registries.filter((registry): registry is ProblemCodeRegistry =>
    Boolean(registry),
  );

  if (!firstRegistry) {
    return null;
  }

  for (const registry of registries) {
    for (const problem of registry?.problems ?? []) {
      problemsByCode.set(problem.code, problem);
    }
  }

  const problems = [...problemsByCode.values()].sort((left, right) =>
    compareStrings(left.code, right.code),
  );

  return {
    ...firstRegistry,
    problemCount: problems.length,
    problems,
  };
}

function mergeDeprecatedProblemEntries(
  generatedRegistry: ProblemCodeRegistry,
  existingRegistry: ProblemCodeRegistry | null,
): ProblemCodeRegistry {
  if (!existingRegistry) {
    return generatedRegistry;
  }

  const generatedByCode = new Map(
    generatedRegistry.problems.map((problem) => [problem.code, problem]),
  );
  const mergedByCode = new Map(generatedByCode);

  for (const existingProblem of existingRegistry.problems) {
    if (getProblemLifecycleStatus(existingProblem) !== "deprecated") {
      continue;
    }

    const generatedProblem = generatedByCode.get(existingProblem.code);
    const deprecatedLifecycle = getProblemLifecycle(existingProblem);

    mergedByCode.set(
      existingProblem.code,
      generatedProblem
        ? { ...generatedProblem, lifecycle: deprecatedLifecycle }
        : {
            ...existingProblem,
            lifecycle: deprecatedLifecycle,
            sources: [],
          },
    );
  }

  const problems = [...mergedByCode.values()].sort((left, right) =>
    compareStrings(left.code, right.code),
  );

  return {
    ...generatedRegistry,
    problemCount: problems.length,
    problems,
  };
}

function getRegistryImplementationDiagnostics(
  baselineRegistry: ProblemCodeRegistry | null,
  registry: ProblemCodeRegistry,
): readonly string[] {
  if (!baselineRegistry) {
    return [];
  }

  const registryByCode = new Map(registry.problems.map((problem) => [problem.code, problem]));
  const diagnostics: string[] = [];

  for (const baselineProblem of baselineRegistry.problems) {
    const registryProblem = registryByCode.get(baselineProblem.code);

    if (
      getProblemLifecycleStatus(baselineProblem) === "deprecated" ||
      (registryProblem &&
        (registryProblem.sources.length > 0 ||
          getProblemLifecycleStatus(registryProblem) === "deprecated"))
    ) {
      continue;
    }

    diagnostics.push(
      `Problem code '${baselineProblem.code}' is registered but has no corresponding implementation; mark it deprecated with migration metadata before removing the source.`,
    );
  }

  return diagnostics;
}

function getProblemContractChangeDiagnostics(
  rootDir: string,
  existingRegistry: ProblemCodeRegistry | null,
  currentRegistry: ProblemCodeRegistry,
): readonly string[] {
  if (!existingRegistry) {
    return [];
  }

  const generatedByCode = new Map(
    currentRegistry.problems.map((problem) => [problem.code, problem]),
  );
  const diagnostics: string[] = [];

  for (const existingProblem of existingRegistry.problems) {
    const generatedProblem = generatedByCode.get(existingProblem.code);

    if (!generatedProblem) {
      continue;
    }

    const existingRetryability = existingProblem.recovery.retryability;
    const generatedRetryability = generatedProblem.recovery.retryability;
    const changedFields = [
      existingProblem.category === generatedProblem.category
        ? null
        : `category ${existingProblem.category} -> ${generatedProblem.category}`,
      existingProblem.status === generatedProblem.status
        ? null
        : `status ${existingProblem.status} -> ${generatedProblem.status}`,
      formatOptionalContractFieldChange(
        "statusPolicy",
        formatProblemStatusPolicy(existingProblem.statusPolicy),
        formatProblemStatusPolicy(generatedProblem.statusPolicy),
      ),
      existingRetryability === generatedRetryability
        ? null
        : `retryability ${existingRetryability} -> ${generatedRetryability}`,
      ...getProblemLifecycleChangeFields(existingProblem, generatedProblem),
    ].filter((field): field is string => field !== null);

    if (
      changedFields.length === 0 ||
      hasProblemContractChangeEvidence(rootDir, existingProblem.code)
    ) {
      continue;
    }

    diagnostics.push(
      `Problem code '${existingProblem.code}' changed ${changedFields.join(", ")} without an explicit changeset or migration note mentioning that code.`,
    );
  }

  return diagnostics;
}

function getProblemLifecycleChangeFields(
  existingProblem: ProblemCodeRegistryEntry,
  generatedProblem: ProblemCodeRegistryEntry,
): readonly string[] {
  const existingLifecycle = getProblemLifecycle(existingProblem);
  const generatedLifecycle = getProblemLifecycle(generatedProblem);
  const existingDeprecation = existingLifecycle.deprecation;
  const generatedDeprecation = generatedLifecycle.deprecation;

  return [
    existingLifecycle.status === generatedLifecycle.status
      ? null
      : `lifecycle ${existingLifecycle.status} -> ${generatedLifecycle.status}`,
    formatOptionalContractFieldChange(
      "deprecation.reason",
      existingDeprecation?.reason,
      generatedDeprecation?.reason,
    ),
    formatOptionalContractFieldChange(
      "deprecation.migrationNote",
      existingDeprecation?.migrationNote,
      generatedDeprecation?.migrationNote,
    ),
    formatOptionalContractFieldChange(
      "deprecation.replacementCode",
      existingDeprecation?.replacementCode,
      generatedDeprecation?.replacementCode,
    ),
    formatOptionalContractFieldChange(
      "deprecation.noReplacementReason",
      existingDeprecation?.noReplacementReason,
      generatedDeprecation?.noReplacementReason,
    ),
    formatOptionalContractFieldChange(
      "deprecation.since",
      existingDeprecation?.since,
      generatedDeprecation?.since,
    ),
  ].filter((field): field is string => field !== null);
}

function formatOptionalContractFieldChange(
  field: string,
  existingValue: string | undefined,
  generatedValue: string | undefined,
): string | null {
  if ((existingValue ?? "") === (generatedValue ?? "")) {
    return null;
  }

  return `${field} ${formatOptionalContractValue(existingValue)} -> ${formatOptionalContractValue(generatedValue)}`;
}

function formatOptionalContractValue(value: string | undefined): string {
  return value ? value : "(none)";
}

function hasProblemContractChangeEvidence(rootDir: string, code: string): boolean {
  return getProblemContractEvidencePaths(rootDir).some((relativePath) => {
    const absolutePath = join(rootDir, relativePath);

    return existsSync(absolutePath) && readFileSync(absolutePath, "utf-8").includes(code);
  });
}

function getProblemContractEvidencePaths(rootDir: string): readonly string[] {
  const paths = [join("docs", "release", "problem-code-migrations.md")];
  const changesetDir = join(rootDir, ".changeset");

  if (!existsSync(changesetDir)) {
    return paths;
  }

  for (const entry of readdirSync(changesetDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === "README.md") {
      continue;
    }

    paths.push(join(".changeset", entry.name));
  }

  return paths.sort();
}

function getProblemRedactionDiagnostics(rootDir: string): readonly string[] {
  return getSourceFiles(rootDir).flatMap((file) =>
    getProblemRedactionDiagnosticsForFile(rootDir, file),
  );
}

function getProblemCauseDiagnostics(rootDir: string): readonly string[] {
  const violations = getSourceFiles(rootDir).flatMap((file) => {
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(file, "utf-8"),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const found: {
      entry: Pick<ProblemCauseAllowlistEntry, "file" | "className" | "parameter">;
      diagnostic: string;
    }[] = [];

    function visit(node: ts.Node): void {
      if (
        (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
        node.name &&
        isProblemSubclass(node)
      ) {
        const constructor = node.members.find(
          (member): member is ts.ConstructorDeclaration =>
            ts.isConstructorDeclaration(member) && member.body !== undefined,
        );
        if (constructor) {
          const superCalls: ts.CallExpression[] = [];
          const aliases = new Map<string, ts.Expression>();
          const aliasBindings = new Map<string, ts.Symbol | string>();
          const objectIds = new Map<ts.Symbol | string, ReadonlySet<number>>();
          const mutatedBindings = new Set<ts.Symbol | string>();
          let nextObjectId = 0;
          function getObjectIds(identifier: ts.Identifier): ReadonlySet<number> {
            const key = getLocalBindingKey(identifier);
            const existing = objectIds.get(key);
            if (existing !== undefined) {
              return existing;
            }
            const ids = new Set([++nextObjectId]);
            objectIds.set(key, ids);
            return ids;
          }
          function markObjectMutation(identifier: ts.Identifier): void {
            const ids = getObjectIds(identifier);
            for (const [alias, aliasIds] of objectIds) {
              if ([...ids].some((id) => aliasIds.has(id))) {
                mutatedBindings.add(alias);
              }
            }
          }
          function isConditionalRebinding(node: ts.Node): boolean {
            let parent = node.parent;
            while (parent && !ts.isConstructorDeclaration(parent)) {
              if (
                ts.isFunctionLike(parent) ||
                ts.isIfStatement(parent) ||
                ts.isConditionalExpression(parent) ||
                ts.isSwitchStatement(parent) ||
                ts.isForStatement(parent) ||
                ts.isForInStatement(parent) ||
                ts.isForOfStatement(parent) ||
                ts.isWhileStatement(parent) ||
                ts.isDoStatement(parent) ||
                ts.isTryStatement(parent) ||
                (ts.isBinaryExpression(parent) &&
                  (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
                    parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
                    parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
              ) {
                return true;
              }
              parent = parent.parent;
            }
            return false;
          }
          function collectSuperCalls(child: ts.Node): void {
            if (ts.isClassDeclaration(child) || ts.isClassExpression(child)) {
              return;
            }
            if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name)) {
              const source = unwrapExpression(child.initializer);
              objectIds.set(
                getLocalBindingKey(child.name),
                source && ts.isIdentifier(source)
                  ? getObjectIds(source)
                  : new Set([++nextObjectId]),
              );
            }
            if (
              ts.isBinaryExpression(child) &&
              child.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
              child.operatorToken.kind <= ts.SyntaxKind.LastAssignment
            ) {
              forEachAssignedBinding(child.left, (target, mutatesObject) => {
                mutatedBindings.add(getLocalBindingKey(target));
                if (mutatesObject) markObjectMutation(target);
              });
              const mutatesObject =
                ts.isPropertyAccessExpression(child.left) ||
                ts.isElementAccessExpression(child.left);
              const target = mutatesObject ? unwrapExpression(child.left.expression) : child.left;
              if (target && ts.isIdentifier(target)) {
                if (!mutatesObject) {
                  const source = unwrapExpression(child.right);
                  const isLogicalAssignment =
                    child.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
                    child.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
                    child.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken;
                  const updatedIds =
                    (child.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
                      isLogicalAssignment) &&
                    source &&
                    ts.isIdentifier(source)
                      ? getObjectIds(source)
                      : new Set([++nextObjectId]);
                  objectIds.set(
                    getLocalBindingKey(target),
                    isLogicalAssignment || isConditionalRebinding(child)
                      ? new Set([...getObjectIds(target), ...updatedIds])
                      : updatedIds,
                  );
                }
              }
            }
            if (
              (ts.isForOfStatement(child) || ts.isForInStatement(child)) &&
              !ts.isVariableDeclarationList(child.initializer)
            ) {
              forEachAssignedBinding(child.initializer, (target, mutatesObject) => {
                mutatedBindings.add(getLocalBindingKey(target));
                if (mutatesObject) markObjectMutation(target);
              });
            }
            if (ts.isDeleteExpression(child)) {
              const target = child.expression;
              const object =
                ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)
                  ? unwrapExpression(target.expression)
                  : undefined;
              if (object && ts.isIdentifier(object)) {
                markObjectMutation(object);
              }
            }
            if (
              ts.isCallExpression(child) &&
              child.expression.kind === ts.SyntaxKind.SuperKeyword
            ) {
              superCalls.push(child);
            }
            ts.forEachChild(child, collectSuperCalls);
          }
          for (const parameter of constructor.parameters) {
            if (parameter.initializer) collectSuperCalls(parameter.initializer);
          }
          for (const statement of constructor.body?.statements ?? []) {
            if (ts.isVariableStatement(statement)) {
              for (const declaration of statement.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name) && declaration.initializer) {
                  if ((statement.declarationList.flags & ts.NodeFlags.Const) !== 0) {
                    aliases.set(declaration.name.text, declaration.initializer);
                    aliasBindings.set(declaration.name.text, getLocalBindingKey(declaration.name));
                  }
                }
              }
            }
            collectSuperCalls(statement);
          }
          for (const [name, binding] of aliasBindings) {
            if (mutatedBindings.has(binding)) aliases.delete(name);
          }

          if (superCalls.length === 0) {
            return;
          }
          for (const parameter of constructor.parameters) {
            if (!ts.isIdentifier(parameter.name) || !parameter.type) {
              continue;
            }
            const kind = getErrorParameterKind(parameter);
            if (!kind) {
              continue;
            }
            const parameterName = parameter.name.text;
            if (
              superCalls.every((call) =>
                forwardsProblemCause(
                  call.arguments[3],
                  parameterName,
                  kind,
                  aliases,
                  false,
                  new Set(),
                  !mutatedBindings.has(getLocalBindingKey(parameter.name)),
                ),
              )
            ) {
              continue;
            }
            const location = sourceFile.getLineAndCharacterOfPosition(
              parameter.getStart(sourceFile),
            );
            const relativeFile = toPosixPath(relative(rootDir, file));
            found.push({
              entry: {
                file: relativeFile,
                className: node.name.text,
                parameter: parameter.name.text,
              },
              diagnostic: `problem-cause-not-forwarded at ${relativeFile}:${location.line + 1}:${location.character + 1}: ${node.name.text} must forward '${parameter.name.text}' through super() options.cause.`,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
    return found;
  });
  const { entries, diagnostics } = readProblemCauseAllowlist(rootDir);
  const used = new Set<ProblemCauseAllowlistEntry>();

  for (const violation of violations) {
    const allowed = entries.find(
      (entry) =>
        entry.file === violation.entry.file &&
        entry.className === violation.entry.className &&
        entry.parameter === violation.entry.parameter,
    );
    if (allowed) {
      used.add(allowed);
    } else {
      diagnostics.push(violation.diagnostic);
    }
  }

  for (const entry of entries) {
    if (!used.has(entry)) {
      diagnostics.push(
        `${PROBLEM_CAUSE_ALLOWLIST_PATH}: unused exception for ${entry.file} ${entry.className}.${entry.parameter}.`,
      );
    }
  }

  return diagnostics;
}

const localBindingCheckers = new WeakMap<ts.SourceFile, ts.TypeChecker>();

function getLocalBindingKey(identifier: ts.Identifier): ts.Symbol | string {
  const source = identifier.getSourceFile();
  let checker = localBindingCheckers.get(source);
  if (!checker) {
    // Local binding identity needs neither dependency resolution nor standard libraries.
    const options: ts.CompilerOptions = { noResolve: true, noLib: true };
    const host = ts.createCompilerHost(options);
    host.getSourceFile = (path) => (path === source.fileName ? source : undefined);
    checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
    localBindingCheckers.set(source, checker);
  }
  if (
    ts.isShorthandPropertyAssignment(identifier.parent) &&
    identifier.parent.name === identifier
  ) {
    return checker.getShorthandAssignmentValueSymbol(identifier.parent) ?? identifier.text;
  }
  return checker.getSymbolAtLocation(identifier) ?? identifier.text;
}

function forEachAssignedBinding(
  target: ts.Expression,
  visit: (target: ts.Identifier, mutatesObject: boolean) => void,
): void {
  const value = unwrapExpression(target);
  if (!value) return;
  if (ts.isIdentifier(value)) {
    visit(value, false);
  } else if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
    let receiver = unwrapExpression(value.expression);
    while (
      receiver &&
      (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
    ) {
      receiver = unwrapExpression(receiver.expression);
    }
    if (receiver && ts.isIdentifier(receiver)) visit(receiver, true);
  } else if (ts.isArrayLiteralExpression(value)) {
    for (const entry of value.elements) forEachAssignedBinding(entry, visit);
  } else if (ts.isObjectLiteralExpression(value)) {
    for (const property of value.properties) {
      if (ts.isPropertyAssignment(property)) forEachAssignedBinding(property.initializer, visit);
      else if (ts.isShorthandPropertyAssignment(property)) visit(property.name, false);
      else if (ts.isSpreadAssignment(property)) forEachAssignedBinding(property.expression, visit);
    }
  } else if (ts.isSpreadElement(value)) {
    forEachAssignedBinding(value.expression, visit);
  } else if (
    ts.isBinaryExpression(value) &&
    value.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    forEachAssignedBinding(value.left, visit);
  }
}

function isProblemSubclass(node: ts.ClassDeclaration | ts.ClassExpression): boolean {
  return (
    node.heritageClauses?.some(
      (clause) =>
        clause.token === ts.SyntaxKind.ExtendsKeyword &&
        clause.types.some((type) =>
          getExpressionTerminalName(type.expression)?.endsWith("Problem"),
        ),
    ) ?? false
  );
}

function getErrorParameterKind(parameter: ts.ParameterDeclaration): "error" | "mixed" | null {
  const type = parameter.type;
  if (!type) {
    return null;
  }
  const isError = (node: ts.TypeNode): boolean =>
    ts.isTypeReferenceNode(node) &&
    ts.isIdentifier(node.typeName) &&
    node.typeName.text === "Error";

  if (isError(type)) {
    return "error";
  }
  if (ts.isUnionTypeNode(type) && type.types.some(isError)) {
    return type.types.every(
      (member) =>
        isError(member) ||
        member.kind === ts.SyntaxKind.UndefinedKeyword ||
        member.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isLiteralTypeNode(member) && member.literal.kind === ts.SyntaxKind.NullKeyword),
    )
      ? "error"
      : "mixed";
  }
  return type.kind === ts.SyntaxKind.UnknownKeyword &&
    /^(?:error|cause|lastError|originalError)$/iu.test(parameter.name.getText())
    ? "mixed"
    : null;
}

function forwardsProblemCause(
  expression: ts.Expression | undefined,
  parameter: string,
  kind: "error" | "mixed",
  aliases: ReadonlyMap<string, ts.Expression>,
  guarded = false,
  visited = new Set<string>(),
  inputUnchanged = true,
): boolean {
  if (!expression) {
    return false;
  }
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  ) {
    return forwardsProblemCause(
      expression.expression,
      parameter,
      kind,
      aliases,
      guarded,
      visited,
      inputUnchanged,
    );
  }
  if (
    ts.isIdentifier(expression) &&
    aliases.has(expression.text) &&
    !visited.has(expression.text)
  ) {
    visited.add(expression.text);
    return forwardsProblemCause(
      aliases.get(expression.text),
      parameter,
      kind,
      aliases,
      guarded,
      visited,
      inputUnchanged,
    );
  }
  if (ts.isConditionalExpression(expression)) {
    const branch = getCauseConditionBranch(expression.condition, parameter);
    const trueForwarded = forwardsProblemCause(
      expression.whenTrue,
      parameter,
      kind,
      aliases,
      guarded || isErrorGuard(expression.condition, parameter),
      new Set(visited),
      inputUnchanged,
    );
    const falseForwarded = forwardsProblemCause(
      expression.whenFalse,
      parameter,
      kind,
      aliases,
      guarded,
      new Set(visited),
      inputUnchanged,
    );
    return branch === "true"
      ? trueForwarded
      : branch === "false"
        ? falseForwarded
        : trueForwarded && falseForwarded;
  }
  if (
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    return (
      getCauseConditionBranch(expression.left, parameter) === "true" &&
      forwardsProblemCause(
        expression.right,
        parameter,
        kind,
        aliases,
        guarded || isErrorGuard(expression.left, parameter),
        visited,
        inputUnchanged,
      )
    );
  }
  if (!ts.isObjectLiteralExpression(expression)) {
    return false;
  }

  let forwarded = false;
  for (const property of expression.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spreadForwarded = forwardsProblemCause(
        property.expression,
        parameter,
        kind,
        aliases,
        guarded,
        new Set(visited),
        inputUnchanged,
      );
      if (spreadForwarded) {
        forwarded = true;
      } else if (!isCauseFreeSpread(property.expression, aliases)) {
        forwarded = false;
      }
      continue;
    }
    if (ts.isShorthandPropertyAssignment(property)) {
      if (property.name.text === "cause") {
        forwarded = forwardsCauseValue(
          property.name,
          parameter,
          kind,
          aliases,
          guarded,
          new Set(visited),
          inputUnchanged,
        );
      }
      continue;
    }
    const propertyName = getStaticPropertyName(property.name);
    if (propertyName !== null && propertyName !== "cause") {
      continue;
    }
    if (!ts.isPropertyAssignment(property) || propertyName === null) {
      forwarded = false;
      continue;
    }
    forwarded = forwardsCauseValue(
      property.initializer,
      parameter,
      kind,
      aliases,
      guarded,
      new Set(visited),
      inputUnchanged,
    );
  }
  return forwarded;
}

function isCauseFreeSpread(
  expression: ts.Expression,
  aliases: ReadonlyMap<string, ts.Expression>,
  visited = new Set<string>(),
): boolean {
  if (ts.isIdentifier(expression)) {
    if (expression.text === "undefined") {
      return true;
    }
    const alias = aliases.get(expression.text);
    if (!alias || visited.has(expression.text)) {
      return false;
    }
    visited.add(expression.text);
    return isCauseFreeSpread(alias, aliases, visited);
  }
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  ) {
    return isCauseFreeSpread(expression.expression, aliases, visited);
  }
  if (ts.isConditionalExpression(expression)) {
    return (
      isCauseFreeSpread(expression.whenTrue, aliases, new Set(visited)) &&
      isCauseFreeSpread(expression.whenFalse, aliases, new Set(visited))
    );
  }
  if (
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    !aliases.has(expression.expression.text)
  ) {
    const helperName = expression.expression.text;
    return expression.getSourceFile().statements.some((statement) => {
      if (
        !ts.isFunctionDeclaration(statement) ||
        statement.name?.text !== helperName ||
        !statement.body ||
        statement.body.statements.length !== 1
      ) {
        return false;
      }
      const [returnStatement] = statement.body.statements;
      return (
        returnStatement &&
        ts.isReturnStatement(returnStatement) &&
        returnStatement.expression !== undefined &&
        isCauseFreeSpread(returnStatement.expression, new Map())
      );
    });
  }
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.every((property) => {
      if (ts.isSpreadAssignment(property)) {
        return isCauseFreeSpread(property.expression, aliases, new Set(visited));
      }
      const name = getStaticPropertyName(property.name);
      return name !== null && name !== "cause";
    });
  }
  return (
    expression.kind === ts.SyntaxKind.UndefinedKeyword ||
    expression.kind === ts.SyntaxKind.FalseKeyword
  );
}

function forwardsCauseValue(
  expression: ts.Expression,
  parameter: string,
  kind: "error" | "mixed",
  aliases: ReadonlyMap<string, ts.Expression>,
  guarded: boolean,
  visited: Set<string>,
  inputUnchanged = true,
): boolean {
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  ) {
    return forwardsCauseValue(
      expression.expression,
      parameter,
      kind,
      aliases,
      guarded,
      visited,
      inputUnchanged,
    );
  }
  // Provider boundaries retain a redacted Error message instead of upstream secrets.
  // Require an unchanged, unshadowed input; saved native aliases keep their existing handling.
  if (
    inputUnchanged &&
    (kind === "error" || guarded) &&
    ts.isNewExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "Error" &&
    expression.arguments?.length === 1
  ) {
    const message = expression.arguments[0];
    if (
      message &&
      ts.isCallExpression(message) &&
      ts.isIdentifier(message.expression) &&
      message.expression.text === "redactSensitiveValue" &&
      !aliases.has("redactSensitiveValue") &&
      message.arguments.length >= 1 &&
      ts.isPropertyAccessExpression(message.arguments[0]) &&
      ts.isIdentifier(message.arguments[0].expression) &&
      message.arguments[0].expression.text === parameter &&
      message.arguments[0].name.text === "message" &&
      hasVerifiedRedactionHelper(message, parameter)
    ) {
      return true;
    }
  }
  if (ts.isIdentifier(expression)) {
    if (expression.text === parameter) {
      return kind === "error" || guarded;
    }
    const alias = aliases.get(expression.text);
    if (alias && !visited.has(expression.text)) {
      visited.add(expression.text);
      return forwardsCauseValue(alias, parameter, kind, aliases, guarded, visited, inputUnchanged);
    }
    return false;
  }
  if (ts.isConditionalExpression(expression)) {
    const branch = getCauseConditionBranch(expression.condition, parameter);
    const trueForwarded = forwardsCauseValue(
      expression.whenTrue,
      parameter,
      kind,
      aliases,
      guarded || isErrorGuard(expression.condition, parameter),
      new Set(visited),
      inputUnchanged,
    );
    const falseForwarded = forwardsCauseValue(
      expression.whenFalse,
      parameter,
      kind,
      aliases,
      guarded,
      new Set(visited),
      inputUnchanged,
    );
    return branch === "true"
      ? trueForwarded
      : branch === "false"
        ? falseForwarded
        : trueForwarded && falseForwarded;
  }
  if (
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    return (
      getCauseConditionBranch(expression.left, parameter) === "true" &&
      forwardsCauseValue(
        expression.right,
        parameter,
        kind,
        aliases,
        guarded || isErrorGuard(expression.left, parameter),
        visited,
        inputUnchanged,
      )
    );
  }
  if (
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "toError" &&
    expression.arguments.length === 1 &&
    ts.isIdentifier(expression.arguments[0]) &&
    expression.arguments[0].text === parameter &&
    !aliases.has("toError")
  ) {
    return expression.getSourceFile().statements.some((statement) => {
      if (
        !ts.isFunctionDeclaration(statement) ||
        statement.name?.text !== "toError" ||
        !statement.body ||
        statement.parameters.length !== 1 ||
        !ts.isIdentifier(statement.parameters[0]?.name)
      ) {
        return false;
      }
      const input = statement.parameters[0].name.text;
      const [returnStatement] = statement.body.statements;
      return (
        statement.body.statements.length === 1 &&
        returnStatement &&
        ts.isReturnStatement(returnStatement) &&
        returnStatement.expression &&
        ts.isConditionalExpression(returnStatement.expression) &&
        isErrorGuard(returnStatement.expression.condition, input) &&
        ts.isIdentifier(returnStatement.expression.whenTrue) &&
        returnStatement.expression.whenTrue.text === input
      );
    });
  }
  return false;
}

function hasVerifiedRedactionHelper(call: ts.CallExpression, parameter: string): boolean {
  if (!ts.isIdentifier(call.expression)) return false;
  const callInput = unwrapExpression(call.arguments[0]);
  if (
    !callInput ||
    !ts.isPropertyAccessExpression(callInput) ||
    !ts.isIdentifier(callInput.expression)
  )
    return false;
  let owner: ts.Node | undefined = call.parent;
  while (owner && !ts.isConstructorDeclaration(owner)) owner = owner.parent;
  const declaredInput = owner?.parameters.find(
    (entry) => ts.isIdentifier(entry.name) && entry.name.text === parameter,
  );
  if (
    !declaredInput ||
    !ts.isIdentifier(declaredInput.name) ||
    getLocalBindingKey(callInput.expression) !== getLocalBindingKey(declaredInput.name)
  )
    return false;
  const isBoundedReplacement = (expression: ts.Expression): boolean => {
    const value = unwrapExpression(expression);
    if (!value) return false;
    if (ts.isConditionalExpression(value)) {
      return isBoundedReplacement(value.whenTrue) && isBoundedReplacement(value.whenFalse);
    }
    return (
      ts.isStringLiteral(value) ||
      ts.isNoSubstitutionTemplateLiteral(value) ||
      ts.isNumericLiteral(value) ||
      value.kind === ts.SyntaxKind.TrueKeyword ||
      value.kind === ts.SyntaxKind.FalseKeyword ||
      value.kind === ts.SyntaxKind.NullKeyword
    );
  };
  const replacementArgument = call.arguments[1];
  if (replacementArgument && !isBoundedReplacement(replacementArgument)) return false;
  const name = call.expression.text;
  const source = call.getSourceFile();
  const containsName = (binding: ts.BindingName, expected = name): boolean =>
    ts.isIdentifier(binding)
      ? binding.text === expected
      : binding.elements.some(
          (entry) => ts.isBindingElement(entry) && containsName(entry.name, expected),
        );
  const shadowsName = (node: ts.Node, expected = name): boolean => {
    if (ts.isVariableDeclaration(node) && containsName(node.name, expected)) return true;
    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name?.text === expected
    )
      return true;
    if (
      (ts.isImportSpecifier(node) ||
        ts.isImportClause(node) ||
        ts.isNamespaceImport(node) ||
        ts.isImportEqualsDeclaration(node)) &&
      node.name?.text === expected
    )
      return true;
    if (ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node))
      return false;
    return ts.forEachChild(node, (child) => shadowsName(child, expected)) === true;
  };
  for (
    let scope: ts.Node | undefined = call.parent;
    scope && !ts.isSourceFile(scope);
    scope = scope.parent
  ) {
    const protectedNames = [name, "Error"];
    if (
      (ts.isClassExpression(scope) || ts.isFunctionExpression(scope)) &&
      scope.name !== undefined &&
      protectedNames.includes(scope.name.text)
    )
      return false;
    if (
      ts.isFunctionLike(scope) &&
      scope.parameters.some((entry) =>
        protectedNames.some((expected) => containsName(entry.name, expected)),
      )
    )
      return false;
    if (ts.isCatchClause(scope) && scope.variableDeclaration) {
      const binding = scope.variableDeclaration.name;
      if (protectedNames.some((expected) => containsName(binding, expected))) return false;
    }
    if (
      (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) &&
      scope.initializer &&
      ts.isVariableDeclarationList(scope.initializer) &&
      scope.initializer.declarations.some((entry) =>
        protectedNames.some((expected) => containsName(entry.name, expected)),
      )
    )
      return false;
    if (
      (ts.isBlock(scope) || ts.isModuleBlock(scope)) &&
      scope.statements.some((statement) =>
        protectedNames.some((expected) => shadowsName(statement, expected)),
      )
    )
      return false;
    if (
      ts.isCaseBlock(scope) &&
      scope.clauses.some((clause) =>
        clause.statements.some((statement) =>
          protectedNames.some((expected) => shadowsName(statement, expected)),
        ),
      )
    )
      return false;
  }
  if (source.statements.some((statement) => shadowsName(statement, "Error"))) return false;

  let helperSource = source;
  let helperName = name;
  const imports = source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      return [];
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return [];
    const module = statement.moduleSpecifier.text;
    return bindings.elements
      .filter(
        (entry) =>
          entry.name.text === name && !entry.isTypeOnly && !statement.importClause?.isTypeOnly,
      )
      .map((entry) => ({
        module,
        name: entry.propertyName?.text ?? entry.name.text,
      }));
  });
  if (imports.length > 1) return false;
  if (imports.length === 1) {
    const imported = imports[0];
    if (!imported || !imported.module.startsWith(".")) return false;
    let sourceRoot = dirname(source.fileName);
    while (basename(sourceRoot) !== "src" && dirname(sourceRoot) !== sourceRoot) {
      sourceRoot = dirname(sourceRoot);
    }
    if (basename(sourceRoot) !== "src") return false;
    const path = resolve(dirname(source.fileName), imported.module);
    if (!isPathInsideRoot(sourceRoot, path)) return false;
    const file = [path + ".ts", path + ".mts", path + ".tsx"].find(isFile);
    if (!file) return false;
    if (!isPathInsideRoot(realpathSync(sourceRoot), realpathSync(file))) return false;
    helperSource = ts.createSourceFile(
      file,
      readFileSync(file, "utf-8"),
      ts.ScriptTarget.Latest,
      true,
    );
    helperName = imported.name;
  }
  const helpers = helperSource.statements.filter(
    (statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === helperName,
  );
  if (
    helpers.length !== 1 ||
    (imports.length > 0 &&
      source.statements.some(
        (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name,
      ))
  )
    return false;
  const helper = helpers[0];
  if (
    !helper?.body ||
    !helper.name ||
    (imports.length > 0 &&
      !helper.modifiers?.some((entry) => entry.kind === ts.SyntaxKind.ExportKeyword))
  )
    return false;
  const helperBinding = getLocalBindingKey(helper.name);
  const declaresHelper = (binding: ts.BindingName): boolean =>
    ts.isIdentifier(binding)
      ? getLocalBindingKey(binding) === helperBinding
      : binding.elements.some((entry) => ts.isBindingElement(entry) && declaresHelper(entry.name));
  let reassigned = false;
  const assignsHelper = (target: ts.Expression): boolean => {
    let assigned = false;
    forEachAssignedBinding(target, (binding, mutatesObject) => {
      if (!mutatesObject && getLocalBindingKey(binding) === helperBinding) assigned = true;
    });
    return assigned;
  };
  const findReassignment = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && declaresHelper(node.name))
      reassigned = true;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      assignsHelper(node.left)
    )
      reassigned = true;
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      assignsHelper(node.initializer)
    )
      reassigned = true;
    ts.forEachChild(node, findReassignment);
  };
  findReassignment(helperSource);
  if (reassigned) return false;

  const input = helper.parameters[0]?.name;
  if (!input || !ts.isIdentifier(input)) return false;
  const parameterNames = new Set<string>();
  for (const [index, parameter] of helper.parameters.entries()) {
    if (
      !ts.isIdentifier(parameter.name) ||
      parameter.dotDotDotToken ||
      parameterNames.has(parameter.name.text)
    )
      return false;
    parameterNames.add(parameter.name.text);
    // Defaults execute before the body and must not replace or mutate the source message.
    const initializer = parameter.initializer;
    if (
      initializer &&
      (index === 0 ||
        (!ts.isStringLiteral(initializer) &&
          !ts.isNumericLiteral(initializer) &&
          initializer.kind !== ts.SyntaxKind.TrueKeyword &&
          initializer.kind !== ts.SyntaxKind.FalseKeyword &&
          initializer.kind !== ts.SyntaxKind.NullKeyword))
    )
      return false;
  }
  const isReplaceChain = (expression: ts.Expression, replaced = false): boolean => {
    const value = unwrapExpression(expression);
    if (!value) return false;
    if (ts.isIdentifier(value)) return replaced && value.text === input.text;
    return (
      ts.isCallExpression(value) &&
      value.arguments.length === 2 &&
      ts.isPropertyAccessExpression(value.expression) &&
      value.expression.name.text === "replace" &&
      isReplaceChain(value.expression.expression, true)
    );
  };
  const statements = helper.body.statements;
  const result = statements.at(-1);
  const replacement = helper.parameters[1];
  if (
    !result ||
    !ts.isReturnStatement(result) ||
    !result.expression ||
    (!isReplaceChain(result.expression) &&
      !isDiagnosticRedactionCall(result.expression, input, replacement?.name, helperSource))
  )
    return false;
  if (statements.length === 1) return true;
  // The shared auth sanitizer may intentionally suppress the entire message.
  // Require its explicit, default-off flag and replacement parameter; no arbitrary body is accepted.
  const suppression = statements[0];
  const flag = helper.parameters[2];
  if (
    statements.length !== 2 ||
    !suppression ||
    !ts.isIfStatement(suppression) ||
    suppression.elseStatement ||
    !replacement ||
    !ts.isIdentifier(replacement.name) ||
    !replacement.initializer ||
    !ts.isStringLiteral(replacement.initializer) ||
    !flag ||
    !ts.isIdentifier(flag.name) ||
    flag.initializer?.kind !== ts.SyntaxKind.FalseKeyword ||
    !ts.isIdentifier(suppression.expression) ||
    suppression.expression.text !== flag.name.text
  )
    return false;
  const branch = ts.isBlock(suppression.thenStatement)
    ? suppression.thenStatement.statements.length === 1
      ? suppression.thenStatement.statements[0]
      : undefined
    : suppression.thenStatement;
  return (
    branch !== undefined &&
    ts.isReturnStatement(branch) &&
    branch.expression !== undefined &&
    ts.isIdentifier(branch.expression) &&
    branch.expression.text === replacement.name.text
  );
}

function isDiagnosticRedactionCall(
  expression: ts.Expression,
  input: ts.Identifier,
  replacement: ts.BindingName | undefined,
  source: ts.SourceFile,
): boolean {
  const call = unwrapExpression(expression);
  if (
    !call ||
    !ts.isCallExpression(call) ||
    !ts.isIdentifier(call.expression) ||
    call.arguments.length !== 3 ||
    !replacement ||
    !ts.isIdentifier(replacement)
  ) {
    return false;
  }

  const [message, policy, marker] = call.arguments;
  if (
    !message ||
    !ts.isIdentifier(message) ||
    getLocalBindingKey(message) !== getLocalBindingKey(input) ||
    !policy ||
    !ts.isIdentifier(policy) ||
    !marker ||
    !ts.isIdentifier(marker) ||
    getLocalBindingKey(marker) !== getLocalBindingKey(replacement)
  ) {
    return false;
  }

  const delegateBinding = getLocalBindingKey(call.expression);
  const isDiagnosticsImport = source.statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@croco/diagnostics-core" ||
      !statement.importClause ||
      statement.importClause.isTypeOnly
    ) {
      return false;
    }
    const bindings = statement.importClause.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (entry) =>
          !entry.isTypeOnly &&
          (entry.propertyName ?? entry.name).text === "redactDiagnosticCredentials" &&
          getLocalBindingKey(entry.name) === delegateBinding,
      )
    );
  });
  const policyBinding = getLocalBindingKey(policy);
  return (
    isDiagnosticsImport &&
    source.statements.some(
      (statement) =>
        ts.isVariableStatement(statement) &&
        (statement.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
        statement.declarationList.declarations.some(
          (entry) =>
            ts.isIdentifier(entry.name) &&
            getLocalBindingKey(entry.name) === policyBinding &&
            entry.initializer !== undefined &&
            ts.isRegularExpressionLiteral(entry.initializer),
        ),
    )
  );
}

function isErrorGuard(expression: ts.Expression, parameter: string): boolean {
  if (
    ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
    ts.isIdentifier(expression.left) &&
    expression.left.text === parameter &&
    ts.isIdentifier(expression.right) &&
    expression.right.text === "Error"
  ) {
    return true;
  }
  return false;
}

function getCauseConditionBranch(
  expression: ts.Expression,
  parameter: string,
): "true" | "false" | null {
  if (expression.kind === ts.SyntaxKind.TrueKeyword) {
    return "true";
  }
  if (expression.kind === ts.SyntaxKind.FalseKeyword) {
    return "false";
  }
  if (ts.isIdentifier(expression) && expression.text === parameter) {
    return "true";
  }
  if (
    ts.isPrefixUnaryExpression(expression) &&
    expression.operator === ts.SyntaxKind.ExclamationToken &&
    ts.isIdentifier(expression.operand) &&
    expression.operand.text === parameter
  ) {
    return "false";
  }
  if (isErrorGuard(expression, parameter)) {
    return "true";
  }
  if (ts.isBinaryExpression(expression)) {
    const isParameter = (node: ts.Expression): boolean =>
      ts.isIdentifier(node) && node.text === parameter;
    const isEmpty = (node: ts.Expression): boolean =>
      (ts.isIdentifier(node) && node.text === "undefined") ||
      node.kind === ts.SyntaxKind.NullKeyword;
    if (
      (isParameter(expression.left) && isEmpty(expression.right)) ||
      (isEmpty(expression.left) && isParameter(expression.right))
    ) {
      switch (expression.operatorToken.kind) {
        case ts.SyntaxKind.EqualsEqualsToken:
        case ts.SyntaxKind.EqualsEqualsEqualsToken:
          return "false";
        case ts.SyntaxKind.ExclamationEqualsToken:
        case ts.SyntaxKind.ExclamationEqualsEqualsToken:
          return "true";
      }
    }
  }
  return null;
}

function readProblemCauseAllowlist(rootDir: string): {
  entries: ProblemCauseAllowlistEntry[];
  diagnostics: string[];
} {
  const path = join(rootDir, PROBLEM_CAUSE_ALLOWLIST_PATH);
  if (!existsSync(path)) {
    return { entries: [], diagnostics: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  } catch {
    return { entries: [], diagnostics: [`${PROBLEM_CAUSE_ALLOWLIST_PATH}: invalid JSON.`] };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("entries" in parsed) ||
    !Array.isArray(parsed.entries) ||
    !("schemaVersion" in parsed) ||
    parsed.schemaVersion !== 1 ||
    !("baselineEntryCount" in parsed) ||
    !Number.isInteger(parsed.baselineEntryCount) ||
    parsed.baselineEntryCount !== parsed.entries.length
  ) {
    return {
      entries: [],
      diagnostics: [
        `${PROBLEM_CAUSE_ALLOWLIST_PATH}: expected schemaVersion 1 and matching baselineEntryCount and entries array.`,
      ],
    };
  }
  const entries: ProblemCauseAllowlistEntry[] = [];
  const diagnostics: string[] = [];
  for (const [index, value] of parsed.entries.entries()) {
    if (!value || typeof value !== "object") {
      diagnostics.push(`${PROBLEM_CAUSE_ALLOWLIST_PATH}: invalid entry ${index}.`);
      continue;
    }
    const entry = value as Record<string, unknown>;
    if (
      entry.code !== "problem-cause-not-forwarded" ||
      ![entry.file, entry.className, entry.parameter, entry.owner, entry.reason].every(
        (field) => typeof field === "string" && field.trim().length > 0,
      ) ||
      typeof entry.expiresOn !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(entry.expiresOn) ||
      !Number.isFinite(Date.parse(entry.expiresOn)) ||
      new Date(entry.expiresOn).toISOString().slice(0, 10) !== entry.expiresOn ||
      typeof entry.file !== "string" ||
      !entry.file.startsWith("packages/") ||
      !existsSync(join(rootDir, entry.file)) ||
      entry.expiresOn < new Date().toISOString().slice(0, 10)
    ) {
      diagnostics.push(
        `${PROBLEM_CAUSE_ALLOWLIST_PATH}: entry ${index} requires code, file, className, parameter, owner, reason, and unexpired expiresOn.`,
      );
      continue;
    }
    entries.push(entry as ProblemCauseAllowlistEntry);
  }
  return { entries, diagnostics };
}

function getProblemRedactionDiagnosticsForFile(rootDir: string, file: string): readonly string[] {
  const source = readFileSync(file, "utf-8");
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const diagnostics: string[] = [];
  const stringConstants = collectStringConstants(rootDir, sourceFile);

  function visit(node: ts.Node): void {
    if (
      ts.isObjectLiteralExpression(node) &&
      isProblemExtensionOptionsObject(sourceFile, node, stringConstants)
    ) {
      collectUnsafeExtensionDiagnostics(rootDir, sourceFile, node, diagnostics);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return diagnostics;
}

function isProblemExtensionOptionsObject(
  sourceFile: ts.SourceFile,
  node: ts.ObjectLiteralExpression,
  stringConstants: StringConstants,
): boolean {
  if (!hasObjectLiteralProperty(node, "extensions")) {
    return false;
  }

  if (getProblemMetadataObject(sourceFile, node, stringConstants)) {
    return true;
  }

  return isProblemConstructionArgument(sourceFile, node);
}

function hasObjectLiteralProperty(node: ts.ObjectLiteralExpression, propertyName: string): boolean {
  return node.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) && getPropertyName(property.name) === propertyName,
  );
}

function isProblemConstructionArgument(
  sourceFile: ts.SourceFile,
  node: ts.ObjectLiteralExpression,
): boolean {
  const expression = getExpressionArgumentContainer(node);
  const parent = expression.parent;

  if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === expression)) {
    if (parent.expression.kind === ts.SyntaxKind.SuperKeyword) {
      return true;
    }

    if (
      ts.isPropertyAccessExpression(parent.expression) &&
      parent.expression.expression.getText(sourceFile) === "ProblemFactory"
    ) {
      return true;
    }

    return getExpressionTerminalName(parent.expression)?.endsWith("Problem") ?? false;
  }

  return (
    ts.isNewExpression(parent) &&
    parent.arguments?.some((argument) => argument === expression) === true &&
    (getExpressionTerminalName(parent.expression)?.endsWith("Problem") ?? false)
  );
}

function getExpressionArgumentContainer(node: ts.Expression): ts.Expression {
  let expression = node;

  while (
    ts.isParenthesizedExpression(expression.parent) ||
    ts.isAsExpression(expression.parent) ||
    ts.isSatisfiesExpression(expression.parent) ||
    (ts.isConditionalExpression(expression.parent) &&
      (expression.parent.whenTrue === expression || expression.parent.whenFalse === expression))
  ) {
    expression = expression.parent;
  }

  return expression;
}

function getExpressionTerminalName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }

  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }

  return null;
}

function collectUnsafeExtensionDiagnostics(
  rootDir: string,
  sourceFile: ts.SourceFile,
  node: ts.ObjectLiteralExpression,
  diagnostics: string[],
): void {
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property) || getPropertyName(property.name) !== "extensions") {
      continue;
    }

    const initializer = unwrapExpression(property.initializer);

    if (!initializer || !ts.isObjectLiteralExpression(initializer)) {
      continue;
    }

    collectUnsafeExtensionObjectDiagnostics(rootDir, sourceFile, initializer, diagnostics);
  }
}

function collectUnsafeExtensionObjectDiagnostics(
  rootDir: string,
  sourceFile: ts.SourceFile,
  node: ts.ObjectLiteralExpression,
  diagnostics: string[],
): void {
  for (const property of node.properties) {
    const key =
      ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
        ? getPropertyName(property.name)
        : null;

    if (!key) {
      continue;
    }

    const keyReason = getUnsafeExtensionKeyReason(key);
    if (keyReason) {
      diagnostics.push(
        formatUnsafeExtensionDiagnostic(rootDir, sourceFile, property.name, key, keyReason),
      );
    }

    if (ts.isPropertyAssignment(property)) {
      const initializer = unwrapExpression(property.initializer);
      const valueReason = initializer ? getUnsafeExtensionValueReason(initializer) : null;

      if (valueReason) {
        diagnostics.push(
          formatUnsafeExtensionDiagnostic(rootDir, sourceFile, initializer, key, valueReason),
        );
      }

      if (initializer && ts.isObjectLiteralExpression(initializer)) {
        collectUnsafeExtensionObjectDiagnostics(rootDir, sourceFile, initializer, diagnostics);
      }
    }
  }
}

function getUnsafeExtensionKeyReason(key: string): string | null {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");

  if (
    [
      "raw",
      "rawbody",
      "rawrequest",
      "rawrequestbody",
      "requestbody",
      "request",
      "rawresponse",
      "responsebody",
      "providerresponse",
      "rawproviderresponse",
      "providerrequest",
      "upstreamresponse",
      "rawupstreamresponse",
      "upstreamrequest",
      "headers",
    ].includes(normalized)
  ) {
    return "raw request/provider payloads must be summarized and redacted before they enter Problem extensions";
  }

  if (
    [
      "authorization",
      "cookie",
      "credential",
      "password",
      "secret",
      "apikey",
      "privatekey",
      "accesskey",
      "accesstoken",
      "refreshtoken",
      "connectionstring",
      "databaseurl",
      "redisurl",
      "mongodburl",
      "postgresurl",
      "postgresqlurl",
      "dsn",
    ].includes(normalized)
  ) {
    return "secret-bearing values must not enter Problem extensions";
  }

  return null;
}

function getUnsafeExtensionValueReason(node: ts.Expression): string | null {
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) {
    return null;
  }

  if (
    /\b(?:Bearer|Basic)\s+\S+/iu.test(node.text) ||
    /\b(?:password|secret|token|api[-_]?key|access[-_]?token)\s*[:=]\s*\S+/iu.test(node.text) ||
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/\S+/iu.test(node.text)
  ) {
    return "literal secret-looking values must be redacted before they enter Problem extensions";
  }

  return null;
}

function formatUnsafeExtensionDiagnostic(
  rootDir: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  key: string,
  reason: string,
): string {
  const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));

  return `Unsafe Problem extension '${key}' at ${toPosixPath(relative(rootDir, sourceFile.fileName))}:${location.line + 1}:${location.character + 1}: ${reason}.`;
}

function discoverProblemCodeCandidates(
  rootDir: string,
  file: string,
): readonly ProblemCodeDiscoveryCandidate[] {
  const source = readFileSync(file, "utf-8");
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const stringConstants = collectStringConstants(rootDir, sourceFile);
  const problemConstructors = collectProblemConstructorForwarders(sourceFile, stringConstants);
  const discoveries: ProblemCodeDiscoveryCandidate[] = [];
  const classProblemFieldStack: boolean[] = [];

  function visit(node: ts.Node): void {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const classFieldProblem = getProblemClassFields(sourceFile, node, stringConstants);

      if (classFieldProblem) {
        discoveries.push(
          createCandidate(rootDir, sourceFile, classFieldProblem.node, classFieldProblem),
        );
      }

      classProblemFieldStack.push(Boolean(classFieldProblem));
      ts.forEachChild(node, visit);
      classProblemFieldStack.pop();
      return;
    }

    if (ts.isCallExpression(node)) {
      const superCall = classProblemFieldStack.at(-1)
        ? null
        : getProblemConstructorCall(sourceFile, node, stringConstants);

      if (superCall) {
        discoveries.push(createCandidate(rootDir, sourceFile, node, superCall));
      }

      const factoryCall = getProblemFactoryCall(sourceFile, node, stringConstants);

      if (factoryCall) {
        discoveries.push(createCandidate(rootDir, sourceFile, node, factoryCall));
      }
    }

    if (ts.isNewExpression(node)) {
      const constructorCall = getForwardedProblemConstructorCall(
        sourceFile,
        node,
        stringConstants,
        problemConstructors,
      );

      if (constructorCall) {
        discoveries.push(createCandidate(rootDir, sourceFile, node, constructorCall));
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      const routeProblemProjection = isRouteProblemProjectionObject(node);
      const metadata = getProblemMetadataObject(sourceFile, node, stringConstants);

      if (metadata) {
        discoveries.push(
          createCandidate(rootDir, sourceFile, node, {
            ...metadata,
            ...(routeProblemProjection ? { routeProblemProjection } : {}),
          }),
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return discoveries;
}

function isRouteProblemProjectionObject(node: ts.ObjectLiteralExpression): boolean {
  const expression = getExpressionArgumentContainer(node);
  const parent = expression.parent;

  return (
    ts.isCallExpression(parent) &&
    parent.arguments[1] === expression &&
    getExpressionTerminalName(parent.expression) === "defineRouteProblem"
  );
}

function getProblemConstructorCall(
  sourceFile: ts.SourceFile,
  node: ts.CallExpression,
  stringConstants: StringConstants,
): Pick<ProblemCodeDiscoveryCandidate, "category" | "code" | "kind"> | null {
  if (node.expression.kind !== ts.SyntaxKind.SuperKeyword) {
    return null;
  }

  const code = getStringValue(sourceFile, node.arguments[0], stringConstants);
  const category = getProblemCategory(sourceFile, node.arguments[1]);

  return code && category ? { code, category, kind: "problem-constructor" } : null;
}

function getProblemFactoryCall(
  sourceFile: ts.SourceFile,
  node: ts.CallExpression,
  stringConstants: StringConstants,
): Pick<ProblemCodeDiscoveryCandidate, "category" | "code" | "kind"> | null {
  if (!ts.isPropertyAccessExpression(node.expression)) {
    return null;
  }

  if (node.expression.expression.getText(sourceFile) !== "ProblemFactory") {
    return null;
  }

  const code = getStringValue(sourceFile, node.arguments[0], stringConstants);
  const category = factoryMethodCategory[node.expression.name.text];

  return code && category ? { code, category, kind: "problem-factory" } : null;
}

function getForwardedProblemConstructorCall(
  sourceFile: ts.SourceFile,
  node: ts.NewExpression,
  stringConstants: StringConstants,
  problemConstructors: ReadonlyMap<string, ProblemConstructorForwarder>,
): Pick<ProblemCodeDiscoveryCandidate, "category" | "code" | "kind"> | null {
  if (!ts.isIdentifier(node.expression)) {
    return null;
  }

  const constructor = problemConstructors.get(node.expression.text);

  if (!constructor) {
    return null;
  }

  const args = node.arguments ?? [];
  const code =
    constructor.code ??
    (constructor.codeArgumentIndex === undefined
      ? null
      : getStringValue(sourceFile, args[constructor.codeArgumentIndex], stringConstants));
  const category =
    constructor.category ??
    (constructor.categoryArgumentIndex === undefined
      ? null
      : getProblemCategory(sourceFile, args[constructor.categoryArgumentIndex]));

  return code && category ? { code, category, kind: "problem-constructor" } : null;
}

function getProblemMetadataObject(
  sourceFile: ts.SourceFile,
  node: ts.ObjectLiteralExpression,
  stringConstants: StringConstants,
): Pick<ProblemCodeDiscoveryCandidate, "category" | "code" | "kind"> | null {
  let code: string | null = null;
  let category: ProblemCategory | null = null;

  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) {
      continue;
    }

    const name = getPropertyName(property.name);

    if (name === "code") {
      code = getStringValue(sourceFile, property.initializer, stringConstants);
    }

    if (name === "category") {
      category = getProblemCategory(sourceFile, property.initializer);
    }
  }

  return code && category ? { code, category, kind: "problem-metadata" } : null;
}

function getProblemClassFields(
  sourceFile: ts.SourceFile,
  node: ts.ClassDeclaration | ts.ClassExpression,
  stringConstants: StringConstants,
):
  | (Pick<ProblemCodeDiscoveryCandidate, "category" | "code" | "kind"> & { readonly node: ts.Node })
  | null {
  let code: string | null = null;
  let category: ProblemCategory | null = null;

  for (const member of node.members) {
    if (!ts.isPropertyDeclaration(member)) {
      continue;
    }

    const name = getPropertyName(member.name);

    if (name === "code") {
      code = getStringValue(sourceFile, member.initializer, stringConstants);
    }

    if (name === "category") {
      category = getProblemCategory(sourceFile, member.initializer);
    }
  }

  return code && category
    ? {
        code,
        category,
        kind: "problem-class",
        node,
      }
    : null;
}

function createCandidate(
  rootDir: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  discovery: Pick<
    ProblemCodeDiscoveryCandidate,
    "category" | "categoryPolicy" | "code" | "kind" | "routeProblemProjection"
  >,
): ProblemCodeDiscoveryCandidate {
  const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));

  return {
    ...discovery,
    file: toPosixPath(relative(rootDir, sourceFile.fileName)),
    line: location.line + 1,
    column: location.character + 1,
  };
}

function getSourceFiles(rootDir: string): readonly string[] {
  const packagesDir = join(rootDir, "packages");

  if (!existsSync(packagesDir)) {
    return [];
  }

  const files: string[] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (shouldSkipPath(entry.name)) {
        continue;
      }

      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }

      if (isProductionTypeScriptFile(fullPath)) {
        files.push(fullPath);
      }
    }
  }

  walk(packagesDir);

  return files.sort();
}

function isProductionTypeScriptFile(file: string): boolean {
  const normalizedFile = toPosixPath(file);
  const isTypeScript = [".ts", ".tsx", ".mts", ".cts"].some((extension) =>
    file.endsWith(extension),
  );
  const isDeclarationFile = [".d.ts", ".d.mts", ".d.cts"].some((extension) =>
    file.endsWith(extension),
  );
  const isTestFile =
    file.endsWith(".spec.ts") ||
    file.endsWith(".spec.tsx") ||
    file.endsWith(".spec.mts") ||
    file.endsWith(".spec.cts") ||
    file.endsWith(".test.ts") ||
    file.endsWith(".test.tsx") ||
    file.endsWith(".test.mts") ||
    file.endsWith(".test.cts");

  return (
    isTypeScript &&
    !isDeclarationFile &&
    !isTestFile &&
    !normalizedFile.split("/").includes("tests") &&
    !normalizedFile.split("/").includes("__fixtures__") &&
    !normalizedFile.includes("/src/generated/")
  );
}

function shouldSkipPath(name: string): boolean {
  return name === "node_modules" || name === "dist" || name === ".turbo" || name === "coverage";
}

function collectStringConstants(rootDir: string, sourceFile: ts.SourceFile): StringConstants {
  return mergeStringConstants(
    collectImportedStringConstants(rootDir, sourceFile),
    collectLocalStringConstants(sourceFile),
  );
}

function collectLocalStringConstants(sourceFile: ts.SourceFile): StringConstants {
  const identifiers = new Map<string, string>();
  const propertyAccesses = new Map<string, string>();

  function collect(node: ts.Node): void {
    if (ts.isEnumDeclaration(node)) {
      for (const member of node.members) {
        const name = getPropertyName(member.name);
        const initializer = unwrapExpression(member.initializer);

        if (
          name &&
          initializer &&
          (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer))
        ) {
          propertyAccesses.set(`${node.name.text}.${name}`, initializer.text);
        }
      }
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const initializer = unwrapExpression(node.initializer);

      if (
        initializer &&
        (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer))
      ) {
        identifiers.set(node.name.text, initializer.text);
      }

      if (initializer && ts.isObjectLiteralExpression(initializer)) {
        collectObjectLiteralStringProperties(node.name.text, initializer, propertyAccesses);
      }
    }

    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      for (const member of node.members) {
        if (!ts.isPropertyDeclaration(member) || !hasStaticModifier(member)) {
          continue;
        }

        const name = getPropertyName(member.name);
        const initializer = unwrapExpression(member.initializer);

        if (
          name &&
          initializer &&
          (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer))
        ) {
          propertyAccesses.set(`${node.name.text}.${name}`, initializer.text);
        }
      }
    }

    ts.forEachChild(node, collect);
  }

  collect(sourceFile);

  return { identifiers, propertyAccesses };
}

function collectImportedStringConstants(
  rootDir: string,
  sourceFile: ts.SourceFile,
): StringConstants {
  const identifiers = new Map<string, string>();
  const propertyAccesses = new Map<string, string>();

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) {
      continue;
    }

    const namedBindings = statement.importClause.namedBindings;

    if (!namedBindings || !ts.isNamedImports(namedBindings)) {
      continue;
    }

    const importedSourceFile = resolveImportedSourceFile(
      rootDir,
      sourceFile,
      statement.moduleSpecifier,
    );

    if (!importedSourceFile) {
      continue;
    }

    const importedConstants = collectLocalStringConstants(importedSourceFile);

    for (const element of namedBindings.elements) {
      const importedName = element.propertyName?.text ?? element.name.text;
      const localName = element.name.text;
      const importedValue = importedConstants.identifiers.get(importedName);

      if (importedValue) {
        identifiers.set(localName, importedValue);
      }

      for (const [key, value] of importedConstants.propertyAccesses) {
        if (key === importedName || key.startsWith(`${importedName}.`)) {
          propertyAccesses.set(`${localName}${key.slice(importedName.length)}`, value);
        }
      }
    }
  }

  return { identifiers, propertyAccesses };
}

function mergeStringConstants(...sources: readonly StringConstants[]): StringConstants {
  const identifiers = new Map<string, string>();
  const propertyAccesses = new Map<string, string>();

  for (const source of sources) {
    for (const [key, value] of source.identifiers) {
      identifiers.set(key, value);
    }

    for (const [key, value] of source.propertyAccesses) {
      propertyAccesses.set(key, value);
    }
  }

  return { identifiers, propertyAccesses };
}

const IMPORTED_SOURCE_FILE_CACHE = new Map<string, ts.SourceFile>();

function resolveImportedSourceFile(
  rootDir: string,
  sourceFile: ts.SourceFile,
  moduleSpecifier: ts.Expression,
): ts.SourceFile | null {
  if (!ts.isStringLiteral(moduleSpecifier) || !moduleSpecifier.text.startsWith(".")) {
    return null;
  }

  const importedPath = resolve(dirname(sourceFile.fileName), moduleSpecifier.text);
  const sourcePath = importedPath.replace(/\.(cjs|js|jsx|mjs)$/u, "");
  const candidates = [
    importedPath,
    `${sourcePath}.ts`,
    `${sourcePath}.tsx`,
    `${sourcePath}.mts`,
    `${sourcePath}.cts`,
    join(sourcePath, "index.ts"),
    join(sourcePath, "index.tsx"),
    join(sourcePath, "index.mts"),
    join(sourcePath, "index.cts"),
  ];
  const sourceFilePath = candidates.find((candidate) => {
    const normalizedCandidate = resolve(candidate);

    return isPathInsideRoot(rootDir, normalizedCandidate) && isFile(normalizedCandidate);
  });

  if (!sourceFilePath) {
    return null;
  }

  const cached = IMPORTED_SOURCE_FILE_CACHE.get(sourceFilePath);
  if (cached) {
    return cached;
  }

  const source = readFileSync(sourceFilePath, "utf-8");

  const parsed = ts.createSourceFile(
    sourceFilePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    sourceFilePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  IMPORTED_SOURCE_FILE_CACHE.set(sourceFilePath, parsed);

  return parsed;
}

function isPathInsideRoot(rootDir: string, candidate: string): boolean {
  const relativePath = relative(rootDir, candidate);

  return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function collectProblemConstructorForwarders(
  sourceFile: ts.SourceFile,
  stringConstants: StringConstants,
): ReadonlyMap<string, ProblemConstructorForwarder> {
  const problemConstructors = new Map<string, ProblemConstructorForwarder>();

  function collect(node: ts.Node): void {
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      const constructor = node.members.find(ts.isConstructorDeclaration);
      const forwarder = constructor
        ? getProblemConstructorForwarder(sourceFile, constructor, stringConstants)
        : null;

      if (forwarder) {
        problemConstructors.set(node.name.text, forwarder);
      }
    }

    ts.forEachChild(node, collect);
  }

  collect(sourceFile);

  return problemConstructors;
}

function getProblemConstructorForwarder(
  sourceFile: ts.SourceFile,
  constructor: ts.ConstructorDeclaration,
  stringConstants: StringConstants,
): ProblemConstructorForwarder | null {
  let forwarder: ProblemConstructorForwarder | null = null;

  function visit(node: ts.Node): void {
    if (forwarder) {
      return;
    }

    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) {
      const code = getStringValue(sourceFile, node.arguments[0], stringConstants);
      const category = getProblemCategory(sourceFile, node.arguments[1]);
      const codeArgumentIndex = getConstructorParameterIndex(constructor, node.arguments[0]);
      const categoryArgumentIndex = getConstructorParameterIndex(constructor, node.arguments[1]);

      if (code && category) {
        return;
      }

      if (
        (!code && codeArgumentIndex === undefined) ||
        (!category && categoryArgumentIndex === undefined)
      ) {
        return;
      }

      forwarder = {
        ...(code ? { code } : {}),
        ...(codeArgumentIndex === undefined ? {} : { codeArgumentIndex }),
        ...(category ? { category } : {}),
        ...(categoryArgumentIndex === undefined ? {} : { categoryArgumentIndex }),
      };
      return;
    }

    ts.forEachChild(node, visit);
  }

  visit(constructor);

  return forwarder;
}

function getConstructorParameterIndex(
  constructor: ts.ConstructorDeclaration,
  node: ts.Node | undefined,
): number | undefined {
  const expression = unwrapExpression(node);

  if (!expression || !ts.isIdentifier(expression)) {
    return undefined;
  }

  const parameterIndex = constructor.parameters.findIndex(
    (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === expression.text,
  );

  return parameterIndex === -1 ? undefined : parameterIndex;
}

function collectObjectLiteralStringProperties(
  baseName: string,
  object: ts.ObjectLiteralExpression,
  propertyAccesses: Map<string, string>,
): void {
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) {
      continue;
    }

    const name = getPropertyName(property.name);
    const initializer = unwrapExpression(property.initializer);

    if (
      name &&
      initializer &&
      (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer))
    ) {
      propertyAccesses.set(`${baseName}.${name}`, initializer.text);
    }
  }
}

function getStringValue(
  sourceFile: ts.SourceFile,
  node: ts.Node | undefined,
  stringConstants: StringConstants,
): string | null {
  const expression = unwrapExpression(node);

  if (!expression) {
    return null;
  }

  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text;
  }

  if (ts.isIdentifier(expression)) {
    return (
      stringConstants.identifiers.get(expression.text) ??
      getConstructorParameterDefaultString(sourceFile, expression, stringConstants)
    );
  }

  if (ts.isPropertyAccessExpression(expression)) {
    return stringConstants.propertyAccesses.get(expression.getText(sourceFile)) ?? null;
  }

  return null;
}

function getConstructorParameterDefaultString(
  sourceFile: ts.SourceFile,
  identifier: ts.Identifier,
  stringConstants: StringConstants,
): string | null {
  let current: ts.Node | undefined = identifier.parent;

  while (current) {
    if (ts.isConstructorDeclaration(current)) {
      const parameter = current.parameters.find(
        (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === identifier.text,
      );

      return parameter?.initializer
        ? getStringValue(sourceFile, parameter.initializer, stringConstants)
        : null;
    }

    current = current.parent;
  }

  return null;
}

function unwrapExpression(node: ts.Node | undefined): ts.Expression | undefined {
  if (!node || !ts.isExpression(node)) {
    return undefined;
  }

  let expression: ts.Expression = node;

  while (
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isParenthesizedExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression;
  }

  return expression;
}

function hasStaticModifier(node: ts.Node): boolean {
  return Boolean(
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword),
  );
}

function getProblemCategory(
  sourceFile: ts.SourceFile,
  node: ts.Node | undefined,
): ProblemCategory | null {
  if (!node || !ts.isPropertyAccessExpression(node)) {
    return null;
  }

  if (node.expression.getText(sourceFile) !== "ProblemCategory") {
    return null;
  }

  const category = ProblemCategory[node.name.text as keyof typeof ProblemCategory];

  return category ?? null;
}

function getPropertyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null;
}

function getStaticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isComputedPropertyName(name)) {
    return ts.isStringLiteral(name.expression) ||
      ts.isNoSubstitutionTemplateLiteral(name.expression)
      ? name.expression.text
      : null;
  }
  if (ts.isNumericLiteral(name)) {
    return name.text;
  }
  return getPropertyName(name);
}

const telemetryAttributes = ["problem.code", "problem.category", "problem.status"] as const;

const statusPolicyByCode: Partial<Record<string, ProblemStatusPolicy>> = {
  "transports-http/request-body-too-large": {
    kind: "runtime-configurable",
    defaultStatus: 413,
    configuration: "bodyLimitMiddleware.statusCode",
  },
};

function getApplicableStatusPolicies(
  rootDir: string,
): Readonly<Record<string, ProblemStatusPolicy>> {
  const policies: Record<string, ProblemStatusPolicy> = {};

  for (const [code, policy] of Object.entries(statusPolicyByCode)) {
    const [packageName] = code.split("/");

    if (policy && packageName && existsSync(join(rootDir, "packages", packageName))) {
      policies[code] = policy;
    }
  }

  return policies;
}

const recoveryMetadataByCategory = {
  [ProblemCategory.BadRequest]: recovery({
    cause: "The caller sent malformed input or unsupported request options.",
    userAction: "Correct the request input and retry after validation passes.",
    operatorAction: "Inspect validation details and request logs; do not retry unchanged input.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  [ProblemCategory.Unauthorized]: recovery({
    cause: "The request did not include valid authentication credentials.",
    userAction: "Sign in again or provide a valid credential.",
    operatorAction: "Check authentication configuration, token issuer, and clock skew.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  [ProblemCategory.Forbidden]: recovery({
    cause: "The authenticated caller is not allowed to perform the requested action.",
    userAction: "Request the required permission or choose an allowed action.",
    operatorAction: "Review policy, role, tenant, entitlement, and impersonation context.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  [ProblemCategory.NotFound]: recovery({
    cause: "The requested resource or route-visible record does not exist.",
    userAction: "Verify the identifier and refresh the resource list before retrying.",
    operatorAction: "Confirm tenant scoping, data retention, and backing-store lookup behavior.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  [ProblemCategory.Conflict]: recovery({
    cause: "The request conflicts with current state or an idempotency constraint.",
    userAction: "Refresh state, resolve the conflict, and retry with the updated intent.",
    operatorAction: "Inspect concurrent writes, idempotency keys, and uniqueness constraints.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  [ProblemCategory.Gone]: recovery({
    cause: "The requested resource is no longer available through this API surface.",
    userAction: "Stop using the stale reference and follow the replacement flow when available.",
    operatorAction: "Verify lifecycle, migration, deprecation, and retention state.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  [ProblemCategory.PayloadTooLarge]: recovery({
    cause: "The request body exceeded the configured byte limit.",
    userAction: "Reduce the request body and retry.",
    operatorAction:
      "Confirm route body limits and upstream proxy limits match the intended upload policy.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  [ProblemCategory.UnsupportedMediaType]: recovery({
    cause: "The request body uses a media type that the endpoint does not support.",
    userAction: "Send the request body with a supported Content-Type and retry.",
    operatorAction: "Confirm the route media-type contract and request Content-Type header.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  [ProblemCategory.ValidationError]: recovery({
    cause: "The request or generated contract failed schema or semantic validation.",
    userAction: "Fix the invalid fields and retry with schema-conformant input.",
    operatorAction: "Inspect schema diagnostics, generated contracts, and validation metadata.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  [ProblemCategory.BusinessRuleViolation]: recovery({
    cause: "The request is syntactically valid but violates a domain rule.",
    userAction: "Change the workflow state or request values so the business rule is satisfied.",
    operatorAction: "Review domain policy, entitlement, quota, and lifecycle rule evidence.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  [ProblemCategory.TooManyRequests]: recovery({
    cause: "The caller exceeded a rate, quota, or concurrency limit.",
    userAction: "Wait for the retry window or reduce request volume.",
    operatorAction: "Check limiter state, quota configuration, and abuse signals.",
    retryability: "retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  [ProblemCategory.InternalServerError]: recovery({
    cause: "Croco or an upstream dependency failed after accepting the request.",
    userAction:
      "Retry later only when the operation is idempotent or the caller owns retry safety.",
    operatorAction: "Use traces, logs, and upstream diagnostics to isolate the failing boundary.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  [ProblemCategory.NotImplemented]: recovery({
    cause: "The requested capability is not supported by this runtime or adapter.",
    userAction: "Use a supported capability or choose an adapter/runtime that provides it.",
    operatorAction: "Check runtime capability declarations and provider maturity documentation.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
} as const satisfies Record<ProblemCategory, ProblemRecoveryMetadata>;

const recoveryMetadataByCode = {
  "access-core/duplicate-access-declaration": recovery({
    cause: "A method declares more than one @Access rule.",
    userAction: "Ask the application maintainer to correct the access policy.",
    operatorAction:
      "Inspect the named method and declare one @Access rule that enforces the intended policy before restarting the application.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metrics-core/invalid-revenue-carrying-capacity-metric": recovery({
    cause:
      "The selected revenue metrics contain invalid net retention or yield a non-finite capacity.",
    userAction: "Ask the application operator to check the revenue metrics before retrying.",
    operatorAction:
      "Use the reported field to inspect the tenant's period NRR or new MRR movements. Correct the source metrics before recalculating capacity.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  INVITATION_RATE_LIMIT_UNAVAILABLE: recovery({
    cause:
      "The invitation store could not atomically check the tenant quota and persist a creation.",
    userAction: "Ask the application operator to check the invitation store configuration.",
    operatorAction:
      "Implement atomic quota admission on custom stores. For Drizzle, use the PostgreSQL transaction adapter and call rate-limited creation outside an existing transaction.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metering/invalid-stored-meter-metadata": recovery({
    cause: "A meter repository returned malformed or unsupported definition metadata.",
    userAction:
      "Ask the application operator to repair the meter definition; changing a usage request cannot repair stored metadata.",
    operatorAction:
      "Use tenantId, meterId and path to locate the invalid definition. Normalize it to the documented JSON and Date contract, then retry the read or cache refresh. Do not drop metadata or replace the policy silently.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  STORAGE_R2_BUCKET_NOT_FOUND: recovery({
    cause:
      "The R2 S3-compatible API explicitly reported that the configured bucket does not exist.",
    userAction: "Ask the application operator to verify the R2 bucket configuration.",
    operatorAction:
      "Verify R2_BUCKET and its account configuration. Preserve the upstream cause; do not treat this failure as a missing object or retry it without correcting configuration.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "referral-core/qualification-evidence-invalid": recovery({
    cause:
      "The qualification adapter returned positive evidence that does not satisfy the pinned referral program.",
    userAction: "Ask the application owner to correct the qualification source before retrying.",
    operatorAction:
      "Match qualifyingAction to the attribution's pinned program version and supply non-blank string sourceEventId and eligibleReason fields. The claim and budget reservation remain unchanged; retry qualification after correcting the adapter.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-graphql/resolver-container-required": recovery({
    cause:
      "Application discovery selected a resolver without a registered Croco provider or custom container.",
    userAction: "Ask the application owner to configure resolver dependency injection.",
    operatorAction:
      "Install the generated DI graph and compile inside ApplicationRuntime.run(), supply a custom container, or explicitly set autoDiscover: false for standalone manual classes.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-graphql/fetch-schema-required": recovery({
    cause:
      "The fetch handler was configured without a prepared GraphQL schema, such as with Node-only schemaOptions.",
    userAction:
      "Provide a prepared GraphQLSchema in the schema option; compile code-first schemas before creating the fetch handler.",
    operatorAction:
      "Inspect createGraphQLFetchHandler configuration and move schemaOptions compilation outside the fetch transport.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "transports-graphql/fetch-subscriptions-unsupported": recovery({
    cause:
      "A subscription type is present in the schema supplied to the query/mutation-only fetch handler.",
    userAction:
      "Provide a schema without subscription fields, or use a subscription-capable transport such as Node GraphQLServer.",
    operatorAction:
      "Inspect the schema passed to createGraphQLFetchHandler; keep subscriptions on a separately supported transport.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "transports-graphql/yoga-disposal-failed": recovery({
    cause: "The GraphQL Yoga runtime failed while disposing plugin resources.",
    userAction: "Report the failed shutdown to the application operator.",
    operatorAction:
      "Inspect the shutdown cause, including any listener error. Reconcile resources left open by the failed cleanup before restarting.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  HYPERDRIVE_SMOKE_CHECK_FAILED: recovery({
    cause:
      "The repository Hyperdrive HTTP/SQL smoke verifier rejected a configuration or observed result.",
    userAction:
      "Inspect failed and not-run checks in the safe report. Reconcile the run UUID before deliberately starting another run.",
    operatorAction:
      "Verify the dedicated Worker, token, observer permissions and smoke schema. Preserve unverified deployment and certification claims.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "tx-drizzle/hyperdrive-transaction-failed": recovery({
    cause:
      "Request-owned PostgreSQL connection, transaction or cleanup failed at the Hyperdrive boundary.",
    userAction:
      "Do not replay automatically. A committed outcome must not be retried; reconcile an unknown outcome first.",
    operatorAction:
      "Inspect the redacted phase, outcome, aborted and cleanupFailed fields. For transaction failures, investigate application SQL and callback errors. Check binding or deadline configuration when implicated by the failing phase; acquire a fresh connection for any authorized new operation.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  CROCO_META_VITE_SSG_OUTPUT_CONFLICT: recovery({
    cause: "Multiple SSG routes map to the same static HTML output path.",
    userAction: "Remove or rename a conflicting SSG route before rebuilding.",
    operatorAction:
      "Inspect extensions.routes and extensions.outputPath; keep each SSG output path unique.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "meta-vite/server-action-forbidden-origin": recovery({
    cause: "The request Origin is not in the server action allowedOrigins list.",
    userAction: "Send the request from an allowed origin registered in allowedOrigins.",
    operatorAction:
      "Verify the request Origin header against the allowedOrigins configuration; requests without a verifiable Origin are rejected when an allowlist is set.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "meta-vite/server-action-duplicate-registration": recovery({
    cause: "Two server actions were registered under the same name.",
    userAction: "Rename one of the actions or remove the duplicate registration.",
    operatorAction:
      "Find every registration carrying the reported action name and keep a single one; the registry refuses ambiguous bindings instead of picking a handler.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "meta-vite/rsc-client-manifest-mismatch": recovery({
    cause: "The client and server RSC manifest versions do not match.",
    userAction: "Reload the page so the browser picks up the deployed client bundle.",
    operatorAction:
      "Rebuild the client and server bundles from the same manifest and deploy them together; a Flight request without the manifest header is reported as received 'missing'.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "warning",
  }),
  "meta-vite/rsc-client-reference-missing": recovery({
    cause:
      "A decoded Flight client reference has no matching browser module loaded in the client manifest.",
    userAction:
      "Report the missing reference; reloading or retrying the same request repeats the failure until the client bundle that owns it is deployed.",
    operatorAction:
      "Check the client manifest registration and browser module loading for the reported reference, then rebuild and deploy matching client and server artifacts.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    // BadRequest: the same category default as a malformed request, not the
    // deploy-level warning its sibling `rsc-client-manifest-mismatch` carries.
    severity: "info",
  }),
  "meta-vite/rsc-flight-not-acceptable": recovery({
    cause:
      "The route is declared as an RSC route but the runtime has no Flight encoder configured.",
    userAction: "Use a runtime that configures a Flight encoder for RSC routes.",
    operatorAction:
      "Register a Flight encoder (encodeFlight) on the render server instead of leaving the route without one.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "meta-vite/rsc-server-reference-unsupported": recovery({
    cause: "A Flight request carried a server reference this route does not support.",
    userAction: "Call the registered Server Action endpoint instead of passing a server reference.",
    operatorAction:
      "Route the client to the registered action path; unsupported server references fail explicitly rather than rendering silently.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "warning",
  }),
  "meta-vite/rsc-flight-encode-failed": recovery({
    cause: "The isolated Flight encoder process exited with a non-zero status.",
    userAction: "Retry the request; if it keeps failing, contact the service operator.",
    operatorAction:
      "Read the encoder detail from the problem extensions and the encoder logs. Fix the failing server component, then retry.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-flight-encode-timeout": recovery({
    cause: "The isolated Flight encoder exceeded its render budget for the route.",
    userAction:
      "Do not retry unchanged: the route will time out again until the operator fixes it.",
    operatorAction:
      "Inspect the reported route and timeoutMs for unbounded work in server components, resolve it, then retry the request. Raise the encode budget only after the route itself is bounded.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-flight-context-unsupported": recovery({
    cause:
      "The route needs runtime context values that the isolated Flight encoder cannot carry into its child process.",
    userAction:
      "Remove the runtime context from this request and retry, or serve the route without an isolated encoder.",
    operatorAction:
      "Either drop the context values the route reads and render from the request alone, or supply an encoder that renders in-process. Retrying with the same context fails again: the values cannot cross the child-process boundary.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-build-invalid": recovery({
    cause:
      "The RSC production build cannot be served: an entry or the client build record is missing, an entry was not created by the meta-vite helpers, or the client and server outputs come from different builds.",
    userAction: "Do not retry: the server refuses to start until the build is replaced.",
    operatorAction:
      "Read the artifact and reason extensions, rebuild client and server together with crocoMetaVitePlugin({ rsc: true }), and deploy the whole dist directory.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-route-not-in-build": recovery({
    cause: "A host route is rendered as RSC, but the built rsc entry does not declare that route.",
    userAction: "Do not retry: the route cannot render until host routes and the build agree.",
    operatorAction:
      "Declare the route in defineRscServerEntry() and rebuild, or remove it from the routes passed to RenderServer.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-build-value-unsupported": recovery({
    cause:
      "A runtime context or action input bound for the RSC build worker is not plain data, so structured clone would change it silently.",
    userAction: "Do not retry unchanged: the same value is refused again.",
    operatorAction:
      "Read the path extension and pass primitives, arrays or plain objects instead of functions, class instances, getters or cyclic values.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-build-worker-failed": recovery({
    cause: "A render or action threw inside the RSC build worker.",
    userAction: "Retry later; the operator has to fix the failing server code first.",
    operatorAction:
      "Read the operation, target and workerMessage extensions, fix the server component or action, and redeploy the build.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-build-worker-unavailable": recovery({
    cause: "The RSC build worker exited or was closed, so the build cannot render.",
    userAction: "Retry after the server restarts.",
    operatorAction:
      "Check the worker exit reason in the extensions and the server logs, then restart the server; loadRscBuild starts a new worker.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-initial-flight-incomplete": recovery({
    cause:
      "The browser could not read the document's streamed Flight payload to its end: the document finished loading before the block that ends it (reason ended-early, the response was cut off mid-render), or a block was not a base64 JSON string (reason unreadable-block).",
    userAction: "Reload the page.",
    operatorAction:
      "Check the server logs for an RSC HTML stream failure or a dropped connection on that request; the extensions record how many Flight blocks the browser read.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/rsc-build-action-not-found": recovery({
    cause: "The host called an action that the built rsc entry does not declare.",
    userAction: "Do not retry: the action does not exist in this build.",
    operatorAction:
      "Declare the action in defineRscServerEntry({ actions }) and rebuild, or fix the name passed to invokeAction.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meta-vite/node-request-origin-mismatch": recovery({
    cause:
      "The request names an origin other than the one this Node server was configured to answer for.",
    userAction: "Request the page through the site's public address.",
    operatorAction:
      "Check that the proxy forwards the public Host header and that the configured origin matches the address clients use.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "warning",
  }),
  "meta-vite/rsc-flight-encode-aborted": recovery({
    cause: "The client disconnected before the isolated Flight encoder finished.",
    userAction: "Reload the page to request the route again.",
    operatorAction:
      "Cancel the encoder child process on abort and check for clients that repeatedly drop connections, which would otherwise leak processes.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "meta-vite/rsc-encoder-entry-invalid-input": recovery({
    cause: "The encoder entry received an unusable route payload or component reference.",
    userAction: "Retry the request; a malformed payload needs a client fix.",
    operatorAction:
      "Check the reported reason against the route registry and the componentRef format '<module-path>#<exportName>'.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "meta-vite/rsc-client-build-id-invalid": recovery({
    cause: "The configured RSC client build id contains characters a header value cannot carry.",
    userAction: "Do not retry unchanged: the server configuration has to be fixed first.",
    operatorAction:
      "Replace the client build id passed to the render options with the build id the plugin recorded in croco-rsc-client-build.json (letters, digits, dot, underscore, dash).",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "research/survey-expired": recovery({
    cause: "The survey invitation expired before the response was submitted.",
    userAction: "Request a new survey invitation before retrying.",
    operatorAction: "Inspect the invitation expiry timestamp and invitation lifecycle.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  BILLING_STATUS_MAPPING_FAILED: recovery({
    cause: "Polar sent a valid subscription status that the billing contract cannot represent.",
    userAction: "Do not retry the unchanged webhook payload.",
    operatorAction:
      "Inspect rawStatus and eventType. Define a supported billing mapping before replaying the webhook.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "batch-qstash/publish-failed": recovery({
    cause: "The QStash provider rejected or failed the batch dispatch.",
    userAction:
      "Check the retryable extension before retrying. Correct invalid requests; use bounded backoff for transient provider failures.",
    operatorAction:
      "Inspect provider status and sanitized operation metadata. Verify credentials, quotas, and QStash availability before replaying the operation.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "tasks-qstash/publish-failed": recovery({
    cause: "The QStash provider rejected or failed the task publication.",
    userAction:
      "Check the retryable extension before retrying. Correct invalid requests; use bounded backoff for transient provider failures.",
    operatorAction:
      "Inspect provider status and sanitized operation metadata. Verify credentials, quotas, and QStash availability before replaying the operation.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "metering-upstash/upstream-failed": recovery({
    cause: "The Upstash Redis provider rejected or failed the metering operation.",
    userAction:
      "Check the retryable extension before retrying. Correct invalid requests; use bounded backoff for transient provider failures.",
    operatorAction:
      "Inspect provider status and sanitized operation metadata. Verify credentials, quotas, and Upstash Redis availability before replaying the operation.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "ratelimit-upstash/invalid-policy": recovery({
    cause:
      "The Upstash store received a policy for another algorithm or a refund call with a missing or incompatible receipt.",
    userAction:
      "Contact the application operator to correct the policy or refund call before retrying.",
    operatorAction:
      "Check the storeType extension and match the policy algorithm to the store. Refund only with the refundReceipt from the original successful check. Skip the refund if the result has no receipt.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "ratelimit-upstash/upstream-failed": recovery({
    cause: "The Upstash Redis provider rejected or failed the rate-limit operation.",
    userAction:
      "Check the retryable extension before retrying. Correct invalid requests; use bounded backoff for transient provider failures.",
    operatorAction:
      "Inspect provider status and sanitized operation metadata. Verify credentials, quotas, and Upstash Redis availability before replaying the operation.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  LAST_OWNER_CANNOT_BE_REMOVED: recovery({
    cause: "Removing this member would leave the tenant without an owner.",
    userAction: "Transfer ownership to another member before removing the current owner.",
    operatorAction:
      "Check the tenant membership and ownership transfer workflow; preserve at least one owner.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "create-croco-app/pnpm-unavailable": recovery({
    cause: "pnpm is unavailable for generated workspace installation.",
    userAction:
      "Install pnpm and rerun generation, or use --no-install and install dependencies manually.",
    operatorAction:
      "Inspect the command and stage extensions and the local pnpm diagnostic output. Verify registry access and supported tooling versions.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "create-croco-app/dependency-install-failed": recovery({
    cause: "pnpm failed to install generated workspace dependencies.",
    userAction:
      "Run the reported diagnostic command, correct the installation error, and rerun generation.",
    operatorAction:
      "Inspect the command and stage extensions and the local pnpm diagnostic output. Verify registry access and supported tooling versions.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "create-croco-app/lockfile-validation-failed": recovery({
    cause: "pnpm failed to validate the generated workspace lockfile.",
    userAction: "Reconcile generated manifests with pnpm-lock.yaml and rerun generation.",
    operatorAction:
      "Inspect the command and stage extensions and the local pnpm diagnostic output. Verify registry access and supported tooling versions.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "protocols-core/contract-graph-diagnostics": recovery({
    cause:
      "The collected contract graph contains blocking diagnostics, including route-contract validation errors and unsupported Zod majors.",
    userAction:
      "Correct the target identified by each diagnostic before generating contracts or starting the application.",
    operatorAction:
      "Inspect diagnostic codes, route IDs, and source locations. For contract-schema-unsupported-zod-major, replace the identified schema with a Zod 4 route contract schema.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "protocol-codegen/controller-project-jsx-runtime": recovery({
    cause:
      "Temporary JSX emission introduced diagnostics for the configured JSX factory or automatic runtime.",
    userAction:
      "Import the configured JSX factory (React by default), provide jsxFactory and jsxFragmentFactory bindings, or configure jsxImportSource with an installed automatic JSX runtime, then rerun code generation.",
    operatorAction:
      "Inspect the source diagnostics and tsconfig reported before module output; correct the JSX runtime configuration and verify the selected runtime dependency.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-input-budget-exceeded": recovery({
    cause:
      "The serialized question, allowed definitions and choices exceeded the input byte budget.",
    userAction:
      "Shorten the question or narrow its authorized analysis choices before submitting again.",
    operatorAction:
      "Inspect maxInputBytes and the serialized definition and choice payload; reduce its size before another proposal.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-invalid-facts": recovery({
    cause: "The registered facts projector returned values outside the supported fact contract.",
    userAction: "Report the failed analysis to the operator before requesting another execution.",
    operatorAction:
      "Correct the facts projector to return a nonempty array of at most 32 labeled facts with bounded decimal numeric strings or null values; validate it with sanitized fixtures.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "analytics-core/analysis-invalid-limits": recovery({
    cause:
      "A configured input, output, token, time or concurrency limit was not a positive safe integer.",
    userAction: "Ask the operator to correct the analysis limit configuration.",
    operatorAction:
      "Configure maxInputBytes, maxOutputBytes, maxOutputTokens, maxTimeMs and maxConcurrency as positive safe integers before constructing the service.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-invalid-registration": recovery({
    cause:
      "The analysis registrations contained duplicate IDs, exceeded their bound or contained an invalid JSON plan.",
    userAction: "Ask the operator to correct the registered analysis choices.",
    operatorAction:
      "Register at most 32 choices with unique IDs and finite plain JSON plans; validate registrations before accepting questions.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-question-blocked": recovery({
    cause: "The question content was rejected by the configured content policy.",
    userAction: "Remove personal or sensitive content from the question before submitting again.",
    operatorAction:
      "Inspect the prepareQuestion content policy with sanitized fixtures; keep rejected question content out of model requests and logs.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "analytics-core/analysis-settlement-failed": recovery({
    cause: "The model invocation's usage receipt settlement failed.",
    userAction:
      "Ask the operator to recover the preserved usage receipt; do not resubmit the question or request another inference to recover settlement.",
    operatorAction:
      "Repair the idempotent receipt sink and call the preserved server-side AnalysisSettlementProblem.resume() to settle the same invocationId without repeating inference. The recovery handle is process-local; applications must retain durable receipt references and status through their existing execution boundary for restart recovery.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "analytics-core/analysis-cancelled": recovery({
    cause: "The growth analysis was cancelled by its AbortSignal or exceeded its model deadline.",
    userAction:
      "Submit the question again after the cancellation reason is cleared and the prior invocation has settled.",
    operatorAction:
      "Inspect the cancellation signal, deadline, active invocation and usage receipt before starting another inference.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-invalid-json": recovery({
    cause: "The model response was not valid JSON.",
    userAction:
      "Request another proposal only after the response contract is checked; another inference may incur usage.",
    operatorAction:
      "Check the model response schema and parser with sanitized fixtures, then reconcile the usage receipt before another inference.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-invalid-plan": recovery({
    cause:
      "The supplied plan or model selection did not match the authorized finite JSON plan contract.",
    userAction:
      "Correct the supplied plan or request a new proposal after its response contract is checked.",
    operatorAction:
      "Inspect the plan shape, registered choice IDs and authorization binding with sanitized fixtures; reconcile the usage receipt before another inference.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-invalid-usage": recovery({
    cause: "The provider response did not satisfy the known, estimated or unknown usage contract.",
    userAction: "Ask the operator to reconcile usage before requesting another proposal.",
    operatorAction:
      "Correct provider usage mapping and retain the invocation receipt for reconciliation; do not assume unknown usage is zero.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-invalid-completion": recovery({
    cause: "The provider response did not satisfy the supported completion contract.",
    userAction: "Request another proposal only after the provider completion mapping is corrected.",
    operatorAction:
      "Inspect completion status mapping with sanitized fixtures and reconcile the usage receipt before another inference.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "analytics-core/analysis-output-budget-exceeded": recovery({
    cause: "The model output exceeded the configured byte or token budget.",
    userAction:
      "Request a bounded proposal after the operator checks the output limits; another inference may incur usage.",
    operatorAction:
      "Inspect response bytes, output tokens and configured limits, then reconcile the usage receipt before another inference.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "tx-core/join-timeout-unsupported": recovery({
    cause:
      "The nested operation would join its enclosing transaction, which cannot enforce an independent timeout.",
    userAction:
      "Remove every source of the joined timeout, including the per-run timeout and TxManager.defaultTimeout when configured; use a supported savepoint or set the deadline on the enclosing transaction if a timeout is required.",
    operatorAction:
      "Check the effective timeout source, nesting strategy, and adapter savepoint support; configure the manager without defaultTimeout for untimed joins.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  CLOUDFLARE_TASK_QUEUE_PUBLISH_UNCONFIRMED: recovery({
    cause: "The dispatcher could not confirm whether the native Queue accepted the message.",
    userAction: "Reconcile the dispatch before republishing.",
    operatorAction:
      "Correlate the dispatch ID with delivery and execution evidence. For a deduplicated republish, confirm that the original execution record remains available in the same store and reuse the original application-supplied key and payload with the same application, queue, tenant, task, and idempotency policy. If the key or record is unavailable, confirm non-acceptance or use independent effect deduplication before republishing.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "engagement-core/contact-policy-acceptance-unknown": recovery({
    cause: "Provider acceptance could not be durably confirmed for a contact policy reservation.",
    userAction:
      "Do not automatically resend the message or refund the contact budget; request operator reconciliation.",
    operatorAction:
      "Verify provider evidence, then call ContactPolicy.reconcile with the evidence reference, actor, and reason. Record accepted execution IDs or release the reservation only when evidence confirms non-acceptance; expiry alone must not refund the budget.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metering-upstash/automatic-deserialization-enabled": recovery({
    cause: "The injected Upstash Redis client deserialized a Lua-returned JSON string.",
    userAction: "Retry after the Redis client is configured with automaticDeserialization: false.",
    operatorAction:
      "Construct the injected @upstash/redis instance with automaticDeserialization: false.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "ratelimit/invalid-policy": recovery({
    cause:
      "A rate-limit policy or client identification setting is invalid, or the policy algorithm is incompatible with the store.",
    userAction:
      "Correct the configuration reported in the validation details before retrying. Contact the application operator if they own the configuration.",
    operatorAction:
      "Check the reported field, including trustedProxyHops for client identification. If the algorithms differ, align the rate-limit policy with the store.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "ratelimit-core/duplicate-default-policy": recovery({
    cause: "Unrelated controllers declared the same implicit rate-limit policy name.",
    userAction:
      "Assign a distinct explicit @RateLimit policy to each unrelated handler, or explicitly share one policy.",
    operatorAction:
      "Inspect the named classes and policy, then add explicit policy names before restarting the application.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "metrics/page-performance/source-mismatch": recovery({
    cause:
      "The page performance executor could not bind its scoped source to the selected snapshot, or the reader returned a mismatched revision, distribution, or coverage.",
    userAction: "Report the unavailable page performance report.",
    operatorAction:
      "Check that the registered source, authorized snapshot, and reader revision agree. Validate the returned metric populations, grouping, and coverage before retrying.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "metrics-core/read-cancelled": recovery({
    cause: "The metric read was cancelled by its trusted or invocation AbortSignal.",
    userAction: "Retry the read after the cancellation reason is cleared.",
    operatorAction: "Inspect the cancellation signal and invocation lifecycle.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "metrics-core/read-timeout": recovery({
    cause: "The metric read exceeded its authorized invocation time budget.",
    userAction: "Retry after read latency or the authorized time budget has been reviewed.",
    operatorAction:
      "Inspect authorization, report reader, and executor latency against the effective time budget; retain concurrency slots until pending work settles.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "workflow-core/workflow-execution-in-progress": recovery({
    cause: "Another invocation owns a pending or running workflow with the same idempotency key.",
    userAction: "Retry the same request after the owning execution finishes.",
    operatorAction:
      "Inspect the execution status and reconcile abandoned executions before retrying.",
    retryability: "retryable",
    redactionPolicy: "operator-only",
    severity: "warning",
  }),
  "workflow-core/workflow-execution-failed": recovery({
    cause: "The workflow matched a previously failed or timed-out execution.",
    userAction: "Inspect the original failure before requesting an explicit replay.",
    operatorAction:
      "Resolve the persisted failure and reconcile possible side effects before replaying.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "workflow-core/workflow-execution-cancelled": recovery({
    cause: "The parent workflow was cancelled before a dispatch or completion boundary.",
    userAction:
      "Inspect the cancelled execution before deliberately starting a new workflow with a fresh idempotency key.",
    operatorAction:
      "Reconcile outcomes of already dispatched tasks before starting again; cancellation does not abort or compensate them.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "info",
  }),
  CROCO_SAAS_PROFILE_MISMATCH: recovery({
    cause: "The generated profile and requested profile do not match.",
    userAction: "Select the generated profile or correct the explicit profile override.",
    operatorAction: "Compare the generated manifest with the requested profile override.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "idempotency-core/execution-indeterminate": recovery({
    cause:
      "The idempotent handler completed its side effects but the coordinator could not persist the result.",
    userAction:
      "Do not retry with the same idempotency key; check the external system for the completed outcome.",
    operatorAction:
      "Inspect the idempotency store failure and reconcile the completed side effects before clearing the record.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "idempotency-core/processing-lease-unsupported": recovery({
    cause:
      "The configured idempotency store has not declared independent processing lease support.",
    userAction: "Do not retry until the store supports the processing lease contract.",
    operatorAction:
      "Implement leaseMs independently of ttlMs, verify the store conformance suite, and declare processingLeaseVersion: 1.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "notifications-core/task-result-invalid": recovery({
    cause: "A completed notification task contains invalid persisted provider delivery evidence.",
    userAction:
      "Do not retry the unchanged delivery or resend automatically; report the execution ID to the service operator.",
    operatorAction:
      "Inspect and reconcile the persisted task result against the original provider delivery before repairing the record.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "access-core/invalid-provider-result": recovery({
    cause: "AccessProvider.check() returned a result without a supported authoritative decision.",
    userAction:
      "Do not retry the unchanged operation; report the access provider and version to the service operator.",
    operatorAction:
      "Fix or upgrade the AccessProvider implementation so check() returns allow, deny, or abstain with the matching compatibility boolean.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "warehouse-postgres/metrics-currency-mismatch": recovery({
    cause:
      "Persisted metrics movements use inconsistent currencies, or differ from the starting snapshot currency.",
    userAction:
      "Do not use retention results until the inconsistent source data has been reviewed.",
    operatorAction:
      "Inspect tenantId, period, movementIndex, field, expectedCurrency and actualCurrency in the operator-only extensions; reconcile the source records without relabeling amounts or applying implicit currency conversion.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "warehouse-postgres/metrics-row-invalid": recovery({
    cause: "A persisted PostgreSQL metrics row failed validation or decoding.",
    userAction: "Do not retry until the invalid persisted metrics row has been corrected.",
    operatorAction:
      "Use traces and logs to identify the invalid column, then repair or remove the persisted metrics row.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "testing-resources/missing-live-dependency": recovery({
    cause:
      "A PostgreSQL or Redis test resource was started without its required optional live driver.",
    userAction:
      "Run the exact command in extensions.installCommand, then retry the live-resource test.",
    operatorAction:
      "Inspect extensions.dependency and extensions.resourceKind, install the matching optional peer dependencies, and confirm Docker is available before retrying.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "audit-core/client-ip-policy-invalid": recovery({
    cause:
      "AuditInterceptor received trustedProxyHops outside the nonnegative safe-integer domain.",
    userAction:
      "Ask the operator to correct the audit client IP policy before the application is started again.",
    operatorAction:
      "Set trustedProxyHops to a nonnegative safe integer, then reconstruct AuditInterceptor and restart the service.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "batch-core/invalid-chunk-size": recovery({
    cause:
      "The batch Step or QStash execution configured chunkSize outside the positive safe-integer domain.",
    userAction: "Set chunkSize to a positive safe integer, then restart the batch execution.",
    operatorAction:
      "Inspect receivedChunkSize and the Step or QStash execution configuration before restarting execution.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "create-croco-app/generated-dependency-range-missing": recovery({
    cause:
      "The create-croco-app package metadata does not declare the generated dependency range required for application scaffolding.",
    userAction:
      "Reinstall create-croco-app after its package metadata has been corrected; do not retry with the unchanged package.",
    operatorAction:
      "Set the workspace catalog range, run pnpm package-manifests:write, rebuild or publish create-croco-app, and verify crocoGeneratedAppDependencies before retrying.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "auth-clerk/unexpected-tenant-mapping-claim": recovery({
    cause: "TenantMappingStore.claim() returned a result outside the supported claim contract.",
    userAction:
      "Do not retry the unchanged operation; report the tenant mapping store and version to the service operator.",
    operatorAction:
      "Fix or upgrade the TenantMappingStore implementation so claim() returns created or existing with the authoritative tenant ID.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "framework-context/container-provider-cleanup-failed": recovery({
    cause:
      "One or more provider destructors failed after provider registrations changed. Every unowned value selected for cleanup was attempted once.",
    userAction:
      "Do not retry the operation to recover failed cleanup. Ask the operator to release any resources left open.",
    operatorAction:
      "Inspect current registrations, cleanupFailureCount and every original failure in the native AggregateError cause. Release remaining resources and repair destructors before further registration changes.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "framework-context/container-reset-failed": recovery({
    cause:
      "One or more provider destructors failed during synchronous container reset. All registrations were cleared after every tracked instance was attempted.",
    userAction:
      "Do not retry reset to recover failed cleanup; its registrations are already cleared. Ask the operator to release any resources left open.",
    operatorAction:
      "Inspect cleanupFailureCount, omittedCleanupFailureCount and cleanupFailures; truncated messages are marked, and the AggregateError cause retains every original failure. Release remaining resources and repair destructors before reusing the container.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "framework-context/request-scope-disposed": recovery({
    cause:
      "A request provider was resolved or an instance was tracked after its request scope began cleanup.",
    userAction:
      "Capture the values needed by background work while the request scope is active and pass them explicitly.",
    operatorAction:
      "Inspect waitUntil and other asynchronous continuations for request provider access after Context.run() settles; do not reuse disposed provider instances.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "framework-context/shutdown-hook-registration-closed": recovery({
    cause:
      "Shutdown hook registration was attempted after the current manager started shutting down.",
    userAction:
      "Reset ShutdownManager, acquire the new manager, and register hooks before its shutdown starts.",
    operatorAction:
      "Register services and decorators during bootstrap, and do not reuse a manager reference after reset.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "framework-config/runtime-env-preset-boundary": recovery({
    cause:
      "A selected runtime env preset exposed a client variable without the configured `clientPrefix` (`NEXT_PUBLIC_` by default) or exposed a server variable with that prefix.",
    userAction:
      "Match client keys to the configured `clientPrefix`, keep that prefix out of server keys, or remove the incompatible preset, then retry configuration validation.",
    operatorAction:
      "Inspect `clientPrefix`, the reported preset section, and variable name; keep variables with the configured prefix in client and private variables in server.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "framework-module/lifecycle-cancelled": recovery({
    cause: "A parent AbortSignal cancelled the module lifecycle hook before it completed.",
    userAction:
      "Retry only when the cancellation reason permits it and the lifecycle operation is safe to repeat.",
    operatorAction:
      "Inspect the parent cancellation reason and propagate AbortSignal support through cancellable lifecycle work.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "warning",
  }),
  "framework-module/lifecycle-deadline-exceeded": recovery({
    cause: "The module lifecycle hook did not complete before its absolute deadline.",
    userAction:
      "Retry only when the lifecycle operation is safe to repeat and the service has enough time to complete it.",
    operatorAction:
      "Inspect the slow lifecycle hook, reduce its work or increase the deadline, and preserve cancellation propagation.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "framework-module/registration-lifecycle-conflict": recovery({
    cause:
      "Module registration was attempted while the registry was initializing, initialized, or shutting down.",
    userAction:
      "Call CrocoModule.shutdown() or CrocoModule.reset(), then register and initialize the new module graph.",
    operatorAction:
      "Inspect module lifecycle ownership and ensure graph registration occurs only while the registry is idle.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "auth-clerk/webhook-delivery-failed": recovery({
    cause:
      "The idempotency store contains a terminal failure for this Clerk deliveryId and eventType.",
    userAction:
      "Do not replay the delivery until the stored failure cause has been verified and corrected.",
    operatorAction:
      "Inspect the stored delivery result and preserved cause for the reported deliveryId and eventType, correct the mutation failure, then decide whether to clear or replay the record after idempotencyTtlMs expires.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "auth-clerk/webhook-delivery-in-flight": recovery({
    cause:
      "Another worker currently owns the Clerk delivery reservation for this deliveryId and eventType.",
    userAction:
      "Retry the same delivery after the active worker completes or after the configured processingLeaseMs expires.",
    operatorAction:
      "Inspect concurrent worker state for the reported deliveryId and eventType. Set processingLeaseMs above the handler's maximum runtime; after lease expiry, retry only when the handler prevents duplicate external side effects.",
    retryability: "retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "ai-usage/record-failed": recovery({
    cause:
      "The provider completed billable work, but the application could not record its usage in the metering ledger.",
    userAction:
      "Hand the opaque failure reference to an operator; do not invoke the provider again for the same request.",
    operatorAction:
      "Recover the metering dependency, then replay the preserved usage receipt with the same idempotency key without repeating the provider call.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  IMPERSONATION_LIFECYCLE_PUBLICATION_PENDING: recovery({
    cause:
      "The impersonation session mutation committed, but its lifecycle event remains pending at the reported publish, acknowledge, or predecessor stage.",
    userAction:
      "Do not repeat a failed start request. An end request may be retried with the same session and authenticated actor; ask the service operator to reconcile the pending lifecycle event if it remains pending.",
    operatorAction:
      "Inspect the Problem reconciliationState and stage, call getLifecycleDiagnostics() to confirm reconciliation_required, then call publishPendingEvents() to replay and acknowledge the stored intent.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "billing/checkout-idempotency-drift": recovery({
    cause:
      "The generated billing drill detected more than one committed checkout after response-loss retries completed.",
    userAction:
      "Do not retry checkout again; report the affected checkout intent for investigation and reconciliation.",
    operatorAction:
      "Inspect the checkout idempotency key, provider attempts, and committed records, then reconcile duplicate checkout state before resuming the flow.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "preset-node/lifecycle-conflict": recovery({
    cause: "start() was called on a Node entry that is closing or already closed.",
    userAction: "Wait for closure to finish, then create a new entry to start another server.",
    operatorAction: "Inspect Node entry ownership and the ordering of start() and close() calls.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "preset-node/lifecycle-io-failed": recovery({
    cause: "The Node server failed while starting or closing an entry.",
    userAction: "Retry only after the server or socket failure has been investigated.",
    operatorAction: "Inspect the preserved cause and the reported lifecycle operation.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "auth-core/invalid-route-metadata-target": recovery({
    cause:
      "An authentication guard received a route metadata target that was neither an object nor a function.",
    userAction:
      "Do not retry the unchanged request; ask the service operator to correct the route metadata configuration.",
    operatorAction:
      "Inspect the route adapter metadata target and ensure it returns the controller object or constructor before handling requests.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "create-croco-app/unsupported-node-version": recovery({
    cause: "The detected Node.js version is outside the supported generated-app toolchain train.",
    userAction: `Install and activate Node.js ${VERSIONS.node} with \`nvm install ${VERSIONS.node} && nvm use ${VERSIONS.node}\`, then rerun the command.`,
    operatorAction: `Compare the reported actual Node.js version with the supported Node.js ${VERSIONS.node} train and verify the active version-manager configuration.`,
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "frontend-react/experiment-delivery-failed": recovery({
    cause:
      "Delivery admission changed the frozen decision, or the private receipt transport failed.",
    userAction:
      "Keep fallback on failed admission; preserve an already delivered screen when exposure reporting fails.",
    operatorAction:
      "Inspect the authenticated admission response and receipt endpoint. Retry only observation with the same display identity after recovery; never replay a completed purchase or benefit command.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "frontend-react/page-data-unavailable": recovery({
    cause:
      "A component required page data, but PageDataProvider was missing or its data value was undefined.",
    userAction:
      "Do not retry the unchanged render; ensure the component is inside PageDataProvider with a defined data value.",
    operatorAction:
      "Inspect the SSR and hydration entrypoint, then wire PageDataProvider with the route page data before rendering the component.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "testing/test-clock-overlap": recovery({
    cause: "A drain overlaps another operation on the same TestClock.",
    userAction:
      "Complete any external work the drain awaits before awaiting the active operation. Check clock.now and which callbacks ran before retrying an advance.",
    operatorAction:
      "Use clock.sleep() for delays inside scheduled callbacks. If a callback tried to drive the clock and failed, correct it and rerun the test with a fresh clock.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "testing/contract-generation-unsupported": recovery({
    cause:
      "Automatic contract-case generation encountered a schema shape outside its deterministic supported subset.",
    userAction:
      "Use supported Zod constructs or provide a caller-owned arbitrary for the unsupported schema.",
    operatorAction:
      "Inspect the reported schema path and shape, then replace it with a supported contract or supply an explicit arbitrary.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "testing/contract-invariant-failed": recovery({
    cause:
      "A generated or replayed case violated its route classification, response contract, shrink reproduction, or serialization invariant.",
    userAction:
      "Reproduce the saved counterexample with its seed and path after the contract runner or route behavior is corrected.",
    operatorAction:
      "Inspect the failure artifact, route classification, executor observation, and shrink path to locate the violated invariant.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "testing/contract-runtime-mismatch": recovery({
    cause:
      "Runtime observations disagree with each other or with the declared capability and trace-propagation contracts.",
    userAction:
      "Use a runtime build whose observed behavior matches the route and capability manifests before retrying the comparison.",
    operatorAction:
      "Compare the reported runtime observations, lifecycle capability manifests, stable headers, and trace propagation evidence.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "testing/contract-execution-failed": recovery({
    cause: "The contract executor threw an unexpected non-Problem failure while exercising a case.",
    userAction:
      "Reproduce the saved counterexample only after the executor or underlying runtime failure is diagnosed.",
    operatorAction:
      "Inspect the failure artifact and runtime logs, then convert expected failures into declared Problems or repair the executor boundary.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metering/billable-usage-journal-required": recovery({
    cause:
      "A meter declares billing as required, but MeterRegistry validation cannot find a persistent BillableUsageJournal.",
    userAction:
      "Do not retry with the same configuration; connect a persistent journal or change the meter billing contract first.",
    operatorAction:
      "Configure a persistent BillableUsageJournal before loadAll, lazy meter lookup, or registration validates a billing-required meter.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metering-drizzle/duplicate-meter-definitions": recovery({
    cause:
      "The meters table holds several rows for one (tenant_id, meter_id), so the meter definition migration cannot create its unique index.",
    userAction:
      "Do not rerun the migration until the duplicate meter definitions are resolved; it fails the same way each time.",
    operatorAction:
      "Use extensions.duplicates to find each duplicated (tenant_id, meter_id), inspect those rows in the meters table to choose one to keep, delete the others, then rerun the migration.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "meter/invalid-column-mapping": recovery({
    cause:
      "A meterSchema field references a column outside the configured meterTable or shares its target with another field.",
    userAction:
      "Do not retry unchanged configuration; correct the meterSchema mapping before creating the repository.",
    operatorAction:
      "Read the meterSchema field named in detail and map it to a distinct corresponding meterTable column. Table property names may differ from MeterTable keys.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metering-drizzle/invalid-meter-definition": recovery({
    cause:
      "A meter definition passed to save, or a meter row read from the meters table, has a billing, aggregation, or unit value outside the meter contract.",
    userAction:
      "Do not retry with the same meter definition; register the meter with a supported billing, aggregation, and unit.",
    operatorAction:
      "Use the tenantId, meterId, field, and receivedValue extensions to correct the registration or the stored row.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "retry-core/success-hook-failed": recovery({
    cause:
      "The business callback completed successfully, but its onSuccess observation hook failed afterward.",
    userAction:
      "Do not repeat the business operation from this failure; report the hook failure while preserving the successful callback outcome.",
    operatorAction:
      "Inspect the original cause and repair the named onSuccess listener or telemetry path without replaying the completed callback.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "migration-runner/history-drift": recovery({
    cause:
      "Recorded migration history no longer matches the available migration files by stable id and name.",
    userAction:
      "Restore the original migration file identity or ask an operator to perform an explicitly verified history repair.",
    operatorAction:
      "Compare the checkpoint rows with version-controlled migration files, restore missing or renamed files when possible, and repair history only after verifying the deployed schema.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "migration-runner/invalid-target": recovery({
    cause:
      "A rollback target is not a 14-digit migration id or does not appear in the applied checkpoint history.",
    userAction:
      "Use the full 14-digit id of an applied migration; inspect migrate status to confirm the target before retrying.",
    operatorAction:
      "Check migrate status and the checkpoint history, then rerun down with an applied migration id after confirming the intended rollback range.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "migration-runner/operation-plan": recovery({
    cause:
      "The operation order, provider support, or returned receipt could not verify the reviewed plan.",
    userAction: "Check the operation plan and provider before attempting another apply.",
    operatorAction:
      "Compare dependencies, supported operation modes, and recorded receipt identities with the reviewed plan. Reconcile the provider state before resubmitting an operation.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "tx-drizzle/rls-configuration-invalid": recovery({
    cause:
      "A PostgreSQL RLS helper received malformed static identifier or setting-key configuration.",
    userAction: "Ask the operator to correct the RLS configuration before retrying.",
    operatorAction:
      "Use the reported field name and the @croco/tx-drizzle RLS contract to correct the configuration, then restart the service.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "tx-drizzle/rls-debug-logging-failed": recovery({
    cause: "Requested RLS debug logging could not initialize or write its diagnostic event.",
    userAction: "Ask the operator to restore the configured logger before retrying.",
    operatorAction:
      "Provide an RlsLogger or register the framework Logger, then verify its info() output path before retrying the transaction.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-http/graceful-shutdown-configuration": recovery({
    cause: "Graceful shutdown was configured with a non-finite total or event-bus drain timeout.",
    userAction:
      "Ask the operator to correct the graceful shutdown timeout configuration before reconstructing the HTTP application.",
    operatorAction:
      "Set timeoutMs and eventBusDrainTimeoutMs to finite numbers, then reconstruct the middleware or controller before retrying shutdown.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-http/graceful-shutdown-timeout": recovery({
    cause:
      "Graceful shutdown did not finish a phase before that phase's configured deadline elapsed.",
    userAction:
      "Wait for the stalled shutdown phase to be investigated before retrying; active requests or cleanup work may still be settling.",
    operatorAction:
      "Inspect the reported phase, timeoutMs, and elapsedMs extensions, then investigate slow request handlers, event-bus draining, or shutdown hooks.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-http/diagnostics-invalid-configuration": recovery({
    cause:
      "The operational diagnostics endpoint was configured with an invalid response-size limit.",
    userAction: "Ask the operator to correct the service configuration before retrying.",
    operatorAction:
      "Set recentErrorLimit to a finite nonnegative safe integer and messageLimit to a finite positive safe integer, then restart the service.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-http/body-limit-invalid-configuration": recovery({
    cause: "The HTTP body-limit middleware was configured with an invalid byte boundary.",
    userAction: "Ask the operator to correct the service configuration before retrying.",
    operatorAction:
      "Set the body-limit value to a finite, nonnegative safe integer and restart the service.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "telemetry-sdk-node/batch-configuration-invalid": recovery({
    cause:
      "BatchSpanProcessor tuning violates the telemetry timeout, queue-size, or export-batch contract.",
    userAction:
      "Ask the operator to correct the telemetry batch configuration before restarting the service.",
    operatorAction:
      "Use the reported field and constraint to set batchTimeout within 0..2147483647, batchCount and batchSize within 1..2147483647, and batchSize no greater than batchCount.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "telemetry-sdk-node/force-flush-timeout-invalid": recovery({
    cause: "Telemetry forceFlush received an invalid millisecond timeout.",
    userAction:
      "Retry forceFlush with an integer from 1 through 2147483647 milliseconds or omit the timeout to use 30 seconds.",
    operatorAction:
      "Correct the timeout at the caller before invoking TelemetryRuntime.forceFlush().",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "telemetry-sdk-node/shutdown-timeout": recovery({
    cause:
      "The OpenTelemetry SDK did not complete exporter teardown within the configured shutdown deadline.",
    userAction:
      "Do not reinitialize telemetry yet; retry shutdown after the stalled exporter or SDK teardown has been investigated.",
    operatorAction:
      "Inspect exporter and SDK shutdown diagnostics for the reported timeoutMillis, then retry shutdown() to rejoin the same pending teardown before reinitializing.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "telemetry-sdk-node/shutdown-timeout-invalid": recovery({
    cause: "Telemetry shutdown received a timeout outside the supported integer millisecond range.",
    userAction: "Retry shutdown with an integer timeout from 1 through 2147483647 milliseconds.",
    operatorAction:
      "Correct the shutdown timeout at the lifecycle owner before invoking TelemetryRuntime.shutdown().",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "transports-graphql/body-limit-invalid-configuration": recovery({
    cause: "The GraphQL server was configured with an invalid request body byte boundary.",
    userAction: "Ask the operator to correct the service configuration before retrying.",
    operatorAction:
      "Set maxBodySizeBytes to a finite positive safe integer and restart the service.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  CROCO_HTTP_SECURITY_001: recovery({
    cause:
      "HTTP bootstrap validation found a generated or application app without the required security middleware set.",
    userAction:
      "Use an app build that registers security headers, CORS, body limit, and rate-limit middleware before first run.",
    operatorAction:
      "Add the missing @croco/transports-http middleware or keep securityValidation disabled only in an explicit local migration/testing fixture.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  CROCO_HTTP_MIDDLEWARE_001: recovery({
    cause:
      "HTTP middleware returned without a Response, without shortCircuit(reason), and without calling next() exactly once.",
    userAction: "Retry only after the service owner ships a middleware contract fix.",
    operatorAction:
      "Update the named @croco/transports-http middleware to return next(), await next() once, return a Response, or return shortCircuit(reason) for intentional termination.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  CROCO_HTTP_MIDDLEWARE_002: recovery({
    cause: "HTTP middleware attempted to resume the downstream pipeline more than once.",
    userAction: "Retry only after the service owner ships a middleware contract fix.",
    operatorAction:
      "Store the Response from a single next() call and reuse or transform it instead of calling next() again.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-http/security-middleware-validation": recovery({
    cause:
      "Compatibility metadata for the previous HTTP security middleware validation code. New runtime failures use CROCO_HTTP_SECURITY_001 and preserve this value as extensions.legacyCode.",
    userAction:
      "Migrate Problem.code matchers to CROCO_HTTP_SECURITY_001; use extensions.legacyCode only while rolling out compatibility changes.",
    operatorAction:
      "Update dashboards, alerts, and runbooks from transports-http/security-middleware-validation to CROCO_HTTP_SECURITY_001 before removing legacy-code matching.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "error",
  }),
  "transports-http/middleware-next-called-multiple-times": recovery({
    cause:
      "Compatibility metadata for the previous HTTP middleware multiple-next code. New runtime failures use CROCO_HTTP_MIDDLEWARE_002 and preserve this value as extensions.legacyCode.",
    userAction:
      "Migrate Problem.code matchers to CROCO_HTTP_MIDDLEWARE_002; use extensions.legacyCode only while rolling out compatibility changes.",
    operatorAction:
      "Update dashboards, alerts, and runbooks from transports-http/middleware-next-called-multiple-times to CROCO_HTTP_MIDDLEWARE_002 before removing legacy-code matching.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "transports-http/duplicate-route-definition": recovery({
    cause:
      "REST controller routes collide with each other or with an enabled built-in operational GET endpoint.",
    userAction:
      "Use an application build where controller routes have unique HTTP method and path combinations and GET or ALL routes avoid enabled built-in operational paths.",
    operatorAction:
      "Inspect the duplicate-route diagnostic for the conflicting controller method and the existing controller route or built-in operational endpoint, then rename the controller path or change its HTTP method.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "dataloader-core/invalid-configuration": recovery({
    cause:
      "The batch loader configured maxBatchSize outside the positive safe-integer or Infinity domain.",
    userAction: "Use an application build with a valid batch loader configuration.",
    operatorAction:
      "Set maxBatchSize to a positive safe integer or Infinity, then recreate the batch loader.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "dataloader-core/duplicate-loader-name": recovery({
    cause: "Two different batch loaders use the same name and scope within one request context.",
    userAction:
      "Use an application build where every batch loader has a unique name and scope combination.",
    operatorAction:
      "Inspect the name, scope, and dynamicScope extensions to find the conflicting batch loaders. Create each loader once and reuse it instead of recreating it per call, or give the conflicting loader a distinct name or scope.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "protocols-trpc/duplicate-procedure-name": recovery({
    cause: "Two controller routes resolve to the same tRPC domain and procedure name.",
    userAction:
      "Use an application build where every tRPC procedure has a unique domain and controller method name combination.",
    operatorAction:
      "Inspect the duplicate-procedure diagnostic for the existing and conflicting controller routes and their decorator source locations, then change one domain or controller method name.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "protocols-trpc/reserved-procedure-name": recovery({
    cause: "A controller route uses a native tRPC reserved word as its domain or procedure name.",
    userAction:
      "Use an application build whose tRPC domains and procedures avoid then, call and apply.",
    operatorAction:
      "Inspect the domain, procedureName and route source location, then rename the reserved domain or controller method before constructing the router.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metrics-core/subscription-pricing-unavailable": recovery({
    cause:
      "A subscription's immutable pricing reference is missing, unavailable, or belongs to another plan family.",
    userAction:
      "Supply the subscription's original immutable pricing reference and retry only after its retained price is available.",
    operatorAction:
      "Locate the missing pricingRef and restore its matching retained plan version for the subscription's plan family before recalculating MRR; never substitute the current plan price.",
    retryability: "not-retryable",
    redactionPolicy: "public",
    severity: "info",
  }),
  "metrics-billing/metric-dropped": recovery({
    cause:
      "Billing metrics could not be recorded because the referenced account, subscription, or plan evidence was missing.",
    userAction:
      "Restore the missing billing state identified by reason/resourceId, then replay the same billing event with the same event key.",
    operatorAction:
      "Use extensions.reason, tenantId, resourceId, and eventKey to rebuild the missing account, subscription, or plan before replay.",
    retryability: "conditional",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metrics-billing/repository-contract-unsupported": recovery({
    cause:
      "BillingEventHandler was constructed with a metrics provider that does not declare movement identity version 2.",
    userAction:
      "Do not retry with the unchanged provider; use a provider that implements the required identity contract.",
    operatorAction:
      "Upgrade warehouse-postgres with metrics-core and metrics-billing, or implement tenant-scoped historical primary-key lookups in the custom provider before declaring version 2.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "metrics-billing/invalid-order-payment-reason": recovery({
    cause:
      "A paid-order event omitted its authoritative payment reason or supplied an unsupported value.",
    userAction:
      "Enrich the event from authoritative provider data before replaying it; never default an unknown payment reason to a new subscription.",
    operatorAction:
      "Pause consumption, migrate queued or outbox paid-order events with authoritative payment reasons, deploy compatible producers and consumers together, then resume.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "notifications-fcm/configuration": recovery({
    cause: "FCM configuration or explicit credential selection is missing or invalid.",
    userAction:
      "Report the unavailable notification channel; retrying unchanged configuration cannot repair it.",
    operatorAction:
      "Validate the Firebase project ID and credential configuration, then redeploy before sending again.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "notifications-fcm/authentication": recovery({
    cause: "Firebase rejected provider credentials or platform authentication.",
    userAction:
      "Report the unavailable notification channel; do not retry the unchanged request automatically.",
    operatorAction:
      "Repair Firebase permissions or APNs credentials using provider diagnostics; keep credentials out of logs.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "notifications-fcm/validation": recovery({
    cause: "Canonical push content or its mapped Firebase payload is invalid.",
    userAction: "Correct the message content before sending again.",
    operatorAction:
      "Validate reserved data keys, payload size, TTL, and platform limits using sanitized fixtures; retain the endpoint.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "notifications-fcm/token-invalid": recovery({
    cause: "Firebase rejected an invalid or unregistered device token.",
    userAction: "Register a current device token through the application's endpoint lifecycle.",
    operatorAction:
      "Persist the terminal delivery event and invalidate the dispatched endpoint version; replay a saved dispatch to reconcile missing events after a store outage.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "notifications-fcm/sender-mismatch": recovery({
    cause:
      "The token belongs to a Firebase sender or project different from the configured credentials.",
    userAction: "Report the channel configuration mismatch before another send.",
    operatorAction:
      "Align the token vault scope, Firebase project, and provider credentials; retain the potentially valid endpoint.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "notifications-fcm/rate-limit": recovery({
    cause: "Firebase rejected the send because a message rate or quota limit was exceeded.",
    userAction:
      "Retry only under the application's bounded retry policy after the quota or rate limit recovers.",
    operatorAction:
      "Inspect Firebase quota and send rates, apply backoff, and retain the endpoint; FCM does not guarantee idempotency-key deduplication.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "notifications-fcm/timeout": recovery({
    cause: "The FCM send timed out and provider acceptance may be unknown.",
    userAction: "Retry only when the application accepts the risk of duplicate delivery.",
    operatorAction:
      "Inspect connectivity and apply bounded retry policy; retain the endpoint and account for FCM's lack of idempotency-key deduplication.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "notifications-fcm/unavailable": recovery({
    cause: "Firebase or its network connection was temporarily unavailable.",
    userAction:
      "Retry under the application's bounded retry policy when duplicate delivery risk is acceptable.",
    operatorAction:
      "Inspect upstream availability and connectivity, apply backoff, and retain the endpoint.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "notifications-fcm/upstream": recovery({
    cause: "FCM returned an unclassified failure whose retry safety is unknown.",
    userAction: "Report the failed notification for investigation before another send.",
    operatorAction:
      "Investigate through sanitized provider diagnostics; do not automatically retry or invalidate the endpoint.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "error",
  }),
  "notifications-resend/idempotency-conflict": recovery({
    cause: "Resend rejected reuse of an idempotency key for a different send request.",
    userAction:
      "Replay the original payload with the same key or use a new key for a changed send intent.",
    operatorAction: "Audit callers so each business send intent has one stable idempotency key.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "notifications-react-email/render-failed": recovery({
    cause:
      "A React Email component failed while producing deterministic HTML or plain text output.",
    userAction:
      "Do not retry unchanged message data; report the unavailable message so its email component can be corrected.",
    operatorAction:
      "Inspect the component implementation with redacted fixture data, correct the render failure, and redeploy before retrying.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "notifications-resend/missing-config": recovery({
    cause:
      "Required Resend configuration is absent or blank before provider readiness can be proven.",
    userAction: "Configure RESEND_API_KEY and a verified default sender, then rerun diagnostics.",
    operatorAction:
      "Check deployment env/config injection and verify diagnostics do not expose the raw key.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "notifications-resend/retryable-upstream": recovery({
    cause: "Resend returned a transient status, rate limit, or network timeout.",
    userAction: "Retry with the same idempotency key when the send intent is unchanged.",
    operatorAction:
      "Check Resend status, rate limits, and retry-after/upstream status in telemetry.",
    retryability: "retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "notifications-resend/terminal-upstream": recovery({
    cause: "Resend rejected the request with a non-retryable upstream failure.",
    userAction:
      "Do not retry unchanged input; correct the API key, domain, sender verification, or request content.",
    operatorAction:
      "Inspect redacted upstream code/status and fix provider configuration before retrying.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "events-tx/inbox-claim-conflict": recovery({
    cause: "An inbox completion request no longer owns the processing attempt it started.",
    userAction:
      "Acquire a new inbox claim before retrying processing; discard the stale completion when a new claim cannot be acquired.",
    operatorAction:
      "Inspect concurrent writes, idempotency keys, and uniqueness constraints, then verify workers complete only the attempt they claimed.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "events-tx/inbox-processing-in-progress": recovery({
    cause: "Another delivery owns the inbox processing lease for this consumer and key.",
    userAction:
      "Retry after extensions.lockedUntil; if it is absent, wait for operator reconciliation of the legacy processing record.",
    operatorAction:
      "Check the inbox lease and outbox claim. Reconcile a processing record without a lease before redelivery.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "search-core/sync-identity-conflict": recovery({
    cause:
      "The event envelope tenant or document identity conflicts with context.tenantId, payload.id, or payload.tenantId.",
    userAction: "Correct the conflicting event or execution context, then replay the event.",
    operatorAction:
      "Use extensions.source to identify the conflicting field and verify envelope-authoritative tenant and document identity propagation.",
    retryability: "conditional",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "search-core/operation-aborted": recovery({
    cause:
      "The caller's AbortSignal was already aborted or became aborted while the search operation was in flight.",
    userAction:
      "Handle the cancellation and retry only when the operation is still needed, using a new non-aborted AbortSignal.",
    operatorAction:
      "Inspect the caller cancellation source and extensions.operation; do not treat the cancellation as an input-validation failure.",
    retryability: "conditional",
    redactionPolicy: "public",
    severity: "info",
  }),
  "search-meilisearch/task-canceled": recovery({
    cause: "Meilisearch canceled the provider task before the requested mutation completed.",
    userAction:
      "Do not retry automatically; submit a new mutation only after the cancellation cause is understood and repeating the operation is safe.",
    operatorAction:
      "Inspect the Meilisearch task and provider diagnostics using extensions.operation, extensions.indexName, and extensions.documentId, then correct the cancellation cause before reissuing the mutation.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "search-core/searchable-index-conflict": recovery({
    cause: "More than one searchable metadata declaration owns the same index name.",
    userAction: "Give every searchable declaration a unique index name, then restart registration.",
    operatorAction:
      "Use extensions.declarations to find both conflicting source locations and remove or rename one declaration.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "search-core/transform-registration-conflict": recovery({
    cause: "More than one search transform adapter claims the same runtime ID.",
    userAction: "Remove or rename the conflicting adapter registration, then restart registration.",
    operatorAction:
      "Use extensions.id and the registered and attempted suffixes to locate the conflicting adapters and keep one owner for the ID.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "tasks-sqs/invalid-configuration": recovery({
    cause:
      "SQS publisher or Lambda consumer configuration is missing or invalid before message processing.",
    userAction:
      "Correct the publisher queue URL, region and FIFO settings or the consumer queue ARN, together with the server-owned tenant authority. Reconstruct the affected dispatcher or Lambda handler; do not retry unchanged configuration.",
    operatorAction:
      "Use extensions.field to locate the invalid setting and validate the publisher or consumer configuration against the trusted deployment mapping without logging credentials or private values. This validation failure starts neither publication nor consumption.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "tasks-sqs/publish-failed": recovery({
    cause:
      "SQS publication failed or returned no valid acceptance receipt, leaving message acceptance and delivery unknown.",
    userAction:
      "Do not automatically republish. Reconcile whether the original message was accepted and whether its execution or side effects completed before any manual retry.",
    operatorAction:
      "Inspect producer, queue and durable execution evidence using trusted identifiers. For a keyed manual retry, preserve the original queue, tenant, task ID, idempotencyKey and payload, using the same execution ledger with its retained receipts. For FIFO, preserve the original messageGroupId and reconcile ordering with preceding and subsequent messages before republishing. A newly enqueued retry receives a new queue position; it does not restore the original position. Changing the queue, identity scope or ledger creates another deduplication boundary: do not do so unless original non-acceptance is proven or independent effect deduplication is guaranteed. Without a caller key, each new publication creates a new dispatchId: do not republish unless non-acceptance is proven or independent effect deduplication is guaranteed. Native SDK retries are owned by the SDK.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "tasks-core/task-reference-invalid": recovery({
    cause:
      "A typed task reference is missing its factory contract or no longer matches the registered handler metadata.",
    userAction:
      "Do not retry the unchanged reference; create it again with taskRef() after correcting the task declaration or registration.",
    operatorAction:
      "Verify that the task name, target, and method match the current @Task metadata and registry entry.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "outbox-core/failure-metadata-missing": recovery({
    cause:
      "A dispatcher attempted to mark an outbox record failed without the required retry metadata extensions.",
    userAction:
      "Abort the dispatch attempt and pass an OutboxDispatchProblem or equivalent Problem with outbox retry metadata.",
    operatorAction:
      "Audit dispatcher error mapping so every failure path preserves attempt, retryability, terminal state, and failedAt metadata.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "outbox-core/retry-configuration-invalid": recovery({
    cause: "An outbox producer configured maxAttempts outside the positive safe-integer range.",
    userAction: "Ask the operator to correct maxAttempts before recording the outbox intent again.",
    operatorAction:
      "Use a positive safe integer or omit maxAttempts for the default budget. The rejected write reserves no record or idempotency key.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "outbox-core/claim-configuration-invalid": recovery({
    cause:
      "An outbox dispatcher requested a visibility lease that is not a positive safe-integer duration with a representable expiry.",
    userAction: "Ask the operator to correct visibilityTimeoutMs before retrying outbox dispatch.",
    operatorAction:
      "Correct dispatcher lease configuration and verify every store validates claim options before reading or mutating claim state.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
  "outbox-core/record-id-conflict": recovery({
    cause:
      "A caller tried to create an outbox record with an explicit id that already belongs to another idempotency scope.",
    userAction:
      "Reuse the original idempotency key for the same intent or choose a new record id for a different intent.",
    operatorAction:
      "Inspect the producer id/idempotency assignment path and remove any shared id generator or manual id reuse.",
    retryability: "not-retryable",
    redactionPolicy: "safe-message",
    severity: "warning",
  }),
  "outbox-core/unit-of-work-context-invalid": recovery({
    cause:
      "An outbox write received a Unit of Work context that was missing, malformed, or created by another store instance.",
    userAction:
      "Abort the write and use the context supplied by the active TransactionalOutboxStore.runInUnitOfWork callback.",
    operatorAction:
      "Check transaction boundary wiring so repository and outbox writes share the same store-owned Unit of Work client.",
    retryability: "not-retryable",
    redactionPolicy: "operator-only",
    severity: "error",
  }),
} as const satisfies Partial<Record<string, ProblemRecoveryMetadata>>;

function recovery(options: {
  readonly cause: string;
  readonly userAction: string;
  readonly operatorAction: string;
  readonly retryability: ProblemRetryability;
  readonly redactionPolicy: ProblemRedactionPolicy;
  readonly severity: ProblemTelemetrySeverity;
}): ProblemRecoveryMetadata {
  return {
    cause: options.cause,
    userAction: options.userAction,
    operatorAction: options.operatorAction,
    retryability: options.retryability,
    redactionPolicy: options.redactionPolicy,
    telemetry: {
      eventName: `croco.problem.${options.severity}`,
      severity: options.severity,
      attributes: telemetryAttributes,
    },
  };
}

function createActiveProblemLifecycle(): ProblemLifecycle {
  return { status: "active" };
}

function getProblemCodeRegistryValidationErrors(registry: ProblemCodeRegistry): readonly string[] {
  const errors: string[] = [];
  const seenCodes = new Set<string>();
  const registryByCode = new Map(registry.problems.map((problem) => [problem.code, problem]));

  if (registry.problemCount !== registry.problems.length) {
    errors.push(
      `Problem registry count ${registry.problemCount} does not match ${registry.problems.length} entries.`,
    );
  }

  for (const problem of registry.problems) {
    if (seenCodes.has(problem.code)) {
      errors.push(`Problem registry contains duplicate code '${problem.code}'.`);
      continue;
    }

    seenCodes.add(problem.code);
    const lifecycle = getProblemLifecycle(problem);

    if (problem.category !== null && problem.status !== toHttpStatus(problem.category)) {
      errors.push(`Problem code '${problem.code}' has a status/category mismatch.`);
    }

    if (problem.categoryPolicy) {
      const { possibleCategories, possibleStatuses } = problem.categoryPolicy;
      const expected = [...new Set(possibleCategories.map(toHttpStatus))].sort((a, b) => a - b);
      if (
        problem.categoryPolicy.kind !== "runtime-dependent" ||
        problem.category !== null ||
        problem.status !== null ||
        problem.title !== null ||
        problem.statusPolicy ||
        possibleCategories.length < 2 ||
        new Set(possibleCategories).size !== possibleCategories.length ||
        JSON.stringify(possibleStatuses) !== JSON.stringify(expected)
      ) {
        errors.push(
          `Problem code '${problem.code}' has an invalid runtime-dependent category policy.`,
        );
      }
    } else if (problem.category === null || problem.status === null || problem.title === null) {
      errors.push(
        `Problem code '${problem.code}' is missing its runtime-dependent category policy.`,
      );
    }
    errors.push(...getProblemStatusPolicyValidationErrors(problem));

    if (!isCompleteRecoveryMetadata(problem.recovery)) {
      errors.push(`Problem code '${problem.code}' is missing recovery cookbook metadata.`);
    }

    if (lifecycle.status === "deprecated") {
      errors.push(...getProblemCodeDeprecationValidationErrors(problem, registryByCode));
    }

    if (problem.sources.length === 0 && lifecycle.status !== "deprecated") {
      errors.push(`Problem code '${problem.code}' has no source locations.`);
    } else if (problem.sources.length > 1) {
      errors.push(
        `Problem code '${problem.code}' is declared ${problem.sources.length} times: ${problem.sources.map(formatSource).join(", ")}.`,
      );
    }
  }

  return errors;
}

function getProblemLifecycle(problem: ProblemCodeRegistryEntry): ProblemLifecycle {
  return problem.lifecycle ?? createActiveProblemLifecycle();
}

function getProblemLifecycleStatus(problem: ProblemCodeRegistryEntry): ProblemLifecycleStatus {
  return getProblemLifecycle(problem).status;
}

function getProblemStatusPolicyValidationErrors(
  problem: Pick<ProblemCodeRegistryEntry, "code" | "status" | "statusPolicy">,
): readonly string[] {
  const policy = problem.statusPolicy;

  if (!policy) {
    return [];
  }

  const errors: string[] = [];

  if (policy.kind !== "runtime-configurable") {
    errors.push(`Problem code '${problem.code}' has an unsupported status policy.`);
  }

  if (policy.defaultStatus !== problem.status) {
    errors.push(
      `Problem code '${problem.code}' has status policy default ${policy.defaultStatus}, expected ${problem.status}.`,
    );
  }

  if (policy.configuration.trim().length === 0) {
    errors.push(`Problem code '${problem.code}' has an empty status policy configuration.`);
  }

  return errors;
}

function formatProblemStatusPolicy(policy: ProblemStatusPolicy | undefined): string | undefined {
  return policy ? `${policy.kind}:${policy.defaultStatus}:${policy.configuration}` : undefined;
}

function toHttpStatus(category: ProblemCategory): number {
  switch (category) {
    case ProblemCategory.BadRequest:
      return 400;
    case ProblemCategory.Unauthorized:
      return 401;
    case ProblemCategory.Forbidden:
      return 403;
    case ProblemCategory.NotFound:
      return 404;
    case ProblemCategory.Conflict:
      return 409;
    case ProblemCategory.Gone:
      return 410;
    case ProblemCategory.PayloadTooLarge:
      return 413;
    case ProblemCategory.UnsupportedMediaType:
      return 415;
    case ProblemCategory.ValidationError:
    case ProblemCategory.BusinessRuleViolation:
      return 422;
    case ProblemCategory.TooManyRequests:
      return 429;
    case ProblemCategory.InternalServerError:
      return 500;
    case ProblemCategory.NotImplemented:
      return 501;
  }
}

function toTitle(category: ProblemCategory): string {
  switch (category) {
    case ProblemCategory.BadRequest:
      return "Bad Request";
    case ProblemCategory.Unauthorized:
      return "Unauthorized";
    case ProblemCategory.Forbidden:
      return "Forbidden";
    case ProblemCategory.NotFound:
      return "Not Found";
    case ProblemCategory.Conflict:
      return "Conflict";
    case ProblemCategory.Gone:
      return "Gone";
    case ProblemCategory.PayloadTooLarge:
      return "Payload Too Large";
    case ProblemCategory.UnsupportedMediaType:
      return "Unsupported Media Type";
    case ProblemCategory.ValidationError:
      return "Validation Error";
    case ProblemCategory.BusinessRuleViolation:
      return "Business Rule Violation";
    case ProblemCategory.TooManyRequests:
      return "Too Many Requests";
    case ProblemCategory.InternalServerError:
      return "Internal Server Error";
    case ProblemCategory.NotImplemented:
      return "Not Implemented";
  }
}

function slugifyProblemCode(code: string): string {
  return (
    code
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "problem"
  );
}

function formatSource(source: ProblemCodeSource): string {
  return `${source.file}:${source.line}:${source.column}`;
}

function isCompleteRecoveryMetadata(metadata: ProblemRecoveryMetadata): boolean {
  return (
    metadata.cause.length > 0 &&
    metadata.userAction.length > 0 &&
    metadata.operatorAction.length > 0 &&
    metadata.retryability.length > 0 &&
    metadata.redactionPolicy.length > 0 &&
    metadata.telemetry.eventName.length > 0 &&
    metadata.telemetry.severity.length > 0 &&
    metadata.telemetry.attributes.length > 0
  );
}

function formatReadonlyRegistryType(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `readonly [${value.map(formatReadonlyRegistryType).join(", ")}]`;
  }
  if (typeof value === "object") {
    return `{ ${Object.entries(value)
      .map(
        ([key, entry]) => `readonly ${JSON.stringify(key)}: ${formatReadonlyRegistryType(entry)};`,
      )
      .join(" ")} }`;
  }
  throw new Error("Problem registry contains a non-JSON value");
}

export function createPackagedProblemRegistry(registry: ProblemCodeRegistry) {
  const { dynamicCodeFactories, ...packaged } = registry;
  return {
    ...packaged,
    problems: registry.problems.map(({ sources: _sources, ...problem }) => problem),
    ...(dynamicCodeFactories
      ? {
          // Discovery follows declaration order; sorting keeps the module unchanged when declarations swap.
          dynamicCodeFactories: dynamicCodeFactories
            .map(({ className, reason }) => ({ className, reason }))
            .sort(
              (left, right) =>
                compareStrings(left.className, right.className) ||
                compareStrings(left.reason, right.reason),
            ),
        }
      : {}),
  };
}

function formatGeneratedProblemRegistrySource(registry: ProblemCodeRegistry): string {
  const packaged = createPackagedProblemRegistry(registry);
  return `${[
    'import type { TypedProblemDetails } from "../libs/Problem";',
    'import type { PackagedProblemCodeRegistry } from "../libs/ProblemRegistry";',
    "",
    `export type CrocoProblemRegistry = ${formatReadonlyRegistryType(JSON.parse(JSON.stringify(packaged)))};`,
    "",
    "export const CROCO_PROBLEM_CODE_REGISTRY: CrocoProblemRegistry = ",
    `${JSON.stringify(packaged, null, 2)} as const satisfies PackagedProblemCodeRegistry;`,
    "",
    "export type CrocoProblemRegistryEntry = CrocoProblemRegistry['problems'][number];",
    "export type CrocoProblemCode = CrocoProblemRegistryEntry['code'];",
    "",
    "type CrocoProblemEntryStatus<Entry extends CrocoProblemRegistryEntry> = Entry extends { readonly statusPolicy: { readonly kind: 'runtime-configurable' } } ? number : Entry extends { readonly categoryPolicy: { readonly possibleStatuses: readonly (infer Status extends number)[] } } ? Status : Extract<Entry['status'], number>;",
    "",
    "export type CrocoProblemStatus<Code extends CrocoProblemCode = CrocoProblemCode> = CrocoProblemEntryStatus<Extract<CrocoProblemRegistryEntry, { readonly code: Code }>>;",
    "",
    "export type CrocoProblemDetails<Code extends CrocoProblemCode = CrocoProblemCode> = Code extends CrocoProblemCode ? TypedProblemDetails<Code, CrocoProblemStatus<Code>> : never;",
  ].join("\n")}\n`;
}

function formatProblemRecoveryCookbook(registry: ProblemCodeRegistry): string {
  const lines = [
    "---",
    "title: Problem Recovery Cookbook",
    "description: Generated Croco Problem code registry with recovery and telemetry metadata.",
    "---",
    "",
    "# Problem Recovery Cookbook",
    "",
    "> Generated by `pnpm problem-registry:write`. Do not edit this file by hand.",
    "",
    `This cookbook documents ${registry.problemCount} public Croco Problem codes. The deterministic JSON registry is generated at \`${registryPath}\`, and generated client union types are emitted at \`${generatedRegistrySourcePath}\`.`,
    "",
    "## Index",
    "",
    "| Code | Category | Status | Retryability | Redaction | Lifecycle | Sources |",
    "| --- | --- | ---: | --- | --- | --- | ---: |",
    ...registry.problems.map(
      (problem) =>
        `| [\`${escapeMarkdownTable(problem.code)}\`](#${slugifyProblemCode(problem.code)}) | ${formatProblemCategory(problem)} | ${formatProblemStatus(problem)} | ${problem.recovery.retryability} | ${problem.recovery.redactionPolicy} | ${getProblemLifecycleStatus(problem)} | ${problem.sources.length} |`,
    ),
    "",
    "\\* Runtime-configurable statuses show their canonical default; see the entry details for the configuration surface.",
    "",
  ];

  for (const problem of registry.problems) {
    const lifecycle = getProblemLifecycle(problem);

    lines.push(
      `<a id="${slugifyProblemCode(problem.code)}"></a>`,
      "",
      `## \`${problem.code}\``,
      "",
      `- Category: \`${formatProblemCategory(problem)}\``,
      `- HTTP status: ${formatProblemStatusDetails(problem)}`,
      `- Retryability: \`${problem.recovery.retryability}\``,
      `- Redaction policy: \`${problem.recovery.redactionPolicy}\``,
      `- Lifecycle: \`${lifecycle.status}\``,
      `- Cause: ${problem.recovery.cause}`,
      `- User action: ${problem.recovery.userAction}`,
      `- Operator action: ${problem.recovery.operatorAction}`,
      `- Telemetry: \`${problem.recovery.telemetry.eventName}\` (${problem.recovery.telemetry.severity}) with ${problem.recovery.telemetry.attributes.map((attribute) => `\`${attribute}\``).join(", ")}`,
      "",
    );

    if (lifecycle.status === "deprecated" && lifecycle.deprecation) {
      lines.push(
        "Deprecation:",
        "",
        `- Reason: ${lifecycle.deprecation.reason}`,
        `- Migration note: ${lifecycle.deprecation.migrationNote}`,
        ...(lifecycle.deprecation.replacementCode
          ? [`- Replacement code: \`${lifecycle.deprecation.replacementCode}\``]
          : []),
        ...(lifecycle.deprecation.noReplacementReason
          ? [`- No replacement reason: ${lifecycle.deprecation.noReplacementReason}`]
          : []),
        ...(lifecycle.deprecation.since ? [`- Since: \`${lifecycle.deprecation.since}\``] : []),
        "",
      );
    }

    lines.push(
      "Sources:",
      "",
      ...(problem.sources.length > 0
        ? problem.sources.map(
            (source) => `- \`${source.file}:${source.line}:${source.column}\` (${source.kind})`,
          )
        : ["- Deprecated registry entry; implementation intentionally removed."]),
      "",
    );
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function escapeMarkdownTable(value: string): string {
  return value.replace(/\|/g, "\\|");
}

function formatProblemCategory(problem: ProblemCodeRegistryEntry): string {
  return problem.categoryPolicy
    ? `Runtime-dependent: ${problem.categoryPolicy.possibleCategories.join(", ")}`
    : String(problem.category);
}

function formatProblemStatus(problem: ProblemCodeRegistryEntry): string {
  if (problem.categoryPolicy) return problem.categoryPolicy.possibleStatuses.join(", ");
  return problem.statusPolicy ? `${problem.status}*` : String(problem.status);
}

function formatProblemStatusDetails(problem: ProblemCodeRegistryEntry): string {
  if (problem.categoryPolicy)
    return `Runtime-dependent: ${problem.categoryPolicy.possibleStatuses.join(", ")}`;
  const fixed = `\`${problem.status}\` ${problem.title}`;

  return problem.statusPolicy
    ? `${fixed} by default; runtime-configurable via \`${problem.statusPolicy.configuration}\``
    : fixed;
}

function compareSources(
  left: ProblemCodeDiscovery["sources"][number],
  right: ProblemCodeDiscovery["sources"][number],
): number {
  return (
    compareStrings(left.file, right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    compareStrings(left.kind, right.kind)
  );
}

function formatProblemRegistryError(error: unknown): readonly string[] {
  if (error instanceof ProblemRegistryValidationProblem) {
    return error.errors;
  }

  if (error instanceof Error) {
    return [error.message];
  }

  return ["Unknown Problem registry generation failure."];
}

function toPosixPath(path: string): string {
  return path.split("\\").join("/");
}

function parseArgs(args: readonly string[]): {
  readonly mode: ProblemRegistryMode;
  readonly options: ProblemRegistryRunOptions;
} {
  let mode: ProblemRegistryMode = "check";
  let baseRef: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];

    if (arg === "--") {
      continue;
    }

    if (arg === "--write") {
      mode = "write";
      continue;
    }

    if (arg === "--check") {
      mode = "check";
      continue;
    }

    if (arg === "--base") {
      const value = args[index + 1];
      if (!value) {
        throw new ProblemRegistryValidationProblem(["--base requires a git ref"]);
      }
      baseRef = value;
      index++;
      continue;
    }

    throw new ProblemRegistryValidationProblem([`Unknown option: ${arg}`]);
  }

  return { mode, options: { baseRef } };
}

if (import.meta.url === pathToFileURL(argv[1] ?? "").href) {
  const { mode, options } = parseArgs(argv.slice(2));
  const result = runProblemRegistryCheck(process.cwd(), mode, options);

  if (result.status === "pass") {
    stdout.write(
      `Problem registry ${mode} passed: ${result.problemCount} codes from ${result.discoveryCount} discoveries.\n`,
    );
  } else {
    stdout.write(`Problem registry ${mode} failed:\n`);

    for (const diagnostic of result.diagnostics) {
      stdout.write(`- ${diagnostic}\n`);
    }
  }

  exit(result.status === "pass" ? 0 : 1);
}
