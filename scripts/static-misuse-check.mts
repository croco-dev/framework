#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  detectTestClockFindings,
  isControlledTestClockSource,
  TEST_CLOCK_RECOVERY,
} from "./test-clock-check.mts";

export type StaticMisuseDiagnostic = {
  readonly code: string;
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly excerpt: string;
  readonly action: string;
};

export type StaticMisuseRuleResult = {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly targetDir: string;
  readonly status: "pass" | "fail" | "missing-target";
  readonly description: string;
  readonly limitation: string;
  readonly recovery: string;
  readonly diagnostics: readonly StaticMisuseDiagnostic[];
};

type StaticMisuseRule = {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly targetDir: string;
  readonly description: string;
  readonly limitation: string;
  readonly recovery: string;
  readonly sourceDirs?: readonly string[];
  readonly detectors: readonly LineDetector[];
  readonly syntaxDetectors?: readonly SyntaxDetector[];
  readonly includeFile?: (relativeFile: string) => boolean;
  readonly allowlistPath?: string;
  readonly allowInlineIgnore?: boolean;
};

type LineDetector = {
  readonly match: (line: string) => RegExpMatchArray | null;
  readonly message: string;
  readonly action: string;
};

type SyntaxDetectorContext = {
  readonly checker?: ts.TypeChecker;
  readonly rule: StaticMisuseRule;
  readonly rootDir: string;
  readonly relativeFile: string;
  readonly lines: readonly string[];
  readonly sourceFile: ts.SourceFile;
};

type SyntaxDetector = {
  readonly detect: (context: SyntaxDetectorContext) => readonly StaticMisuseDiagnostic[];
};

type StaticMisuseAllowlistEntry = {
  readonly package: string;
  readonly file: string;
  readonly line: number;
  readonly excerpt: string;
  readonly reason: string;
  readonly owner?: string;
  readonly expiresOn?: string;
};

type LoadedStaticMisuseAllowlist = {
  readonly entries: readonly StaticMisuseAllowlistEntry[];
  readonly diagnostics: readonly StaticMisuseDiagnostic[];
};

type StaticMisuseAllowlist = {
  readonly schemaVersion: 1;
  readonly baselineEntryCount: number;
  readonly entries: readonly unknown[];
};

type StaticMisuseAllowlistEntryValidation =
  | { readonly ok: true; readonly entry: StaticMisuseAllowlistEntry }
  | { readonly ok: false; readonly reason: string };

type CheckOptions = {
  readonly rootDir: string;
};

type RestDecoratorName = "Body" | "Param" | "Query";

type RestImportBindings = {
  readonly defineRouteContractAliases: ReadonlySet<string>;
  readonly decoratorAliases: ReadonlyMap<string, RestDecoratorName>;
  readonly namespaces: ReadonlySet<string>;
};

const sourceFilePattern = /\.[cm]?[jt]sx?$/;
const ignoreLinePrefix = "croco-static-misuse-ignore-line";
const ignoreNextLinePrefix = "croco-static-misuse-ignore-next-line";
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const repositoryBoundaryRule: StaticMisuseRule = {
  id: "repository-core-implementation-boundary",
  code: "CROCO_STATIC_REPOSITORY_CORE_IMPLEMENTATION_BOUNDARY",
  title: "@croco/repository-core must stay adapter agnostic",
  targetDir: "packages/repository-core/src",
  description:
    "@croco/repository-core is the repository interface layer; Drizzle ORM and tx-drizzle implementation details belong in @croco/tx-drizzle.",
  limitation:
    "This first-pass checker is intentionally import-oriented. It catches direct implementation imports in repository-core source files; indirect type aliases and generated manifests need dedicated future rules.",
  recovery:
    "Move Drizzle-specific repository code to @croco/tx-drizzle and keep @croco/repository-core limited to adapter-agnostic interfaces.",
  detectors: [
    {
      match: (line) => matchImportSpecifier(line, /drizzle-orm(?:\/[^'"]*)?/),
      message: "@croco/repository-core cannot import drizzle-orm directly.",
      action:
        "Move Drizzle ORM integration code to @croco/tx-drizzle and expose only adapter-neutral repository contracts from repository-core.",
    },
    {
      match: (line) => matchImportSpecifier(line, /@croco\/tx-drizzle(?:\/[^'"]*)?/),
      message: "@croco/repository-core cannot import @croco/tx-drizzle.",
      action:
        "Move Drizzle repository implementations to @croco/tx-drizzle; repository-core should define only shared interfaces and Problems.",
    },
    {
      match: (line) => {
        if (!line.includes("Drizzle")) {
          return null;
        }
        return matchImportSpecifier(line, /@croco\/tx-core(?:\/[^'"]*)?/);
      },
      message: "@croco/repository-core cannot depend on Drizzle-shaped tx-core types.",
      action:
        "Keep repository-core transaction contracts implementation-neutral, or move Drizzle-specific transaction typing to @croco/tx-drizzle.",
    },
  ],
};

const restGeneratedContractRule: StaticMisuseRule = {
  id: "rest-generated-contract-schema-boundary",
  code: "CROCO_STATIC_REST_GENERATED_CONTRACT_SCHEMA_BOUNDARY",
  title: "Generated REST contracts must declare concrete route schemas",
  targetDir: "packages/create-croco-app/templates",
  description:
    "Generated app templates are contract-first surfaces. Their REST routes must use concrete HTTP methods and schema-backed body and named parameter decorators so RPC/OpenAPI generation fails before runtime.",
  limitation:
    "This first-pass checker is line-oriented and scoped to generated app templates. Compatibility-mode application code and multiline decorator calls remain covered by ContractGraph, RPC codegen, and OpenAPI diagnostics.",
  recovery:
    "Use explicit HTTP method decorators and pass Zod schemas to @Body(...), @Param(name, ...), @Query(name, ...), and @Header(name, ...) in generated contract routes.",
  detectors: [
    {
      match: (line) => line.match(/@All\s*\(/),
      message: "@All cannot be used in generated REST contract routes.",
      action:
        "Replace @All with explicit HTTP method decorators such as @Get, @Post, @Put, @Patch, or @Delete so generated clients and OpenAPI can emit concrete operations.",
    },
    {
      match: (line) => line.match(/@Body\s*\(\s*\)/),
      message: "@Body() in generated REST contract routes must include a schema.",
      action:
        "Pass the route contract body schema to @Body(schema) so generated clients and OpenAPI can validate the request body contract.",
    },
    {
      match: (line) => matchSchemaLessNamedParamDecorator(line),
      message: "Named REST parameter decorators in generated contract routes must include schemas.",
      action:
        'Pass a Zod schema as the second decorator argument, for example @Param("id", idSchema) or @Query("limit", limitSchema).',
    },
  ],
};

const rawErrorRuntimeBoundaryRule: StaticMisuseRule = {
  id: "raw-error-runtime-boundary",
  code: "CROCO_STATIC_RAW_ERROR_RUNTIME_BOUNDARY",
  title: "Production package runtime boundaries must not throw raw built-in Errors",
  targetDir: "packages",
  description:
    "Croco runtime package failures should expose Problem-shaped failures or stable diagnostic-coded package errors instead of raw built-in Error subclasses.",
  limitation:
    "This first-pass checker is line-oriented and scoped to production packages/*/src files. Multiline throw expressions and generated output snapshots need dedicated future rules.",
  recovery:
    "Throw a Croco Problem subclass or a package-specific diagnostic-coded error class. If the throw is a reviewed internal programmer assertion, add it to scripts/static-misuse-raw-error-allowlist.json with package, file, reason, owner, and expiry.",
  includeFile: isProductionPackageSourceFile,
  allowlistPath: "scripts/static-misuse-raw-error-allowlist.json",
  detectors: [
    {
      match: (line) =>
        line.match(
          /\bthrow\s+(?:new\s+)?(Error|TypeError|RangeError|ReferenceError|SyntaxError|EvalError|URIError|AggregateError)\s*\(/,
        ),
      message:
        "Production package source cannot throw raw built-in Error subclasses at runtime boundaries.",
      action:
        "Use a Problem subclass or package-specific diagnostic-coded error class, or record a reviewed internal exception in the static misuse raw-error allowlist.",
    },
  ],
};

const directErrorSubclassRule: StaticMisuseRule = {
  id: "direct-error-subclass-boundary",
  code: "CROCO_STATIC_DIRECT_ERROR_SUBCLASS_BOUNDARY",
  title: "Production package errors must inherit from Problem or have a reviewed exception",
  targetDir: "packages",
  description:
    "Direct built-in Error subclasses bypass the shared Problem code, category, and recovery contract unless their boundary has a reviewed exception.",
  limitation:
    "This syntax-aware rule checks class declarations and expressions with direct built-in Error names, including globalThis properties, in production packages/*/src. It does not resolve aliases, shadowed names, dynamic heritage, or generated source strings.",
  recovery:
    "Extend an existing Problem subclass, or add a reviewed exception with package, file, line, excerpt, reason, owner, and expiresOn to scripts/static-misuse-direct-error-subclass-allowlist.json.",
  detectors: [],
  syntaxDetectors: [{ detect: detectDirectErrorSubclasses }],
  includeFile: isProductionPackageSourceFile,
  allowlistPath: "scripts/static-misuse-direct-error-subclass-allowlist.json",
  allowInlineIgnore: false,
};

const emptyCatchRuntimeBoundaryRule: StaticMisuseRule = {
  id: "empty-catch-runtime-boundary",
  code: "CROCO_STATIC_EMPTY_CATCH_RUNTIME_BOUNDARY",
  title: "Production package runtime catches must preserve reviewed failure evidence",
  targetDir: "packages",
  description:
    "Croco runtime package source must not silently swallow failures in empty catch blocks. Intentional best-effort recovery needs a reviewed baseline entry with owner and expiration metadata.",
  limitation:
    "This syntax-aware checker is scoped to production packages/*/src source files. It flags catch clauses whose block has no executable statements, including comments-only catch blocks.",
  recovery:
    "Handle the failure explicitly with Problem, diagnostic, telemetry, logging, or recovery behavior. If the catch is intentionally best-effort, add it to scripts/static-misuse-empty-catch-allowlist.json with package, file, reason, owner, and expiry.",
  detectors: [],
  syntaxDetectors: [
    {
      detect: detectEmptyCatchClauses,
    },
  ],
  includeFile: isProductionPackageSourceFile,
  allowlistPath: "scripts/static-misuse-empty-catch-allowlist.json",
  allowInlineIgnore: false,
};

const restDecoratorContractGraphRule: StaticMisuseRule = {
  id: "rest-decorator-contract-graph",
  code: "REST_DECORATOR_CONTRACT_MISMATCH",
  title: "REST decorators on one method must share a coherent contract graph",
  targetDir: "packages",
  description:
    "Contract-bound REST route, parameter, and response decorators must refer to one statically resolvable route contract and must not create duplicate request bindings.",
  limitation:
    "The checker follows local const declarations, relative named imports, aliases, and re-exports. Dynamically produced or non-relative imported contracts are intentionally left unclassified to avoid misleading false positives.",
  recovery:
    "Use one explicit route contract throughout the method, remove duplicate bindings and route decorators, and derive @ResponseSchema from the route contract response.",
  detectors: [],
  includeFile: isRestContractGraphSourceFile,
  syntaxDetectors: [
    {
      detect: detectRestDecoratorContractGraph,
    },
  ],
};

const restOverloadedParameterDecoratorRule: StaticMisuseRule = {
  id: "rest-overloaded-parameter-decorator-boundary",
  code: "CROCO_STATIC_REST_OVERLOADED_PARAMETER_DECORATOR_BOUNDARY",
  title: "Overloaded REST methods cannot use parameter decorators",
  targetDir: "packages",
  description:
    "TypeScript hides an overloaded method implementation signature from legacy parameter decorator types. Param, Query, and Body on an overloaded implementation could therefore validate a public overload instead of the decorated annotation.",
  limitation:
    "This syntax-aware rule is scoped to production packages/*/src files. It resolves direct, aliased, and namespace imports from @croco/protocols-rest. Param and Query are recognized by their literal contract-key argument; Body is recognized when its argument is a local defineRouteContract result. Imported Body contracts and computed Param or Query keys require the documented non-overloaded adapter policy.",
  recovery:
    "Move Param, Query, or Body to a non-overloaded public instance controller method and delegate to the overloaded implementation.",
  detectors: [],
  syntaxDetectors: [
    {
      detect: detectOverloadedRestParameterDecorators,
    },
  ],
  includeFile: isProductionPackageSourceFile,
};

const restOverloadedContractRouteDecoratorRule: StaticMisuseRule = {
  id: "rest-overloaded-contract-route-decorator-boundary",
  code: "CROCO_STATIC_REST_OVERLOADED_CONTRACT_ROUTE_DECORATOR_BOUNDARY",
  title: "Overloaded REST methods cannot use response-bearing route contracts",
  targetDir: "packages",
  description:
    "TypeScript hides an overloaded method implementation signature from legacy method decorator types. A response-bearing route decorator could therefore validate a public overload instead of the decorated implementation return annotation.",
  limitation:
    "This syntax-aware rule is scoped to production packages/*/src files. It follows local and relative contract declarations, aliases, namespace imports, and object spreads. An overloaded method must use a statically provable string route or response-less contract; unresolved non-string contracts require the documented non-overloaded controller adapter policy.",
  recovery:
    "Move the response-bearing route contract decorator to a non-overloaded public instance controller method and delegate to the overloaded implementation.",
  detectors: [],
  syntaxDetectors: [
    {
      detect: detectOverloadedRestContractRouteDecorators,
    },
  ],
  includeFile: isProductionPackageSourceFile,
};

const deterministicPackageNames = new Set([
  "rpc-codegen",
  "openapi-spec",
  "protocol-codegen",
  "protocols-core",
  "framework-routes",
  "esbuild-plugin",
  "admin-generated",
  "framework-module",
  "framework-context",
  "architecture-policy",
  "protocols-graphql",
  "problems-core",
  "warehouse-tooling",
]);

const deterministicLocaleCompareRule: StaticMisuseRule = {
  id: "deterministic-locale-compare",
  code: "CROCO_STATIC_DETERMINISTIC_LOCALE_COMPARE",
  title: "Deterministic ordering must not depend on the default locale",
  targetDir: ".",
  sourceDirs: [
    "scripts",
    "tooling",
    ...[...deterministicPackageNames].map((name) => `packages/${name}/src`),
  ],
  description:
    "Generation, contract, drift-check, and application composition sources must use locale-independent ordering so artifacts and contribution order are identical across environments.",
  limitation:
    "This syntax-aware rule detects direct localeCompare calls, including literal computed properties and optional calls, with an omitted or explicitly undefined locale. Aliased methods and dynamic property names are not resolved.",
  recovery:
    "Use the shared compareStrings helper or pin the locale when an existing contract requires a particular collation. Record intentional default-locale ordering in scripts/static-misuse-locale-compare-allowlist.json.",
  detectors: [],
  syntaxDetectors: [{ detect: detectDefaultLocaleCompare }],
  includeFile: isDeterministicGenerationSourceFile,
  allowlistPath: "scripts/static-misuse-locale-compare-allowlist.json",
  allowInlineIgnore: false,
};

function isDeterministicGenerationSourceFile(relativeFile: string): boolean {
  const parts = toPosixPath(relativeFile).split("/");
  if (
    parts.includes("tests") ||
    parts.includes("__tests__") ||
    /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(relativeFile)
  ) {
    return false;
  }
  return (
    parts[0] === "scripts" ||
    parts[0] === "tooling" ||
    (isProductionPackageSourceFile(relativeFile) && deterministicPackageNames.has(parts[1]))
  );
}

function detectDefaultLocaleCompare({
  lines,
  relativeFile,
  rule,
  sourceFile,
}: SyntaxDetectorContext): readonly StaticMisuseDiagnostic[] {
  const diagnostics: StaticMisuseDiagnostic[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      const member =
        callee && ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : callee &&
              ts.isElementAccessExpression(callee) &&
              ts.isStringLiteralLike(callee.argumentExpression)
            ? callee.argumentExpression.text
            : null;
      const locale = unwrapExpression(node.arguments[1]);
      if (
        member === "localeCompare" &&
        (!locale ||
          (ts.isIdentifier(locale) && locale.text === "undefined") ||
          ts.isVoidExpression(locale))
      ) {
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        diagnostics.push({
          code: rule.code,
          ruleId: rule.id,
          file: relativeFile,
          line: start.line + 1,
          column: start.character + 1,
          message:
            "Default-locale localeCompare makes generated ordering depend on the execution environment.",
          excerpt: (lines[start.line] ?? "").trim(),
          action: rule.recovery,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return diagnostics;
}

const controlledTestClockRule: StaticMisuseRule = {
  id: "controlled-test-clock-boundary",
  code: "CROCO_STATIC_TEST_CLOCK_BOUNDARY",
  title: "Controlled test fixtures preserve their explicit clock boundary",
  targetDir: ".",
  sourceDirs: ["packages", "examples", "scripts", "tests"],
  description:
    "Opted-in test fixtures must inject declared temporal dependencies into every direct constructor and avoid ambient wall-clock reads.",
  limitation:
    "Only test/helper files declaring // croco-test-clock: controlled are checked. Resolved constructor signatures identify callable clock/now, clock.now objects and callable schedule/scheduler options. Opaque factories, imported callback bodies, arbitrary dependency names and shared-clock identity are not inferred.",
  recovery: TEST_CLOCK_RECOVERY,
  detectors: [],
  allowInlineIgnore: false,
  syntaxDetectors: [
    {
      detect: ({ sourceFile, checker, relativeFile, lines, rule }) => {
        if (!checker || !isControlledTestClockSource(relativeFile, sourceFile.text)) return [];
        return detectTestClockFindings(sourceFile, checker).map(({ node, message }) => {
          const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          return {
            code: rule.code,
            ruleId: rule.id,
            file: relativeFile,
            line: location.line + 1,
            column: location.character + 1,
            message,
            excerpt: (lines[location.line] ?? "").trim(),
            action: rule.recovery,
          };
        });
      },
    },
  ],
};

const STATIC_MISUSE_RULES: readonly StaticMisuseRule[] = [
  repositoryBoundaryRule,
  restGeneratedContractRule,
  restDecoratorContractGraphRule,
  restOverloadedParameterDecoratorRule,
  restOverloadedContractRouteDecoratorRule,
  rawErrorRuntimeBoundaryRule,
  directErrorSubclassRule,
  emptyCatchRuntimeBoundaryRule,
  deterministicLocaleCompareRule,
  controlledTestClockRule,
];

function matchImportSpecifier(line: string, specifierPattern: RegExp): RegExpMatchArray | null {
  return line.match(
    new RegExp(
      String.raw`(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]${specifierPattern.source}['"]`,
    ),
  );
}

function matchSchemaLessNamedParamDecorator(line: string): RegExpMatchArray | null {
  return line.match(/@(Param|Query|Header)\s*\(\s*(['"`])[^'"`]+\2\s*\)/);
}

function detectDirectErrorSubclasses({
  lines,
  relativeFile,
  rule,
  sourceFile,
}: SyntaxDetectorContext): readonly StaticMisuseDiagnostic[] {
  const diagnostics: StaticMisuseDiagnostic[] = [];
  const builtInErrors = new Set([
    "Error",
    "TypeError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "EvalError",
    "URIError",
    "AggregateError",
  ]);

  function visit(node: ts.Node): void {
    if (ts.isClassLike(node)) {
      const heritage = node.heritageClauses?.find(
        (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
      );
      for (const base of heritage?.types ?? []) {
        const expression = unwrapExpression(base.expression);
        const baseName =
          expression && ts.isIdentifier(expression)
            ? expression.text
            : expression &&
                ts.isPropertyAccessExpression(expression) &&
                ts.isIdentifier(expression.expression) &&
                expression.expression.text === "globalThis"
              ? expression.name.text
              : null;
        if (!baseName || !builtInErrors.has(baseName)) continue;

        const start = sourceFile.getLineAndCharacterOfPosition(base.getStart(sourceFile));
        diagnostics.push({
          code: rule.code,
          ruleId: rule.id,
          file: relativeFile,
          line: start.line + 1,
          column: start.character + 1,
          message: `Production package class directly extends built-in ${baseName} without a reviewed exception.`,
          excerpt: (lines[start.line] ?? "").trim(),
          action: rule.recovery,
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return diagnostics;
}

function detectEmptyCatchClauses({
  lines,
  relativeFile,
  rule,
  sourceFile,
}: SyntaxDetectorContext): readonly StaticMisuseDiagnostic[] {
  const diagnostics: StaticMisuseDiagnostic[] = [];

  function visit(node: ts.Node): void {
    if (ts.isCatchClause(node) && isCatchBlockEmpty(node.block)) {
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const sourceLine = lines[start.line] ?? "";
      const catchColumn = sourceLine.indexOf("catch", start.character);

      diagnostics.push({
        code: rule.code,
        ruleId: rule.id,
        file: relativeFile,
        line: start.line + 1,
        column: (catchColumn === -1 ? start.character : catchColumn) + 1,
        message:
          "Production package source cannot use an empty catch block without reviewed failure evidence.",
        excerpt: sourceLine.trim(),
        action:
          "Handle the failure explicitly, or record a reviewed empty-catch allowlist entry with package, file, reason, and owner or expiration.",
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return diagnostics;
}

function detectOverloadedRestParameterDecorators({
  lines,
  relativeFile,
  rule,
  sourceFile,
}: SyntaxDetectorContext): readonly StaticMisuseDiagnostic[] {
  const diagnostics: StaticMisuseDiagnostic[] = [];
  const bindings = collectRestImportBindings(sourceFile);
  const localRouteContracts = collectLocalRouteContracts(sourceFile, bindings);

  function visit(node: ts.Node): void {
    if (ts.isClassLike(node)) {
      const overloadNames = new Set(
        node.members
          .filter(
            (member): member is ts.MethodDeclaration =>
              ts.isMethodDeclaration(member) && member.body === undefined,
          )
          .map((member) => getStaticMemberName(member.name, sourceFile)),
      );

      for (const member of node.members) {
        if (
          !ts.isMethodDeclaration(member) ||
          member.body === undefined ||
          !overloadNames.has(getStaticMemberName(member.name, sourceFile))
        ) {
          continue;
        }

        for (const parameter of member.parameters) {
          for (const decorator of ts.getDecorators(parameter) ?? []) {
            if (!isContractBoundRestParameterDecorator(decorator, bindings, localRouteContracts)) {
              continue;
            }

            const start = sourceFile.getLineAndCharacterOfPosition(decorator.getStart(sourceFile));

            diagnostics.push({
              code: rule.code,
              ruleId: rule.id,
              file: relativeFile,
              line: start.line + 1,
              column: start.character + 1,
              message:
                "Overloaded REST method implementations cannot use Param, Query, or Body because TypeScript hides the decorated implementation annotation.",
              excerpt: (lines[start.line] ?? "").trim(),
              action:
                "Expose a non-overloaded public instance controller method with the parameter decorator and delegate to the overloaded method.",
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return diagnostics;
}

function getStaticMemberName(name: ts.PropertyName, sourceFile: ts.SourceFile): string {
  if (ts.isComputedPropertyName(name)) {
    const expression = unwrapExpression(name.expression);
    if (expression && (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression))) {
      return expression.text;
    }
  }
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
    ? name.text
    : name.getText(sourceFile);
}

function detectOverloadedRestContractRouteDecorators({
  checker,
  rootDir,
  rule,
  sourceFile,
}: SyntaxDetectorContext): readonly StaticMisuseDiagnostic[] {
  const diagnostics: StaticMisuseDiagnostic[] = [];

  function addDiagnostic(
    decorator: ts.Decorator,
    responsePresence: Exclude<ContractResponsePresence, "absent">,
  ): void {
    const start = sourceFile.getLineAndCharacterOfPosition(decorator.getStart(sourceFile));
    diagnostics.push({
      action:
        "Expose a non-overloaded public instance controller method with the response-bearing route contract decorator and delegate to the overloaded method.",
      code: rule.code,
      column: start.character + 1,
      excerpt: (sourceFile.text.split(/\r?\n/)[start.line] ?? "").trim(),
      file: getRelativeSourceFile(rootDir, sourceFile),
      line: start.line + 1,
      message:
        responsePresence === "present"
          ? "Overloaded REST method implementations cannot use response-bearing route contracts because TypeScript hides the decorated implementation return annotation."
          : "Overloaded REST method implementations cannot use an unresolved non-string route contract because its response presence cannot be proven before TypeScript hides the decorated implementation return annotation.",
      ruleId: rule.id,
    });
  }

  function visit(node: ts.Node): void {
    if (ts.isClassLike(node)) {
      const overloadNames = new Set(
        node.members
          .filter(
            (member): member is ts.MethodDeclaration =>
              ts.isMethodDeclaration(member) && member.body === undefined,
          )
          .map((member) => getStaticMemberName(member.name, sourceFile)),
      );

      for (const member of node.members) {
        if (
          !ts.isMethodDeclaration(member) ||
          member.body === undefined ||
          !overloadNames.has(getStaticMemberName(member.name, sourceFile))
        ) {
          continue;
        }

        const brandedDecoratorPositions = new Set<number>();
        if (checker) {
          for (const decorator of ts.getDecorators(member) ?? []) {
            if (
              !isContractMethodDecoratorType(
                checker.getTypeAtLocation(decorator.expression),
                checker,
              )
            ) {
              continue;
            }
            brandedDecoratorPositions.add(decorator.getStart(sourceFile));
            addDiagnostic(decorator, "present");
          }
        }
        const routeDecorators = getOverloadedRouteDecorators(member, sourceFile, rootDir, checker);

        for (const decorator of routeDecorators) {
          if (brandedDecoratorPositions.has(decorator.decorator.getStart(sourceFile))) {
            continue;
          }
          if (
            isDefinitelyLooseRouteCall(decorator.call, decorator.callSourceFile, rootDir, checker)
          ) {
            continue;
          }

          const responsePresence = classifyRouteDecoratorResponsePresence(
            decorator.call,
            decorator.callSourceFile,
            rootDir,
            checker,
          );
          if (responsePresence === "absent") {
            continue;
          }

          addDiagnostic(decorator.decorator, responsePresence);
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return diagnostics;
}

function isContractMethodDecoratorType(
  type: ts.Type,
  checker: ts.TypeChecker,
  seen: Set<ts.Type> = new Set(),
): boolean {
  if (seen.has(type)) {
    return false;
  }
  seen.add(type);
  if (
    checker
      .getPropertiesOfType(type)
      .some((property) => isContractMethodDecoratorMarker(property, checker))
  ) {
    return true;
  }
  return type.isUnionOrIntersection()
    ? type.types.some((member) => isContractMethodDecoratorType(member, checker, seen))
    : false;
}

function isContractMethodDecoratorMarker(property: ts.Symbol, checker: ts.TypeChecker): boolean {
  return (property.declarations ?? []).some((declaration) => {
    if (!ts.isPropertySignature(declaration) || !ts.isComputedPropertyName(declaration.name)) {
      return false;
    }
    const markerName = unwrapExpression(declaration.name.expression);
    if (!markerName || !ts.isIdentifier(markerName)) {
      return false;
    }
    const markerSymbol = checker.getSymbolAtLocation(markerName);
    if (!markerSymbol) {
      return false;
    }
    const resolvedMarker =
      (markerSymbol.flags & ts.SymbolFlags.Alias) !== 0
        ? checker.getAliasedSymbol(markerSymbol)
        : markerSymbol;
    return (resolvedMarker.declarations ?? []).some((markerDeclaration) => {
      if (
        !ts.isVariableDeclaration(markerDeclaration) ||
        !ts.isIdentifier(markerDeclaration.name) ||
        markerDeclaration.name.text !== "contractMethodDecoratorBrand" ||
        !markerDeclaration.type ||
        !ts.isTypeOperatorNode(markerDeclaration.type) ||
        markerDeclaration.type.operator !== ts.SyntaxKind.UniqueKeyword ||
        markerDeclaration.type.type.kind !== ts.SyntaxKind.SymbolKeyword
      ) {
        return false;
      }
      const markerFile = toPosixPath(markerDeclaration.getSourceFile().fileName);
      return (
        markerFile.endsWith(
          "/packages/protocols-rest/src/libs/decorators/contractDecoratorSignature.ts",
        ) || /\/packages\/protocols-rest\/dist\/index\.d\.[cm]?ts$/.test(markerFile)
      );
    });
  });
}

function getOverloadedRouteDecorators(
  node: ts.MethodDeclaration,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): readonly OverloadedRouteDecoratorUse[] {
  return (ts.getDecorators(node) ?? []).flatMap((decorator) => {
    const resolved = resolveRouteDecoratorApplication(
      decorator.expression,
      sourceFile,
      rootDir,
      checker,
    );
    return resolved && ROUTE_DECORATORS.has(resolved.name) ? [{ ...resolved, decorator }] : [];
  });
}

function resolveRouteDecoratorApplication(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): Omit<OverloadedRouteDecoratorUse, "decorator"> | null {
  return resolveRouteDecoratorExpression(expression, sourceFile, rootDir, checker, new Set());
}

function resolveRouteDecoratorExpression(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker: ts.TypeChecker | undefined,
  seen: Set<string>,
): Omit<OverloadedRouteDecoratorUse, "decorator"> | null {
  const value = unwrapExpression(expression);
  if (!value) {
    return null;
  }
  const identity = `${value.getSourceFile().fileName}#${value.getStart(value.getSourceFile())}`;
  if (seen.has(identity)) {
    return null;
  }
  seen.add(identity);
  if (ts.isConditionalExpression(value)) {
    const applications = [value.whenTrue, value.whenFalse]
      .map((branch) =>
        resolveRouteDecoratorExpression(branch, sourceFile, rootDir, checker, new Set(seen)),
      )
      .filter(
        (application): application is Omit<OverloadedRouteDecoratorUse, "decorator"> =>
          application !== null,
      );
    return (
      applications.find(
        (application) =>
          !isDefinitelyLooseRouteCall(
            application.call,
            application.callSourceFile,
            rootDir,
            checker,
          ) &&
          classifyRouteDecoratorResponsePresence(
            application.call,
            application.callSourceFile,
            rootDir,
            checker,
          ) !== "absent",
      ) ??
      applications[0] ??
      null
    );
  }
  if (ts.isCallExpression(value)) {
    const name = resolveRestDecoratorName(value.expression, sourceFile, rootDir, checker);
    return name ? { call: value, callSourceFile: sourceFile, name } : null;
  }
  const initializer = resolveStaticInitializer(value, sourceFile, rootDir, checker);
  return initializer
    ? resolveRouteDecoratorExpression(
        initializer,
        initializer.getSourceFile(),
        rootDir,
        checker,
        seen,
      )
    : null;
}

function resolveStaticInitializer(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
  seen: Set<string> = new Set(),
): ts.Expression | null {
  if (ts.isIdentifier(expression)) {
    const resolved = resolveExpressionDeclaration(expression, sourceFile, rootDir, checker);
    if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
      return null;
    }
    const assignment = resolved.declaration.initializer
      ? null
      : findLatestVariableAssignment(
          resolved.declaration,
          expression.getStart(sourceFile),
          resolved.sourceFile,
          checker,
        );
    return unwrapExpression(resolved.declaration.initializer ?? assignment);
  }
  if (ts.isElementAccessExpression(expression)) {
    const collection = resolveCollectionInitializer(
      expression.expression,
      sourceFile,
      rootDir,
      checker,
      seen,
    );
    const argument = unwrapExpression(expression.argumentExpression);
    if (!collection || !argument) {
      return null;
    }
    if (ts.isArrayLiteralExpression(collection) && ts.isNumericLiteral(argument)) {
      return unwrapExpression(collection.elements[Number(argument.text)]);
    }
    if (ts.isObjectLiteralExpression(collection) && ts.isStringLiteralLike(argument)) {
      const collectionSourceFile = collection.getSourceFile();
      const property = collection.properties.find(
        (candidate): candidate is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
          (ts.isPropertyAssignment(candidate) || ts.isShorthandPropertyAssignment(candidate)) &&
          candidate.name.getText(collectionSourceFile).replace(/^['"]|['"]$/g, "") ===
            argument.text,
      );
      if (!property) {
        return null;
      }
      return ts.isPropertyAssignment(property)
        ? unwrapExpression(property.initializer)
        : resolveShorthandInitializer(property, collectionSourceFile, rootDir, checker);
    }
    return null;
  }
  if (!ts.isPropertyAccessExpression(expression)) {
    return null;
  }
  const resolved = resolveExpressionDeclaration(expression, sourceFile, rootDir, checker);
  if (resolved && ts.isPropertyAssignment(resolved.declaration)) {
    return unwrapExpression(resolved.declaration.initializer);
  }
  if (resolved && ts.isShorthandPropertyAssignment(resolved.declaration)) {
    return resolveShorthandInitializer(resolved.declaration, resolved.sourceFile, rootDir, checker);
  }
  const objectLiteral = resolveCollectionInitializer(
    expression.expression,
    sourceFile,
    rootDir,
    checker,
    seen,
  );
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) {
    return null;
  }
  const objectSourceFile = objectLiteral.getSourceFile();
  const property = objectLiteral.properties.find(
    (candidate): candidate is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
      (ts.isPropertyAssignment(candidate) || ts.isShorthandPropertyAssignment(candidate)) &&
      candidate.name.getText(objectSourceFile) === expression.name.text,
  );
  if (!property) {
    return null;
  }
  return ts.isPropertyAssignment(property)
    ? unwrapExpression(property.initializer)
    : resolveShorthandInitializer(property, objectSourceFile, rootDir, checker);
}

function resolveCollectionInitializer(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker: ts.TypeChecker | undefined,
  seen: Set<string>,
): ts.ArrayLiteralExpression | ts.ObjectLiteralExpression | null {
  const value = unwrapExpression(expression);
  if (!value) {
    return null;
  }
  if (ts.isArrayLiteralExpression(value) || ts.isObjectLiteralExpression(value)) {
    return value;
  }
  const identity = `${value.getSourceFile().fileName}#${value.getStart(value.getSourceFile())}`;
  if (seen.has(identity)) {
    return null;
  }
  seen.add(identity);
  const initializer = resolveStaticInitializer(value, sourceFile, rootDir, checker, seen);
  return initializer
    ? resolveCollectionInitializer(initializer, initializer.getSourceFile(), rootDir, checker, seen)
    : null;
}

function resolveShorthandInitializer(
  property: ts.ShorthandPropertyAssignment,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): ts.Expression | null {
  const valueSymbol = checker?.getShorthandAssignmentValueSymbol(property);
  const declaration = valueSymbol?.valueDeclaration ?? valueSymbol?.declarations?.[0];
  if (declaration && ts.isVariableDeclaration(declaration)) {
    return unwrapExpression(declaration.initializer);
  }
  return resolveStaticInitializer(property.name, sourceFile, rootDir, checker);
}

function isContractBoundRestParameterDecorator(
  decorator: ts.Decorator,
  bindings: RestImportBindings,
  localRouteContracts: ReadonlySet<string>,
): boolean {
  if (!ts.isCallExpression(decorator.expression)) {
    return false;
  }

  const decoratorName = resolveRestImportName(decorator.expression.expression, bindings);
  if (decoratorName !== "Param" && decoratorName !== "Query" && decoratorName !== "Body") {
    return false;
  }

  if (decoratorName === "Param" || decoratorName === "Query") {
    const contractKey = decorator.expression.arguments[1];
    return (
      contractKey !== undefined &&
      (ts.isStringLiteral(contractKey) || ts.isNoSubstitutionTemplateLiteral(contractKey))
    );
  }

  const bodySource = decorator.expression.arguments[0];
  return (
    bodySource !== undefined &&
    isKnownRouteContractExpression(bodySource, bindings, localRouteContracts)
  );
}

function collectRestImportBindings(sourceFile: ts.SourceFile): RestImportBindings {
  const defineRouteContractAliases = new Set<string>();
  const decoratorAliases = new Map<string, RestDecoratorName>();
  const namespaces = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "@croco/protocols-rest"
    ) {
      continue;
    }

    const namedBindings = statement.importClause?.namedBindings;
    if (namedBindings && ts.isNamespaceImport(namedBindings)) {
      namespaces.add(namedBindings.name.text);
      continue;
    }

    if (!namedBindings || !ts.isNamedImports(namedBindings)) {
      continue;
    }

    for (const element of namedBindings.elements) {
      const importedName = (element.propertyName ?? element.name).text;
      const localName = element.name.text;

      if (importedName === "Param" || importedName === "Query" || importedName === "Body") {
        decoratorAliases.set(localName, importedName);
      } else if (importedName === "defineRouteContract") {
        defineRouteContractAliases.add(localName);
      }
    }
  }

  return {
    defineRouteContractAliases,
    decoratorAliases,
    namespaces,
  };
}

function collectLocalRouteContracts(
  sourceFile: ts.SourceFile,
  bindings: RestImportBindings,
): ReadonlySet<string> {
  const routeContracts = new Set<string>();

  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isDefineRouteContractCall(node.initializer, bindings)
    ) {
      routeContracts.add(node.name.text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return routeContracts;
}

function isKnownRouteContractExpression(
  expression: ts.Expression,
  bindings: RestImportBindings,
  localRouteContracts: ReadonlySet<string>,
): boolean {
  if (ts.isIdentifier(expression)) {
    return localRouteContracts.has(expression.text);
  }

  return isDefineRouteContractCall(expression, bindings);
}

function isDefineRouteContractCall(
  expression: ts.Expression,
  bindings: RestImportBindings,
): boolean {
  return (
    ts.isCallExpression(expression) &&
    resolveRestImportName(expression.expression, bindings) === "defineRouteContract"
  );
}

function resolveRestImportName(
  expression: ts.LeftHandSideExpression,
  bindings: RestImportBindings,
): RestDecoratorName | "defineRouteContract" | undefined {
  if (ts.isIdentifier(expression)) {
    if (bindings.defineRouteContractAliases.has(expression.text)) {
      return "defineRouteContract";
    }
    return bindings.decoratorAliases.get(expression.text);
  }

  if (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    bindings.namespaces.has(expression.expression.text)
  ) {
    const importedName = expression.name.text;
    if (
      importedName === "Param" ||
      importedName === "Query" ||
      importedName === "Body" ||
      importedName === "defineRouteContract"
    ) {
      return importedName;
    }
  }

  return undefined;
}

const ROUTE_DECORATORS = new Set([
  "All",
  "Delete",
  "Get",
  "Head",
  "Options",
  "Patch",
  "Post",
  "Put",
]);
const PARAMETER_DECORATORS = new Set(["Body", "Header", "Param", "Query"]);

type ResolvedDeclaration = {
  readonly declaration: ts.Declaration;
  readonly sourceFile: ts.SourceFile;
};

type ContractReference = ResolvedDeclaration & {
  readonly identity: string;
};

type RestDecoratorUse = {
  readonly call: ts.CallExpression;
  readonly lines: readonly string[];
  readonly name: string;
  readonly relativeFile: string;
  readonly sourceFile: ts.SourceFile;
};

type OverloadedRouteDecoratorUse = {
  readonly call: ts.CallExpression;
  readonly callSourceFile: ts.SourceFile;
  readonly decorator: ts.Decorator;
  readonly name: string;
};

function detectRestDecoratorContractGraph({
  lines,
  relativeFile,
  rootDir,
  rule,
  sourceFile,
}: SyntaxDetectorContext): readonly StaticMisuseDiagnostic[] {
  if (!sourceFile.text.includes("@croco/protocols-rest")) {
    return [];
  }

  const diagnostics: StaticMisuseDiagnostic[] = [];

  function visit(node: ts.Node): void {
    if (ts.isMethodDeclaration(node)) {
      diagnostics.push(
        ...inspectRestMethod({
          lines,
          method: node,
          relativeFile,
          rootDir,
          rule,
          sourceFile,
        }),
      );
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return diagnostics;
}

function inspectRestMethod(options: {
  readonly lines: readonly string[];
  readonly method: ts.MethodDeclaration;
  readonly relativeFile: string;
  readonly rootDir: string;
  readonly rule: StaticMisuseRule;
  readonly sourceFile: ts.SourceFile;
}): readonly StaticMisuseDiagnostic[] {
  const { lines, method, relativeFile, rootDir, rule, sourceFile } = options;
  const methodName = method.name.getText(sourceFile);
  const methodContexts = [
    ...getInheritedMethodContexts(method, sourceFile, rootDir),
    { method, sourceFile },
  ];
  const methodDecorators = methodContexts.flatMap((context) =>
    getRestDecorators(context.method, context.sourceFile, rootDir),
  );
  const routeDecorators = methodDecorators.filter((decorator) =>
    ROUTE_DECORATORS.has(decorator.name),
  );
  const responseDecorators = methodDecorators.filter(
    (decorator) => decorator.name === "ResponseSchema",
  );
  const parameterDecorators = methodContexts.flatMap((context) =>
    context.method.parameters.flatMap((parameter) =>
      getRestDecorators(parameter, context.sourceFile, rootDir).filter((decorator) =>
        PARAMETER_DECORATORS.has(decorator.name),
      ),
    ),
  );
  const diagnostics: StaticMisuseDiagnostic[] = [];

  if (routeDecorators.length > 1) {
    for (const decorator of routeDecorators.slice(1)) {
      diagnostics.push(
        createRestDiagnostic({
          action: `Keep exactly one HTTP method decorator on '${methodName}'.`,
          code: "REST_MULTIPLE_ROUTE_DECORATORS",
          decorator,
          lines,
          message: `Route method '${methodName}' has multiple HTTP method decorators (${routeDecorators
            .map((route) => {
              const contract = resolveDecoratorContract(route, route.sourceFile, rootDir);
              return contract ? `@${route.name}(${contract.identity})` : `@${route.name}(loose)`;
            })
            .join(", ")}).`,
          relativeFile,
          rule,
          sourceFile,
        }),
      );
    }
  }

  const primaryRoute = routeDecorators[0];
  const routeContract = primaryRoute
    ? resolveDecoratorContract(primaryRoute, primaryRoute.sourceFile, rootDir)
    : null;
  const hasLooseRoute = primaryRoute !== undefined && isDefinitelyLooseRoute(primaryRoute, rootDir);
  const hasUnclassifiedRoute = primaryRoute !== undefined && !routeContract && !hasLooseRoute;

  for (const parameterDecorator of parameterDecorators) {
    const parameterContract = resolveDecoratorContract(
      parameterDecorator,
      parameterDecorator.sourceFile,
      rootDir,
    );
    if (!parameterContract) {
      continue;
    }

    if (hasUnclassifiedRoute) {
      continue;
    }

    if (!primaryRoute || hasLooseRoute) {
      diagnostics.push(
        createRestDiagnostic({
          action: `Bind '${methodName}' to the same explicit route contract, or use the loose parameter decorator form consistently.`,
          code: "REST_CONTRACT_BINDING_WITHOUT_ROUTE",
          decorator: parameterDecorator,
          lines,
          message: `Route method '${methodName}' binds @${parameterDecorator.name} to contract '${parameterContract.identity}' without a contract-bound route decorator.`,
          relativeFile,
          rule,
          sourceFile,
        }),
      );
      continue;
    }

    if (routeContract && parameterContract.identity !== routeContract.identity) {
      diagnostics.push(
        createRestDiagnostic({
          action: `Pass contract '${routeContract.identity}' to @${parameterDecorator.name} on '${methodName}'.`,
          code: "REST_DECORATOR_CONTRACT_MISMATCH",
          decorator: parameterDecorator,
          lines,
          message: `Route method '${methodName}' uses route contract '${routeContract.identity}' but @${parameterDecorator.name} uses '${parameterContract.identity}'.`,
          relativeFile,
          rule,
          sourceFile,
        }),
      );
    }
  }

  const seenBindings = new Map<string, RestDecoratorUse>();
  for (const parameterDecorator of parameterDecorators) {
    const key = getRequestBindingKey(parameterDecorator, parameterDecorator.sourceFile, rootDir);
    if (!key) {
      continue;
    }
    const existing = seenBindings.get(key);
    if (!existing) {
      seenBindings.set(key, parameterDecorator);
      continue;
    }
    diagnostics.push(
      createRestDiagnostic({
        action: `Remove one of the duplicate ${key} bindings from '${methodName}'.`,
        code: "REST_DUPLICATE_PARAMETER_BINDING",
        decorator: parameterDecorator,
        lines,
        message: `Route method '${methodName}' binds request source '${key}' more than once via @${existing.name} and @${parameterDecorator.name}${
          routeContract ? ` under route contract '${routeContract.identity}'` : ""
        }.`,
        relativeFile,
        rule,
        sourceFile,
      }),
    );
  }

  if (routeContract) {
    const routeResponse = resolveContractResponse(routeContract, rootDir);
    for (const responseDecorator of responseDecorators) {
      const responseArgument = responseDecorator.call.arguments[0];
      if (!responseArgument || !routeResponse) {
        continue;
      }
      const responsePropertyContract =
        ts.isPropertyAccessExpression(responseArgument) && responseArgument.name.text === "response"
          ? resolveContractReference(
              responseArgument.expression,
              responseDecorator.sourceFile,
              rootDir,
            )
          : null;
      const responseIdentity =
        resolveDecoratorContract(responseDecorator, responseDecorator.sourceFile, rootDir)
          ?.identity === routeContract.identity ||
        responsePropertyContract?.identity === routeContract.identity
          ? routeResponse
          : resolveExpressionIdentity(responseArgument, responseDecorator.sourceFile, rootDir);
      if (responseIdentity && responseIdentity !== routeResponse) {
        diagnostics.push(
          createRestDiagnostic({
            action: `Remove @ResponseSchema from '${methodName}' or pass the response declared by '${routeContract.identity}'.`,
            code: "REST_RESPONSE_SCHEMA_CONFLICT",
            decorator: responseDecorator,
            lines,
            message: `Route method '${methodName}' declares response '${routeResponse}' in contract '${routeContract.identity}' but @ResponseSchema uses '${responseIdentity}'.`,
            relativeFile,
            rule,
            sourceFile,
          }),
        );
      }
    }
  }

  return diagnostics;
}

function getRestDecorators(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  rootDir: string,
): readonly RestDecoratorUse[] {
  if (!ts.canHaveDecorators(node)) {
    return [];
  }
  return (ts.getDecorators(node) ?? []).flatMap((decorator) => {
    const expression = decorator.expression;
    if (!ts.isCallExpression(expression)) {
      return [];
    }
    const name = resolveRestDecoratorName(expression.expression, sourceFile, rootDir);
    return name
      ? [
          {
            call: expression,
            lines: sourceFile.text.split(/\r?\n/),
            name,
            relativeFile: getRelativeSourceFile(rootDir, sourceFile),
            sourceFile,
          },
        ]
      : [];
  });
}

function getInheritedMethodContexts(
  method: ts.MethodDeclaration,
  sourceFile: ts.SourceFile,
  rootDir: string,
): readonly { readonly method: ts.MethodDeclaration; readonly sourceFile: ts.SourceFile }[] {
  const owner = method.parent;
  if (!ts.isClassDeclaration(owner)) {
    return [];
  }
  return getInheritedMethodContextsForClass(
    owner,
    method.name.getText(sourceFile),
    sourceFile,
    rootDir,
    new Set(),
  );
}

function getInheritedMethodContextsForClass(
  owner: ts.ClassDeclaration,
  methodName: string,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
): readonly { readonly method: ts.MethodDeclaration; readonly sourceFile: ts.SourceFile }[] {
  const ownerIdentity = `${getRelativeSourceFile(rootDir, sourceFile)}#${
    owner.name?.text ?? "<anonymous>"
  }.${methodName}`;
  if (seen.has(ownerIdentity)) {
    return [];
  }
  seen.add(ownerIdentity);
  const extendsClause = owner.heritageClauses?.find(
    (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
  );
  const baseExpression = extendsClause?.types[0]?.expression;
  if (!baseExpression) {
    return [];
  }
  const resolvedBase = resolveExpressionDeclaration(baseExpression, sourceFile, rootDir);
  if (!resolvedBase || !ts.isClassDeclaration(resolvedBase.declaration)) {
    return [];
  }
  const baseMethod = resolvedBase.declaration.members.find(
    (member): member is ts.MethodDeclaration =>
      ts.isMethodDeclaration(member) && member.name.getText(resolvedBase.sourceFile) === methodName,
  );
  return [
    ...getInheritedMethodContextsForClass(
      resolvedBase.declaration,
      methodName,
      resolvedBase.sourceFile,
      rootDir,
      seen,
    ),
    ...(baseMethod ? [{ method: baseMethod, sourceFile: resolvedBase.sourceFile }] : []),
  ];
}

function resolveRestDecoratorName(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
  seen: Set<string> = new Set(),
): string | null {
  const value = unwrapExpression(expression);
  if (!value) {
    return null;
  }
  if (ts.isConditionalExpression(value)) {
    const trueName = resolveRestDecoratorName(
      value.whenTrue,
      sourceFile,
      rootDir,
      checker,
      new Set(seen),
    );
    const falseName = resolveRestDecoratorName(
      value.whenFalse,
      sourceFile,
      rootDir,
      checker,
      new Set(seen),
    );
    return trueName === falseName ? trueName : null;
  }
  if (ts.isElementAccessExpression(value)) {
    const name = value.argumentExpression ? getStaticString(value.argumentExpression) : null;
    return name && isRestNamespaceExpression(value.expression, sourceFile, rootDir, checker, seen)
      ? name
      : null;
  }
  if (ts.isPropertyAccessExpression(value)) {
    return isRestNamespaceExpression(value.expression, sourceFile, rootDir, checker, seen)
      ? value.name.text
      : null;
  }

  if (ts.isIdentifier(value)) {
    const namespaceBinding = checker
      ? null
      : resolveRestNamespaceBinding(value.text, sourceFile, rootDir);
    if (namespaceBinding) {
      return namespaceBinding;
    }
    const resolved = resolveExpressionDeclaration(value, sourceFile, rootDir, checker);
    if (!resolved) {
      return checker ? null : resolveRestBarrelImportName(value.text, sourceFile, rootDir);
    }
    if (ts.isVariableDeclaration(resolved.declaration)) {
      const identity = `${resolved.sourceFile.fileName}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
      if (seen.has(identity)) {
        return null;
      }
      seen.add(identity);
      const assignment = resolved.declaration.initializer
        ? null
        : findLatestVariableAssignment(
            resolved.declaration,
            value.getStart(sourceFile),
            resolved.sourceFile,
            checker,
          );
      const initializer = unwrapExpression(resolved.declaration.initializer ?? assignment);
      return initializer
        ? resolveRestDecoratorName(initializer, resolved.sourceFile, rootDir, checker, seen)
        : null;
    }
    if (ts.isBindingElement(resolved.declaration)) {
      const variableDeclaration = resolved.declaration.parent.parent;
      return ts.isVariableDeclaration(variableDeclaration) && variableDeclaration.initializer
        ? isRestNamespaceExpression(
            variableDeclaration.initializer,
            resolved.sourceFile,
            rootDir,
            checker,
            seen,
          )
          ? (resolved.declaration.propertyName?.getText(resolved.sourceFile) ??
            resolved.declaration.name.getText(resolved.sourceFile))
          : null
        : null;
    }
    if (ts.isExportDeclaration(resolved.declaration)) {
      return ts.isStringLiteral(resolved.declaration.moduleSpecifier) &&
        resolved.declaration.moduleSpecifier.text === "@croco/protocols-rest"
        ? value.text
        : null;
    }
    if (ts.isExportSpecifier(resolved.declaration)) {
      const exportDeclaration = resolved.declaration.parent.parent;
      return ts.isExportDeclaration(exportDeclaration) &&
        ts.isStringLiteral(exportDeclaration.moduleSpecifier) &&
        exportDeclaration.moduleSpecifier.text === "@croco/protocols-rest"
        ? (resolved.declaration.propertyName?.text ?? resolved.declaration.name.text)
        : null;
    }
    if (!ts.isImportSpecifier(resolved.declaration)) {
      return null;
    }
    const barrelName = resolveRestBarrelImportName(value.text, sourceFile, rootDir);
    if (barrelName) {
      return barrelName;
    }
    const importDeclaration = resolved.declaration.parent.parent.parent;
    if (
      !ts.isImportDeclaration(importDeclaration) ||
      !ts.isStringLiteral(importDeclaration.moduleSpecifier) ||
      importDeclaration.moduleSpecifier.text !== "@croco/protocols-rest"
    ) {
      return null;
    }
    return resolved.declaration.propertyName?.text ?? resolved.declaration.name.text;
  }

  return null;
}

function resolveRestBarrelImportName(
  name: string,
  sourceFile: ts.SourceFile,
  rootDir: string,
): string | null {
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(".") ||
      !statement.importClause?.namedBindings ||
      !ts.isNamedImports(statement.importClause.namedBindings)
    ) {
      continue;
    }
    const specifier = statement.importClause.namedBindings.elements.find(
      (candidate) => candidate.name.text === name,
    );
    if (!specifier) {
      continue;
    }
    const importedFile = resolveRelativeModule(
      sourceFile.fileName,
      statement.moduleSpecifier.text,
      rootDir,
    );
    const importedSource = importedFile ? readSourceFile(importedFile) : null;
    if (!importedSource) {
      return null;
    }
    const originalName = specifier.propertyName?.text ?? specifier.name.text;
    const origin = resolveExportedDeclaration(originalName, importedSource, rootDir, new Set());
    if (origin && ts.isExportDeclaration(origin.declaration)) {
      return originalName;
    }
  }
  return null;
}

function isRestNamespaceExpression(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker: ts.TypeChecker | undefined,
  seen: Set<string>,
): boolean {
  const value = unwrapExpression(expression);
  if (!value || !ts.isIdentifier(value)) {
    return false;
  }
  if (isRestNamespaceImport(value.text, sourceFile)) {
    return true;
  }
  const localDeclaration = checker
    ? null
    : findNearestVariableDeclaration(value.text, sourceFile, value.getStart(sourceFile));
  const resolved = localDeclaration
    ? { declaration: localDeclaration, sourceFile }
    : resolveExpressionDeclaration(value, sourceFile, rootDir, checker);
  if (resolved && ts.isNamespaceImport(resolved.declaration)) {
    const importDeclaration = resolved.declaration.parent.parent;
    return (
      ts.isImportDeclaration(importDeclaration) &&
      ts.isStringLiteral(importDeclaration.moduleSpecifier) &&
      importDeclaration.moduleSpecifier.text === "@croco/protocols-rest"
    );
  }
  if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
    return false;
  }
  const identity = `${resolved.sourceFile.fileName}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
  if (seen.has(identity)) {
    return false;
  }
  seen.add(identity);
  const initializer = resolved.declaration.initializer;
  return initializer
    ? isRestNamespaceExpression(initializer, resolved.sourceFile, rootDir, checker, seen)
    : false;
}

function findNearestVariableDeclaration(
  name: string,
  sourceFile: ts.SourceFile,
  before: number,
): ts.VariableDeclaration | null {
  let nearest: ts.VariableDeclaration | null = null;

  function visit(node: ts.Node): void {
    if (node.getStart(sourceFile) >= before) {
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      (!nearest || node.getStart(sourceFile) > nearest.getStart(sourceFile))
    ) {
      nearest = node;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return nearest;
}

function findLatestVariableAssignment(
  declaration: ts.VariableDeclaration,
  before: number,
  sourceFile: ts.SourceFile,
  checker?: ts.TypeChecker,
): ts.Expression | null {
  let latest: ts.BinaryExpression | null = null;

  function visit(node: ts.Node): void {
    if (node.getStart(sourceFile) >= before) {
      return;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      const assigned = checker
        ? resolveExpressionDeclaration(node.left, sourceFile, sourceFile.fileName, checker)
        : null;
      const sameDeclaration = checker
        ? assigned?.declaration === declaration
        : ts.isIdentifier(declaration.name) && node.left.text === declaration.name.text;
      if (sameDeclaration && (!latest || node.getStart(sourceFile) > latest.getStart(sourceFile))) {
        latest = node;
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return latest?.right ?? null;
}

function resolveRestNamespaceBinding(
  name: string,
  sourceFile: ts.SourceFile,
  rootDir: string,
): string | null {
  let resolvedName: string | null = null;

  function visit(node: ts.Node): void {
    if (resolvedName) {
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isRestNamespaceExpression(node.initializer, sourceFile, rootDir, undefined, new Set())
    ) {
      const binding = node.name.elements.find(
        (element) => ts.isIdentifier(element.name) && element.name.text === name,
      );
      if (binding) {
        resolvedName =
          binding.propertyName?.getText(sourceFile) ?? binding.name.getText(sourceFile);
        return;
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return resolvedName;
}

function isRestNamespaceImport(name: string, sourceFile: ts.SourceFile): boolean {
  return sourceFile.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "@croco/protocols-rest" &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamespaceImport(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.name.text === name,
  );
}

function resolveDecoratorContract(
  decorator: RestDecoratorUse,
  sourceFile: ts.SourceFile,
  rootDir: string,
): ContractReference | null {
  const args = decorator.call.arguments;
  let candidate: ts.Expression | undefined;

  if (ROUTE_DECORATORS.has(decorator.name)) {
    candidate = args[0];
  } else if (decorator.name === "Param" || decorator.name === "Query") {
    candidate = args.length >= 2 ? args[0] : undefined;
  } else if (decorator.name === "Body" || decorator.name === "ResponseSchema") {
    candidate = args[0];
  }

  if (!candidate || ts.isStringLiteralLike(candidate)) {
    return null;
  }
  return resolveContractReference(candidate, sourceFile, rootDir);
}

function isDefinitelyLooseRoute(decorator: RestDecoratorUse, rootDir: string): boolean {
  return isDefinitelyLooseRouteCall(decorator.call, decorator.sourceFile, rootDir);
}

function isDefinitelyLooseRouteCall(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): boolean {
  const argument = call.arguments[0];
  return (
    argument === undefined ||
    (checker ? isDefinitelyStringType(checker.getTypeAtLocation(argument), checker) : false) ||
    resolveStaticString(argument, sourceFile, rootDir, new Set())
  );
}

function isDefinitelyStringType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return false;
  }
  return checker.isTypeAssignableTo(type, checker.getStringType());
}

function resolveStaticString(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
): boolean {
  const value = unwrapExpression(expression);
  if (!value) {
    return false;
  }
  if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) {
    return true;
  }
  if (!ts.isIdentifier(value)) {
    return false;
  }
  const resolved = resolveExpressionDeclaration(value, sourceFile, rootDir);
  if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
    return false;
  }
  if (
    resolved.declaration.type?.kind === ts.SyntaxKind.StringKeyword ||
    resolved.declaration.type?.kind === ts.SyntaxKind.TemplateLiteralType
  ) {
    return true;
  }
  const identity = `${resolved.sourceFile.fileName}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
  if (seen.has(identity)) {
    return false;
  }
  seen.add(identity);
  return resolved.declaration.initializer
    ? resolveStaticString(resolved.declaration.initializer, resolved.sourceFile, rootDir, seen)
    : false;
}

function resolveContractReference(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): ContractReference | null {
  const resolved = resolveExpressionDeclaration(expression, sourceFile, rootDir, checker);
  if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
    return null;
  }
  const initializer = unwrapExpression(resolved.declaration.initializer);
  if (
    !initializer ||
    !isRouteContractInitializer(initializer, resolved.sourceFile, rootDir, checker)
  ) {
    return null;
  }
  const name = resolved.declaration.name.getText(resolved.sourceFile);
  return {
    ...resolved,
    identity: `${getRelativeSourceFile(rootDir, resolved.sourceFile)}#${name}`,
  };
}

function isRouteContractInitializer(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): boolean {
  if (ts.isCallExpression(expression)) {
    return (
      resolveRestDecoratorName(expression.expression, sourceFile, rootDir, checker) ===
      "defineRouteContract"
    );
  }
  return (
    ts.isObjectLiteralExpression(expression) &&
    expression.properties.some((property) => property.name?.getText() === "method") &&
    expression.properties.some((property) => property.name?.getText() === "path")
  );
}

type ContractResponsePresence = "present" | "absent" | "unresolved";
type ObjectResponsePresence = ContractResponsePresence | "not-found";

function classifyRouteDecoratorResponsePresence(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): ContractResponsePresence {
  const argumentExpression = call.arguments[0];
  if (argumentExpression && checker) {
    const semanticPresence = classifyContractResponseType(
      checker.getTypeAtLocation(argumentExpression),
      argumentExpression,
      checker,
    );
    if (semanticPresence !== "unresolved") {
      return semanticPresence;
    }
  }
  return argumentExpression
    ? classifyRouteContractExpressionResponsePresence(
        argumentExpression,
        sourceFile,
        rootDir,
        checker,
        new Set(),
      )
    : "unresolved";
}

function classifyContractResponseType(
  type: ts.Type,
  location: ts.Node,
  checker: ts.TypeChecker,
): ContractResponsePresence {
  if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) !== 0) {
    return "unresolved";
  }
  if (type.isUnion()) {
    const memberPresence = type.types.map((member) =>
      classifyContractResponseType(member, location, checker),
    );
    return memberPresence.some((presence) => presence === "present")
      ? "present"
      : memberPresence.every((presence) => presence === "absent")
        ? "absent"
        : "unresolved";
  }
  if (!checker.getPropertyOfType(type, "method") || !checker.getPropertyOfType(type, "path")) {
    return "unresolved";
  }
  const response = checker.getPropertyOfType(type, "response");
  if (!response) {
    return "absent";
  }
  const responseType = checker.getTypeOfSymbolAtLocation(response, location);
  if ((responseType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
    return "unresolved";
  }
  const responseTypes = responseType.isUnion() ? responseType.types : [responseType];
  return responseTypes.every(
    (member) => (member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Never)) !== 0,
  )
    ? "absent"
    : "present";
}

function classifyRouteContractExpressionResponsePresence(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker: ts.TypeChecker | undefined,
  seen: Set<string>,
): ContractResponsePresence {
  const value = unwrapExpression(expression);
  if (!value) {
    return "unresolved";
  }
  const identity = `${value.getSourceFile().fileName}#${value.getStart(value.getSourceFile())}`;
  if (seen.has(identity)) {
    return "unresolved";
  }
  seen.add(identity);

  const contract = resolveContractReference(value, sourceFile, rootDir, checker);
  if (contract) {
    return classifyContractResponsePresence(contract, rootDir, checker);
  }
  if (ts.isConditionalExpression(value)) {
    const branchPresence = [value.whenTrue, value.whenFalse].map((branch) =>
      classifyRouteContractExpressionResponsePresence(
        branch,
        sourceFile,
        rootDir,
        checker,
        new Set(seen),
      ),
    );
    return branchPresence.every((presence) => presence === "absent")
      ? "absent"
      : branchPresence.some((presence) => presence === "present")
        ? "present"
        : "unresolved";
  }

  const initializer = resolveStaticInitializer(value, sourceFile, rootDir, checker);
  if (initializer) {
    return classifyRouteContractExpressionResponsePresence(
      initializer,
      initializer.getSourceFile(),
      rootDir,
      checker,
      seen,
    );
  }

  const objectLiteral = ts.isCallExpression(value)
    ? resolveRestDecoratorName(value.expression, sourceFile, rootDir, checker) ===
      "defineRouteContract"
      ? unwrapExpression(value.arguments[0])
      : null
    : value;
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) {
    return "unresolved";
  }
  const presence = classifyObjectResponsePresence(
    objectLiteral,
    sourceFile,
    rootDir,
    new Set(),
    checker,
  );
  return presence === "not-found" ? "absent" : presence;
}

function classifyContractResponsePresence(
  contract: ContractReference,
  rootDir: string,
  checker?: ts.TypeChecker,
): ContractResponsePresence {
  if (!ts.isVariableDeclaration(contract.declaration)) {
    return "unresolved";
  }
  const initializer = unwrapExpression(contract.declaration.initializer);
  if (!initializer) {
    return "unresolved";
  }
  const objectLiteral = ts.isCallExpression(initializer)
    ? unwrapExpression(initializer.arguments[0])
    : initializer;
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) {
    return "unresolved";
  }
  const presence = classifyObjectResponsePresence(
    objectLiteral,
    contract.sourceFile,
    rootDir,
    new Set(),
    checker,
  );
  return presence === "not-found" ? "absent" : presence;
}

function classifyObjectResponsePresence(
  objectLiteral: ts.ObjectLiteralExpression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
  checker?: ts.TypeChecker,
): ObjectResponsePresence {
  for (const property of [...objectLiteral.properties].reverse()) {
    if (ts.isSpreadAssignment(property)) {
      const spreadPresence = classifySpreadResponsePresence(
        property.expression,
        sourceFile,
        rootDir,
        new Set(seen),
        checker,
      );
      if (spreadPresence !== "not-found") {
        return spreadPresence;
      }
      continue;
    }

    if (!property.name) {
      continue;
    }
    const staticName = resolveStaticPropertyName(
      property.name,
      sourceFile,
      rootDir,
      new Set(seen),
      checker,
    );
    if (staticName === null) {
      return "unresolved";
    }
    if (staticName !== "response") {
      continue;
    }

    if (ts.isPropertyAssignment(property)) {
      return classifyResponseValue(
        property.initializer,
        sourceFile,
        rootDir,
        new Set(seen),
        checker,
      );
    }
    if (ts.isShorthandPropertyAssignment(property)) {
      return classifyResponseValue(property.name, sourceFile, rootDir, new Set(seen), checker);
    }
    return "unresolved";
  }

  return "not-found";
}

function resolveStaticPropertyName(
  name: ts.PropertyName,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
  checker?: ts.TypeChecker,
): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (!ts.isComputedPropertyName(name)) {
    return null;
  }
  const expression = unwrapExpression(name.expression);
  if (!expression) {
    return null;
  }
  if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) {
    return expression.text;
  }
  if (!ts.isIdentifier(expression)) {
    return null;
  }
  const resolved = resolveExpressionDeclaration(expression, sourceFile, rootDir, checker);
  if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
    return null;
  }
  const identity = `${resolved.sourceFile.fileName}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
  if (seen.has(identity)) {
    return null;
  }
  seen.add(identity);
  const initializer = unwrapExpression(resolved.declaration.initializer);
  return initializer && (ts.isStringLiteralLike(initializer) || ts.isNumericLiteral(initializer))
    ? initializer.text
    : null;
}

function classifySpreadResponsePresence(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
  checker?: ts.TypeChecker,
): ObjectResponsePresence {
  const value = unwrapExpression(expression);
  if (!value) {
    return "unresolved";
  }
  if (ts.isObjectLiteralExpression(value)) {
    return classifyObjectResponsePresence(value, sourceFile, rootDir, seen, checker);
  }
  const resolved = resolveExpressionDeclaration(value, sourceFile, rootDir, checker);
  if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
    return "unresolved";
  }
  const identity = `${resolved.sourceFile.fileName}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
  if (seen.has(identity)) {
    return "unresolved";
  }
  seen.add(identity);
  const initializer = unwrapExpression(resolved.declaration.initializer);
  if (!initializer) {
    return "unresolved";
  }
  if (
    ts.isCallExpression(initializer) &&
    isObjectAssignCall(initializer, resolved.sourceFile, rootDir, checker)
  ) {
    return classifyObjectAssignResponsePresence(
      initializer,
      resolved.sourceFile,
      rootDir,
      seen,
      checker,
    );
  }
  const spreadObject =
    ts.isCallExpression(initializer) &&
    resolveRestDecoratorName(initializer.expression, resolved.sourceFile, rootDir, checker) ===
      "defineRouteContract"
      ? unwrapExpression(initializer.arguments[0])
      : initializer;
  return spreadObject && ts.isObjectLiteralExpression(spreadObject)
    ? classifyObjectResponsePresence(spreadObject, resolved.sourceFile, rootDir, seen, checker)
    : "unresolved";
}

function isObjectAssignCall(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): boolean {
  if (
    !ts.isPropertyAccessExpression(call.expression) ||
    !ts.isIdentifier(call.expression.expression) ||
    call.expression.expression.text !== "Object" ||
    call.expression.name.text !== "assign"
  ) {
    return false;
  }
  const objectBinding = resolveExpressionDeclaration(
    call.expression.expression,
    sourceFile,
    rootDir,
    checker,
  );
  return !objectBinding || objectBinding.sourceFile.isDeclarationFile;
}

function classifyObjectAssignResponsePresence(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
  checker?: ts.TypeChecker,
): ObjectResponsePresence {
  for (const argument of [...call.arguments].reverse()) {
    const value = unwrapExpression(argument);
    if (!value) {
      return "unresolved";
    }
    if (ts.isObjectLiteralExpression(value)) {
      const presence = classifyObjectResponsePresence(
        value,
        sourceFile,
        rootDir,
        new Set(seen),
        checker,
      );
      if (presence !== "not-found") {
        return presence;
      }
      continue;
    }
    const presence = classifySpreadResponsePresence(
      value,
      sourceFile,
      rootDir,
      new Set(seen),
      checker,
    );
    if (presence !== "not-found") {
      return presence;
    }
  }
  return "not-found";
}

function classifyResponseValue(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
  checker?: ts.TypeChecker,
): ContractResponsePresence {
  const value = unwrapExpression(expression);
  if (!value) {
    return "unresolved";
  }
  if ((ts.isIdentifier(value) && value.text === "undefined") || ts.isVoidExpression(value)) {
    return "absent";
  }
  if (!ts.isIdentifier(value)) {
    return "present";
  }
  const resolved = resolveExpressionDeclaration(value, sourceFile, rootDir, checker);
  if (!resolved || !ts.isVariableDeclaration(resolved.declaration)) {
    return "unresolved";
  }
  const identity = `${resolved.sourceFile.fileName}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
  if (seen.has(identity)) {
    return "unresolved";
  }
  seen.add(identity);
  const initializer = resolved.declaration.initializer;
  return initializer
    ? classifyResponseValue(initializer, resolved.sourceFile, rootDir, seen, checker)
    : "unresolved";
}

function resolveContractResponse(contract: ContractReference, rootDir: string): string | null {
  if (!ts.isVariableDeclaration(contract.declaration)) {
    return null;
  }
  const initializer = unwrapExpression(contract.declaration.initializer);
  if (!initializer) {
    return null;
  }
  const objectLiteral = ts.isCallExpression(initializer)
    ? unwrapExpression(initializer.arguments[0])
    : initializer;
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) {
    return null;
  }
  const responseProperty = objectLiteral.properties.find(
    (property) => property.name?.getText(contract.sourceFile) === "response",
  );
  if (!responseProperty) {
    return null;
  }
  if (ts.isPropertyAssignment(responseProperty)) {
    return (
      resolveExpressionIdentity(responseProperty.initializer, contract.sourceFile, rootDir) ??
      `${getRelativeSourceFile(rootDir, contract.sourceFile)}@${responseProperty.initializer.getStart(contract.sourceFile)}`
    );
  }
  if (ts.isShorthandPropertyAssignment(responseProperty)) {
    return resolveExpressionIdentity(responseProperty.name, contract.sourceFile, rootDir);
  }
  return null;
}

function getRequestBindingKey(
  decorator: RestDecoratorUse,
  sourceFile: ts.SourceFile,
  rootDir: string,
): string | null {
  if (decorator.name === "Body") {
    return "body";
  }
  if (!["Header", "Param", "Query"].includes(decorator.name)) {
    return null;
  }
  const contract = resolveDecoratorContract(decorator, sourceFile, rootDir);
  const nameArgument = contract ? decorator.call.arguments[1] : decorator.call.arguments[0];
  const name = nameArgument ? getStaticString(nameArgument) : null;
  if (name === null) {
    return null;
  }
  const normalizedName = decorator.name === "Header" ? name.toLowerCase() : name;
  return `${decorator.name.toLowerCase()}:${normalizedName}`;
}

function getStaticString(expression: ts.Expression): string | null {
  const value = unwrapExpression(expression);
  return value && ts.isStringLiteralLike(value) ? value.text : null;
}

function createRestDiagnostic(options: {
  readonly action: string;
  readonly code: string;
  readonly decorator: RestDecoratorUse;
  readonly lines?: readonly string[];
  readonly message: string;
  readonly relativeFile?: string;
  readonly rule: StaticMisuseRule;
  readonly sourceFile?: ts.SourceFile;
}): StaticMisuseDiagnostic {
  const { action, code, decorator, message, rule } = options;
  const start = decorator.sourceFile.getLineAndCharacterOfPosition(
    decorator.call.getStart(decorator.sourceFile),
  );
  return {
    action,
    code,
    column: start.character + 1,
    excerpt: (decorator.lines[start.line] ?? "").trim(),
    file: decorator.relativeFile,
    line: start.line + 1,
    message,
    ruleId: rule.id,
  };
}

function resolveExpressionIdentity(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
): string | null {
  const value = unwrapExpression(expression);
  if (!value) {
    return null;
  }
  if (ts.isPropertyAccessExpression(value)) {
    const base = resolveExpressionIdentity(value.expression, sourceFile, rootDir);
    return base ? `${base}.${value.name.text}` : null;
  }
  const resolved = resolveExpressionDeclaration(value, sourceFile, rootDir);
  if (!resolved) {
    return null;
  }
  if (ts.isVariableDeclaration(resolved.declaration)) {
    const initializer = unwrapExpression(resolved.declaration.initializer);
    if (initializer && ts.isIdentifier(initializer)) {
      return resolveExpressionIdentity(initializer, resolved.sourceFile, rootDir);
    }
    return `${getRelativeSourceFile(rootDir, resolved.sourceFile)}#${resolved.declaration.name.getText(resolved.sourceFile)}`;
  }
  return null;
}

function resolveExpressionDeclaration(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  rootDir: string,
  checker?: ts.TypeChecker,
): ResolvedDeclaration | null {
  const value = unwrapExpression(expression);
  if (!value) {
    return null;
  }
  if (checker) {
    const symbol = checker.getSymbolAtLocation(value);
    if (symbol) {
      const target =
        (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
      let declaration =
        target.valueDeclaration ??
        target.declarations?.[0] ??
        symbol.valueDeclaration ??
        symbol.declarations?.[0];
      if (declaration && ts.isShorthandPropertyAssignment(declaration)) {
        const valueSymbol = checker.getShorthandAssignmentValueSymbol(declaration);
        declaration =
          valueSymbol?.valueDeclaration ?? valueSymbol?.declarations?.[0] ?? declaration;
      }
      if (declaration) {
        return { declaration, sourceFile: declaration.getSourceFile() };
      }
    }
  }
  if (!ts.isIdentifier(value)) {
    return null;
  }
  return resolveIdentifierDeclaration(value.text, sourceFile, rootDir, new Set());
}

function resolveIdentifierDeclaration(
  name: string,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
): ResolvedDeclaration | null {
  const key = `${sourceFile.fileName}#${name}`;
  if (seen.has(key)) {
    return null;
  }
  seen.add(key);

  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      const declaration = statement.declarationList.declarations.find(
        (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name,
      );
      if (declaration) {
        const initializer = unwrapExpression(declaration.initializer);
        if (initializer && ts.isIdentifier(initializer)) {
          return (
            resolveIdentifierDeclaration(initializer.text, sourceFile, rootDir, seen) ?? {
              declaration,
              sourceFile,
            }
          );
        }
        return { declaration, sourceFile };
      }
    }

    if (ts.isClassDeclaration(statement) && statement.name?.text === name) {
      return { declaration: statement, sourceFile };
    }

    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) {
        continue;
      }
      const specifier = bindings.elements.find((candidate) => candidate.name.text === name);
      if (!specifier) {
        continue;
      }
      const moduleName = statement.moduleSpecifier.text;
      if (moduleName === "@croco/protocols-rest") {
        return { declaration: specifier, sourceFile };
      }
      const importedFile = resolveRelativeModule(sourceFile.fileName, moduleName, rootDir);
      if (!importedFile) {
        return null;
      }
      const importedSource = readSourceFile(importedFile);
      return importedSource
        ? resolveExportedDeclaration(
            specifier.propertyName?.text ?? specifier.name.text,
            importedSource,
            rootDir,
            seen,
          )
        : null;
    }
  }

  return resolveExportedDeclaration(name, sourceFile, rootDir, seen);
}

function resolveExportedDeclaration(
  name: string,
  sourceFile: ts.SourceFile,
  rootDir: string,
  seen: Set<string>,
): ResolvedDeclaration | null {
  const exportKey = `export:${sourceFile.fileName}#${name}`;
  if (seen.has(exportKey)) {
    return null;
  }
  seen.add(exportKey);

  for (const statement of sourceFile.statements) {
    if (
      ts.isClassDeclaration(statement) &&
      statement.name?.text === name &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      return { declaration: statement, sourceFile };
    }
    if (
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      const declaration = statement.declarationList.declarations.find(
        (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name,
      );
      if (declaration) {
        return { declaration, sourceFile };
      }
    }
    if (!ts.isExportDeclaration(statement)) {
      continue;
    }
    if (!statement.exportClause) {
      if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue;
      }
      if (statement.moduleSpecifier.text === "@croco/protocols-rest") {
        return { declaration: statement, sourceFile };
      }
      const exportedFile = resolveRelativeModule(
        sourceFile.fileName,
        statement.moduleSpecifier.text,
        rootDir,
      );
      if (!exportedFile) {
        continue;
      }
      const exportedSource = readSourceFile(exportedFile);
      const resolved = exportedSource
        ? resolveExportedDeclaration(name, exportedSource, rootDir, seen)
        : null;
      if (resolved) {
        return resolved;
      }
      continue;
    }
    if (!ts.isNamedExports(statement.exportClause)) {
      continue;
    }
    const specifier = statement.exportClause.elements.find(
      (candidate) => candidate.name.text === name,
    );
    if (!specifier) {
      continue;
    }
    const originalName = specifier.propertyName?.text ?? specifier.name.text;
    if (!statement.moduleSpecifier) {
      return resolveIdentifierDeclaration(originalName, sourceFile, rootDir, seen);
    }
    if (!ts.isStringLiteral(statement.moduleSpecifier)) {
      return null;
    }
    if (statement.moduleSpecifier.text === "@croco/protocols-rest") {
      return { declaration: specifier, sourceFile };
    }
    const exportedFile = resolveRelativeModule(
      sourceFile.fileName,
      statement.moduleSpecifier.text,
      rootDir,
    );
    if (!exportedFile) {
      return null;
    }
    const exportedSource = readSourceFile(exportedFile);
    return exportedSource
      ? resolveExportedDeclaration(originalName, exportedSource, rootDir, seen)
      : null;
  }
  return null;
}

function resolveRelativeModule(
  containingFile: string,
  moduleName: string,
  rootDir: string,
): string | null {
  if (!moduleName.startsWith(".")) {
    return null;
  }
  const absoluteContainingFile = resolve(rootDir, containingFile);
  const base = resolve(absoluteContainingFile, "..", moduleName);
  const sourceBase = base.replace(/\.(?:c|m)?jsx?$/, "");
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${sourceBase}.ts`,
    `${sourceBase}.tsx`,
    `${sourceBase}.mts`,
    `${sourceBase}.cts`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(sourceBase, "index.ts"),
    join(sourceBase, "index.tsx"),
  ];
  return (
    candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null
  );
}

function readSourceFile(filePath: string): ts.SourceFile | null {
  if (!existsSync(filePath)) {
    return null;
  }
  return ts.createSourceFile(
    filePath,
    readFileSync(filePath, "utf-8"),
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(filePath),
  );
}

function getRelativeSourceFile(rootDir: string, sourceFile: ts.SourceFile): string {
  const absoluteFile = isAbsolute(sourceFile.fileName)
    ? sourceFile.fileName
    : resolve(rootDir, sourceFile.fileName);
  return toPosixPath(relative(rootDir, absoluteFile));
}

function unwrapExpression(expression: ts.Expression | undefined): ts.Expression | null {
  let current = expression;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current ?? null;
}

function isCatchBlockEmpty(block: ts.Block): boolean {
  return block.statements.every((statement) => ts.isEmptyStatement(statement));
}

function getScriptKind(relativeFile: string): ts.ScriptKind {
  if (relativeFile.endsWith(".tsx")) {
    return ts.ScriptKind.TSX;
  }

  if (relativeFile.endsWith(".jsx")) {
    return ts.ScriptKind.JSX;
  }

  if (
    relativeFile.endsWith(".js") ||
    relativeFile.endsWith(".cjs") ||
    relativeFile.endsWith(".mjs")
  ) {
    return ts.ScriptKind.JS;
  }

  return ts.ScriptKind.TS;
}

function isProductionPackageSourceFile(relativeFile: string): boolean {
  const parts = toPosixPath(relativeFile).split("/");

  return (
    parts[0] === "packages" &&
    parts.length >= 4 &&
    parts[2] === "src" &&
    !parts.includes("tests") &&
    !parts.includes("__tests__") &&
    !relativeFile.endsWith(".spec.js") &&
    !relativeFile.endsWith(".test.js") &&
    !relativeFile.endsWith(".spec.jsx") &&
    !relativeFile.endsWith(".test.jsx") &&
    !relativeFile.endsWith(".spec.ts") &&
    !relativeFile.endsWith(".test.ts") &&
    !relativeFile.endsWith(".spec.tsx") &&
    !relativeFile.endsWith(".test.tsx")
  );
}

function isRestContractGraphSourceFile(relativeFile: string): boolean {
  if (isProductionPackageSourceFile(relativeFile)) {
    return true;
  }

  const parts = toPosixPath(relativeFile).split("/");
  return (
    parts[0] === "packages" &&
    parts[1] === "create-croco-app" &&
    parts[2] === "templates" &&
    parts.includes("src") &&
    !parts.includes("tests") &&
    !parts.includes("__tests__") &&
    !relativeFile.endsWith(".spec.ts") &&
    !relativeFile.endsWith(".test.ts")
  );
}

function stripLineComment(line: string): string {
  return line.replace(/\/\/.*$/, "");
}

function isIndexInsideStringLiteral(line: string, index: number): boolean {
  let quote: string | null = null;
  let escaped = false;

  for (let currentIndex = 0; currentIndex < index; currentIndex += 1) {
    const char = line[currentIndex];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (quote !== null) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    }
  }

  return quote !== null;
}

function toPosixPath(path: string): string {
  return path.split("\\").join("/");
}

function walkSourceFiles(dir: string, results: string[] = []): string[] {
  if (!existsSync(dir)) {
    return results;
  }

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "coverage" ||
        entry.name === ".turbo"
      ) {
        continue;
      }
      walkSourceFiles(fullPath, results);
      continue;
    }

    if (entry.isFile() && sourceFilePattern.test(entry.name)) {
      results.push(fullPath);
    }
  }

  return results.sort();
}

function readIgnoreCodes(line: string, prefix: string): readonly string[] | null {
  const prefixIndex = line.indexOf(prefix);
  if (prefixIndex === -1) {
    return null;
  }

  const afterPrefix = line.slice(prefixIndex + prefix.length).trim();
  if (!afterPrefix || afterPrefix.startsWith("--")) {
    return ["*"];
  }

  return afterPrefix
    .split(/\s+/)
    .filter((part) => part !== "--")
    .map((part) => part.trim())
    .filter(Boolean);
}

function includesIgnoreCode(codes: readonly string[] | null, code: string): boolean {
  return codes !== null && (codes.includes("*") || codes.includes(code));
}

function isLineIgnored(lines: readonly string[], lineIndex: number, code: string): boolean {
  const lineIgnoreCodes = readIgnoreCodes(lines[lineIndex] ?? "", ignoreLinePrefix);
  if (includesIgnoreCode(lineIgnoreCodes, code)) {
    return true;
  }

  if (lineIndex === 0) {
    return false;
  }

  const previousLineIgnoreCodes = readIgnoreCodes(lines[lineIndex - 1] ?? "", ignoreNextLinePrefix);
  return includesIgnoreCode(previousLineIgnoreCodes, code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function currentIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function readPackageName(rootDir: string, relativeFile: string): string | null {
  const parts = toPosixPath(relativeFile).split("/");

  if (parts[0] !== "scripts" && parts[0] !== "tooling" && (parts[0] !== "packages" || !parts[1])) {
    return null;
  }

  const packageJsonPath =
    parts[0] === "packages"
      ? join(rootDir, "packages", parts[1], "package.json")
      : join(rootDir, "package.json");

  if (!existsSync(packageJsonPath)) {
    return null;
  }

  try {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as unknown;

    if (isRecord(packageJson) && typeof packageJson.name === "string") {
      return packageJson.name;
    }
  } catch {
    return null;
  }

  return null;
}

function createAllowlistDiagnostic(
  rule: StaticMisuseRule,
  allowlistPath: string,
  message: string,
  action: string,
): StaticMisuseDiagnostic {
  return {
    code: rule.code,
    ruleId: rule.id,
    file: allowlistPath,
    line: 1,
    column: 1,
    message,
    excerpt: allowlistPath,
    action,
  };
}

function loadAllowlist(rootDir: string, rule: StaticMisuseRule): LoadedStaticMisuseAllowlist {
  const allowlistPath = rule.allowlistPath;

  if (!allowlistPath) {
    return { entries: [], diagnostics: [] };
  }

  const fullPath = join(rootDir, allowlistPath);

  if (!existsSync(fullPath)) {
    return { entries: [], diagnostics: [] };
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(readFileSync(fullPath, "utf-8")) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    return {
      entries: [],
      diagnostics: [
        createAllowlistDiagnostic(
          rule,
          allowlistPath,
          `Static misuse allowlist is not valid JSON: ${message}`,
          "Fix the allowlist JSON before relying on reviewed static misuse exceptions.",
        ),
      ],
    };
  }

  if (
    !isRecord(parsed) ||
    parsed.schemaVersion !== 1 ||
    !Number.isInteger(parsed.baselineEntryCount) ||
    Number(parsed.baselineEntryCount) < 0 ||
    !Array.isArray(parsed.entries)
  ) {
    return {
      entries: [],
      diagnostics: [
        createAllowlistDiagnostic(
          rule,
          allowlistPath,
          "Static misuse allowlist must use schemaVersion 1, a non-negative integer baselineEntryCount, and an entries array.",
          "Write the allowlist as { schemaVersion: 1, baselineEntryCount: entries.length, entries: [...] }.",
        ),
      ],
    };
  }

  const allowlist = parsed as StaticMisuseAllowlist;

  const entries: StaticMisuseAllowlistEntry[] = [];
  const diagnostics: StaticMisuseDiagnostic[] = [];

  if (allowlist.entries.length !== allowlist.baselineEntryCount) {
    diagnostics.push(
      createAllowlistDiagnostic(
        rule,
        allowlistPath,
        `Static misuse allowlist has ${allowlist.entries.length} entries but baselineEntryCount is ${allowlist.baselineEntryCount}.`,
        "Remove the new suppression or deliberately update baselineEntryCount in the same reviewed change.",
      ),
    );
  }

  allowlist.entries.forEach((entry, index) => {
    const validation = validateAllowlistEntry(rootDir, entry, rule);

    if (isValidAllowlistEntry(validation)) {
      entries.push(validation.entry);
      return;
    }

    diagnostics.push(
      createAllowlistDiagnostic(
        rule,
        allowlistPath,
        `Static misuse allowlist entry ${index} is invalid: ${validation.reason}`,
        "Each allowlist entry must name package, file, line, excerpt, reason, owner, and a current expiresOn date, and it must match the current source line.",
      ),
    );
  });

  return { entries, diagnostics };
}

function validateAllowlistEntry(
  rootDir: string,
  entry: unknown,
  rule: StaticMisuseRule,
): StaticMisuseAllowlistEntryValidation {
  if (!isRecord(entry)) {
    return { ok: false, reason: "entry must be an object" };
  }

  if (!isNonEmptyString(entry.package)) {
    return { ok: false, reason: "package must be a non-empty string" };
  }

  if (!isNonEmptyString(entry.file)) {
    return { ok: false, reason: "file must be a non-empty string" };
  }

  const line = entry.line;

  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) {
    return { ok: false, reason: "line must be a positive integer" };
  }

  if (!isNonEmptyString(entry.excerpt)) {
    return { ok: false, reason: "excerpt must be a non-empty string" };
  }

  if (!isNonEmptyString(entry.reason)) {
    return { ok: false, reason: "reason must be a non-empty string" };
  }

  if (!isNonEmptyString(entry.owner)) {
    return { ok: false, reason: "owner must be a non-empty string" };
  }

  if (!isNonEmptyString(entry.expiresOn) || !isValidIsoDate(entry.expiresOn)) {
    return { ok: false, reason: "expiresOn must be a valid YYYY-MM-DD date" };
  }

  const today = currentIsoDate();
  if (entry.expiresOn < today) {
    return { ok: false, reason: `expiresOn is stale (${entry.expiresOn} is before ${today})` };
  }

  const relativeFile = toPosixPath(entry.file);

  if (rule.id === deterministicLocaleCompareRule.id) {
    if (
      !sourceFilePattern.test(relativeFile) ||
      !isDeterministicGenerationSourceFile(relativeFile) ||
      relativeFile.split("/").includes("..")
    ) {
      return {
        ok: false,
        reason: "file must point at an in-scope deterministic generation source",
      };
    }
  } else if (!isProductionPackageSourceFile(relativeFile)) {
    return { ok: false, reason: "file must point at production packages/*/src source" };
  }

  const packageName = readPackageName(rootDir, relativeFile);

  if (packageName !== entry.package) {
    return {
      ok: false,
      reason: `package must match ${packageName ?? "the source package name"}`,
    };
  }

  const fullPath = join(rootDir, relativeFile);

  if (!existsSync(fullPath)) {
    return { ok: false, reason: "file does not exist" };
  }

  const sourceLine = readFileSync(fullPath, "utf-8").split(/\r?\n/)[line - 1]?.trim();

  if (sourceLine !== entry.excerpt) {
    return { ok: false, reason: "excerpt does not match the current source line" };
  }

  return {
    ok: true,
    entry: {
      package: entry.package,
      file: relativeFile,
      line,
      excerpt: entry.excerpt,
      reason: entry.reason,
      owner: entry.owner,
      expiresOn: entry.expiresOn,
    },
  };
}

function isValidAllowlistEntry(
  validation: StaticMisuseAllowlistEntryValidation,
): validation is { readonly ok: true; readonly entry: StaticMisuseAllowlistEntry } {
  return validation.ok;
}

function isDiagnosticAllowlisted(
  rootDir: string,
  diagnostic: StaticMisuseDiagnostic,
  entries: readonly StaticMisuseAllowlistEntry[],
): boolean {
  const packageName = readPackageName(rootDir, diagnostic.file);

  return entries.some(
    (entry) =>
      entry.package === packageName &&
      entry.file === diagnostic.file &&
      entry.line === diagnostic.line &&
      entry.excerpt === diagnostic.excerpt,
  );
}

function scanRule(rootDir: string, rule: StaticMisuseRule): StaticMisuseRuleResult {
  const targetDir = join(rootDir, rule.targetDir);

  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    return {
      id: rule.id,
      code: rule.code,
      title: rule.title,
      targetDir: rule.targetDir,
      status: "missing-target",
      description: rule.description,
      limitation: rule.limitation,
      recovery: rule.recovery,
      diagnostics: [],
    };
  }

  const allowlist = loadAllowlist(rootDir, rule);
  const filePaths = rule.sourceDirs
    ? rule.sourceDirs.flatMap((sourceDir) => walkSourceFiles(join(rootDir, sourceDir)))
    : walkSourceFiles(targetDir);
  const programFilePaths = filePaths.filter((filePath) => {
    const relativeFile = toPosixPath(relative(rootDir, filePath));
    return (
      (!rule.includeFile || rule.includeFile(relativeFile)) &&
      (rule.id !== controlledTestClockRule.id ||
        isControlledTestClockSource(relativeFile, readFileSync(filePath, "utf-8")))
    );
  });
  const program =
    rule.id === restOverloadedContractRouteDecoratorRule.id ||
    rule.id === controlledTestClockRule.id
      ? ts.createProgram(programFilePaths, {
          allowJs: true,
          experimentalDecorators: true,
          lib: ["lib.es2022.d.ts"],
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          skipLibCheck: true,
          target: ts.ScriptTarget.Latest,
          types: [],
          ...(rule.id === controlledTestClockRule.id
            ? {
                strict: true,
                paths: { "@croco/*": [join(rootDir, "packages/*/src/index.ts")] },
              }
            : {}),
        })
      : null;
  const checker = program?.getTypeChecker();
  const scannedFilePaths = rule.id === controlledTestClockRule.id ? programFilePaths : filePaths;
  const diagnostics = scannedFilePaths.flatMap((filePath) => {
    const source = readFileSync(filePath, "utf-8");
    const lines = source.split(/\r?\n/);
    const relativeFile = toPosixPath(relative(rootDir, filePath));
    const allowInlineIgnore = rule.allowInlineIgnore ?? true;

    if (rule.includeFile && !rule.includeFile(relativeFile)) {
      return [];
    }

    const lineDiagnostics = lines.flatMap((line, lineIndex) => {
      if (allowInlineIgnore && isLineIgnored(lines, lineIndex, rule.code)) {
        return [];
      }
      const analyzableLine = stripLineComment(line);

      for (const detector of rule.detectors) {
        const match = detector.match(analyzableLine);
        if (!match) {
          continue;
        }
        if (match.index !== undefined && isIndexInsideStringLiteral(analyzableLine, match.index)) {
          continue;
        }

        const diagnostic = {
          code: rule.code,
          ruleId: rule.id,
          file: relativeFile,
          line: lineIndex + 1,
          column: match.index === undefined ? 1 : match.index + 1,
          message: detector.message,
          excerpt: line.trim(),
          action: detector.action,
        };

        if (isDiagnosticAllowlisted(rootDir, diagnostic, allowlist.entries)) {
          return [];
        }

        return [diagnostic];
      }

      return [];
    });

    const syntaxDiagnostics =
      rule.syntaxDetectors?.flatMap((detector) => {
        const sourceFile =
          program?.getSourceFile(filePath) ??
          ts.createSourceFile(
            relativeFile,
            source,
            ts.ScriptTarget.Latest,
            true,
            getScriptKind(relativeFile),
          );

        return detector.detect({
          checker,
          lines,
          relativeFile,
          rootDir,
          rule,
          sourceFile,
        });
      }) ?? [];

    return [...lineDiagnostics, ...syntaxDiagnostics].filter(
      (diagnostic) => !isDiagnosticAllowlisted(rootDir, diagnostic, allowlist.entries),
    );
  });
  const allDiagnostics = [...allowlist.diagnostics, ...diagnostics];

  return {
    id: rule.id,
    code: rule.code,
    title: rule.title,
    targetDir: rule.targetDir,
    status: allDiagnostics.length > 0 ? "fail" : "pass",
    description: rule.description,
    limitation: rule.limitation,
    recovery: rule.recovery,
    diagnostics: allDiagnostics,
  };
}

export function runStaticMisuseChecks(rootDir: string): StaticMisuseRuleResult[] {
  return STATIC_MISUSE_RULES.map((rule) => scanRule(rootDir, rule));
}

function parseArgs(args: readonly string[]): CheckOptions {
  let rootDir = process.cwd();

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];

    if (arg === "--root") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--root requires a path");
      }
      rootDir = resolve(value);
      index++;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  return {
    rootDir,
  };
}

function printTextReport(results: readonly StaticMisuseRuleResult[]): void {
  for (const result of results) {
    const rule = STATIC_MISUSE_RULES.find((candidate) => candidate.code === result.code);

    console.log(`static-misuse: ${result.code} ${result.status}`);

    if (result.status === "missing-target") {
      console.error(`- target directory missing: ${result.targetDir}`);
      console.error(`  action: ${result.recovery}`);
      continue;
    }

    for (const diagnostic of result.diagnostics) {
      console.error(
        `- ${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.code}: ${diagnostic.message}`,
      );
      console.error(`  evidence: ${diagnostic.excerpt}`);
      console.error(`  action: ${diagnostic.action}`);
    }

    if (result.diagnostics.length > 0) {
      console.error(`  limitation: ${result.limitation}`);
      if (rule?.allowInlineIgnore === false) {
        if (rule.allowlistPath) console.error(`  reviewed baseline: ${rule.allowlistPath}`);
      } else {
        console.error(
          `  escape hatch: // ${ignoreNextLinePrefix} ${result.code} -- explain why this direct reference is intentional`,
        );
      }
    }
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const results = runStaticMisuseChecks(options.rootDir);
  const failureCount = results.filter((result) => result.status !== "pass").length;
  const diagnosticCount = results.reduce((count, result) => count + result.diagnostics.length, 0);

  printTextReport(results);

  if (failureCount > 0) {
    console.error(`static-misuse: ${diagnosticCount} diagnostic(s) across ${failureCount} rule(s)`);
    process.exit(1);
  }

  console.log("static-misuse: all rules passed");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`static-misuse: failed: ${message}`);
    process.exit(1);
  });
}
