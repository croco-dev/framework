import { compareStrings } from "../../../../tooling/compareStrings.mjs";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as ts from "typescript";

export const DI_COMPILER_VERSION = "croco.di-compiler.v1" as const;
export const DI_MANIFEST_VERSION = "croco.di-compiler.manifest.v1" as const;
export const DI_PACKAGE_DESCRIPTOR_VERSION = "croco.di-package-descriptor.v1" as const;

const DEFAULT_SCAN_DIRS = ["src"];
export const DEFAULT_DI_SCAN_EXCLUDES = Object.freeze([
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.bench.*",
  "**/__tests__/**",
  "**/fixtures/**",
  "**/benchmarks/**",
  "**/scripts/**",
  "**/.croco/**",
  "**/generated/**",
  "**/client/**",
  "**/node_modules/**",
]);
const STEREOTYPES = new Set(["Component", "Controller", "GraphQLResolver"]);

export type DiCompilerOptions = {
  readonly baseDir?: string;
  readonly scanDirs?: readonly string[];
  readonly exclude?: readonly string[];
  readonly graphId?: string;
  readonly outFile?: string;
  readonly manifestFile?: string;
  readonly tsconfig?: string;
  readonly packageDescriptors?: readonly string[];
  readonly packageName?: string;
  readonly moduleProviders?: readonly {
    readonly token: ImportReference;
    readonly moduleId: string;
    readonly scope: "singleton";
    readonly dependencies?: readonly {
      readonly token: ImportReference;
      readonly optional?: boolean;
    }[];
  }[];
  readonly bindings?: readonly {
    readonly token: ImportReference;
    readonly useExisting: ImportReference;
    readonly multiple?: boolean;
    readonly override?: boolean;
  }[];
  readonly modules?: readonly {
    readonly id: string;
    readonly providers: readonly string[];
    readonly imports?: readonly string[];
    readonly exports?: readonly string[];
  }[];
};

export type DiCompilerDiagnostic = {
  readonly code:
    | "CROCO_DI_COMPILE_001"
    | "CROCO_DI_COMPILE_002"
    | "CROCO_DI_COMPILE_003"
    | "CROCO_DI_COMPILE_004";
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
};

export type DiManifestDependency = {
  readonly tokenId: string;
  readonly reason: "constructor-type" | "explicit-token" | "explicit-many-token";
  readonly optional?: boolean;
  readonly parameterIndex?: number;
  readonly propertyKey?: string;
  readonly source: DiSourceLocation;
};

export type DiManifestProvider = {
  readonly tokenId: string;
  readonly exportName: string;
  readonly stereotype: string;
  readonly scope: "singleton" | "request" | "transient";
  readonly source: DiSourceLocation;
  readonly dependencies: readonly DiManifestDependency[];
  readonly multiple?: boolean;
  readonly moduleName?: string;
};

export type DiSourceLocation = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
};

export type DiCompilerManifest = {
  readonly version: typeof DI_MANIFEST_VERSION;
  readonly compilerVersion: typeof DI_COMPILER_VERSION;
  readonly graphId: string;
  readonly inputHash: string;
  readonly scan: {
    readonly roots: readonly string[];
    readonly excluded: readonly string[];
  };
  readonly providers: readonly DiManifestProvider[];
  readonly roots: readonly string[];
  readonly packages: readonly DiLinkedPackage[];
  readonly modules?: DiCompilerOptions["modules"];
};

export type DiLinkedPackage = {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly descriptor: string;
  readonly compilerVersion: string;
  readonly inputHash: string;
};

export type DiPackageDescriptor = {
  readonly version: typeof DI_PACKAGE_DESCRIPTOR_VERSION;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly compilerVersion: string;
  readonly inputHash: string;
  readonly graph: {
    readonly import: string;
    readonly exportName: "generatedDiGraph";
  };
  readonly providers: readonly DiManifestProvider[];
  readonly roots: readonly string[];
  readonly modules?: DiCompilerOptions["modules"];
};

export type DiCompilerResult = {
  readonly code: string;
  readonly manifest: DiCompilerManifest;
  readonly outFile: string;
  readonly manifestFile: string;
  readonly watchFiles: readonly string[];
  readonly watchDirs: readonly string[];
};

export type ImportReference = {
  readonly moduleSpecifier: string;
  readonly exportName: string;
};

type ResolvedImportReference = ImportReference & {
  readonly memberPath?: readonly string[];
};

type DependencyAnalysis = DiManifestDependency & {
  readonly expression: string;
  readonly many: boolean;
};

type ProviderAnalysis = Omit<DiManifestProvider, "dependencies"> & {
  readonly sourceFile: ts.SourceFile;
  readonly classDeclaration: ts.ClassDeclaration;
  readonly classExpression: string;
  readonly dependencies: readonly DependencyAnalysis[];
};

type LinkedPackageAnalysis = {
  readonly descriptor: DiPackageDescriptor;
  readonly descriptorFile: string;
  readonly graphExpression: string;
};

type BindingAnalysis = DiManifestProvider & {
  readonly tokenExpression: string;
  readonly targetExpression: string;
};

export class DiCompilerError extends Error {
  readonly diagnostics: readonly DiCompilerDiagnostic[];

  constructor(diagnostics: readonly DiCompilerDiagnostic[]) {
    super(diagnostics.map((diagnostic) => formatDiagnostic(diagnostic)).join("\n"));
    this.name = "DiCompilerError";
    this.diagnostics = diagnostics;
  }
}

export function collectDiGraphWatchInputs(
  options: Pick<
    DiCompilerOptions,
    | "baseDir"
    | "scanDirs"
    | "exclude"
    | "tsconfig"
    | "packageDescriptors"
    | "moduleProviders"
    | "bindings"
  >,
): { readonly watchFiles: readonly string[]; readonly watchDirs: readonly string[] } {
  const baseDir = path.resolve(options.baseDir ?? process.cwd());
  const scanDirs = options.scanDirs ?? DEFAULT_SCAN_DIRS;
  const excludes = options.exclude ?? DEFAULT_DI_SCAN_EXCLUDES;
  const requireFromApplication = createRequire(path.join(baseDir, "package.json"));
  const descriptorFiles = (options.packageDescriptors ?? []).flatMap((descriptor) => {
    try {
      return [resolveDescriptorFile(baseDir, descriptor, requireFromApplication)];
    } catch {
      return [];
    }
  });
  const references = [
    ...(options.moduleProviders ?? []).flatMap((provider) => [
      provider.token,
      ...(provider.dependencies ?? []).map((dependency) => dependency.token),
    ]),
    ...(options.bindings ?? []).flatMap((binding) => [binding.token, binding.useExisting]),
  ];
  const configInputs = { files: new Set<string>(), missingDirectories: new Set<string>() };
  let compilerOptions: ts.CompilerOptions;
  try {
    compilerOptions = readCompilerOptions(baseDir, options.tsconfig, configInputs);
  } catch {
    compilerOptions = { moduleResolution: ts.ModuleResolutionKind.NodeNext };
  }
  const referenceFiles = references.flatMap((reference) => {
    const resolved = ts.resolveModuleName(
      reference.moduleSpecifier,
      path.join(baseDir, "entry.ts"),
      compilerOptions,
      ts.sys,
    ).resolvedModule;
    return resolved ? [resolved.resolvedFileName] : [];
  });
  const watchFiles = [
    ...findCandidateFiles(baseDir, scanDirs, excludes),
    ...descriptorFiles,
    ...referenceFiles,
    ...configInputs.files,
  ];
  return {
    watchFiles: [...new Set(watchFiles)].sort(),
    watchDirs: [
      ...new Set([
        ...findScanDirectories(baseDir, scanDirs),
        ...descriptorFiles.map(path.dirname),
        ...configInputs.missingDirectories,
      ]),
    ].sort(),
  };
}

export function compileDiGraph(options: DiCompilerOptions = {}): DiCompilerResult {
  const baseDir = path.resolve(options.baseDir ?? process.cwd());
  const scanDirs = [...(options.scanDirs ?? DEFAULT_SCAN_DIRS)];
  const excludes = [...(options.exclude ?? DEFAULT_DI_SCAN_EXCLUDES)];
  const files = findCandidateFiles(baseDir, scanDirs, excludes);
  const configInputs = { files: new Set<string>(), missingDirectories: new Set<string>() };
  const compilerOptions = readCompilerOptions(baseDir, options.tsconfig, configInputs);
  const moduleReferences = (options.moduleProviders ?? []).flatMap((provider) => [
    provider.token,
    ...(provider.dependencies ?? []).map((dependency) => dependency.token),
  ]);
  const referenceFiles = moduleReferences.map((reference) => {
    const resolved = ts.resolveModuleName(
      reference.moduleSpecifier,
      path.join(baseDir, "entry.ts"),
      compilerOptions,
      ts.sys,
    ).resolvedModule;
    if (!resolved)
      throw packageDescriptorError(
        baseDir,
        reference.moduleSpecifier,
        `Cannot resolve module provider token '${reference.exportName}'.`,
      );
    return resolved.resolvedFileName;
  });
  const program = ts.createProgram([...files, ...referenceFiles], compilerOptions);
  const checker = program.getTypeChecker();
  const scannedSources = files
    .map((fileName) => program.getSourceFile(fileName))
    .filter((sourceFile) => sourceFile !== undefined);
  const localSources = new Set(
    scannedSources.filter((sourceFile) => !program.isSourceFileFromExternalLibrary(sourceFile)),
  );
  const configuredTokens = new Set(
    [...(options.bindings ?? []), ...(options.moduleProviders ?? [])].map(({ token }) =>
      createReferenceTokenId(
        baseDir,
        normalizeImportReference(baseDir, token),
        options.packageName,
      ),
    ),
  );
  const packageDescriptors = readPackageDescriptors(baseDir, options.packageDescriptors ?? []);
  const linkedTokens = packageDescriptors.flatMap(({ descriptor }) =>
    descriptor.providers.map(({ tokenId }) => tokenId),
  );
  const availablePackageTokens = new Set([...configuredTokens, ...linkedTokens]);
  const diagnostics: DiCompilerDiagnostic[] = [];
  const imports = new Map<string, string>();
  const providers: ProviderAnalysis[] = [];

  for (const sourceFile of scannedSources) {
    for (const diagnostic of program.getSyntacticDiagnostics(sourceFile)) {
      const position =
        diagnostic.start === undefined
          ? { line: 0, character: 0 }
          : sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
      diagnostics.push({
        code: "CROCO_DI_COMPILE_001",
        file: normalizePath(path.relative(baseDir, sourceFile.fileName)),
        line: position.line + 1,
        column: position.character + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      });
    }
    for (const statement of sourceFile.statements) {
      if (!ts.isClassDeclaration(statement)) {
        continue;
      }
      const stereotype = getStereotype(statement, checker, baseDir);
      if (!stereotype) {
        continue;
      }
      const exportName = getNamedClassExport(statement, checker);
      if (exportName === undefined) {
        diagnostics.push(
          createDiagnostic(
            statement,
            sourceFile,
            "CROCO_DI_COMPILE_001",
            "Decorated providers must be named exports so generated factories can import them.",
            baseDir,
          ),
        );
        continue;
      }

      const tokenId = createLocalTokenId(
        baseDir,
        sourceFile.fileName,
        exportName,
        options.packageName,
      );
      const classExpression = addSourceReference(imports, baseDir, sourceFile.fileName, exportName);
      const dependencies = analyzeDependencies({
        baseDir,
        checker,
        classDeclaration: statement,
        configuredTokens,
        availablePackageTokens,
        packageDescriptors,
        diagnostics,
        imports,
        localSources,
        packageName: options.packageName,
        sourceFile,
      });
      providers.push({
        tokenId,
        exportName,
        stereotype,
        scope: getDeclaredScope(statement, checker, baseDir),
        source: getSourceLocation(statement, sourceFile, baseDir),
        dependencies,
        sourceFile,
        classDeclaration: statement,
        classExpression,
      });
    }
  }

  const linkedPackages = packageDescriptors.map(
    ({ descriptor, descriptorFile, graphReference }) => ({
      descriptor,
      descriptorFile,
      graphExpression: addImportReference(imports, graphReference),
    }),
  );
  const bindings = analyzeBindings(options, baseDir, imports, providers, linkedPackages);
  const moduleProviders = analyzeModuleProviders(
    options,
    baseDir,
    program,
    imports,
    referenceFiles,
  );
  const modules = [
    ...linkedPackages.flatMap(({ descriptor }) => descriptor.modules ?? []),
    ...(options.modules ?? []),
  ];
  const soleModule = modules.length === 1 ? modules[0] : undefined;
  if (soleModule) {
    modules[0] = {
      ...soleModule,
      providers: [
        ...new Set([...soleModule.providers, ...providers.map((provider) => provider.tokenId)]),
      ],
    };
  }
  const overriddenTokens = new Set(
    (options.bindings ?? [])
      .filter((binding) => binding.override)
      .map((binding) =>
        createReferenceTokenId(
          baseDir,
          {
            ...binding.token,
            moduleSpecifier: binding.token.moduleSpecifier.startsWith(".")
              ? path.resolve(baseDir, binding.token.moduleSpecifier)
              : binding.token.moduleSpecifier,
          },
          options.packageName,
        ),
      ),
  );
  for (let index = providers.length - 1; index >= 0; index--) {
    const provider = providers[index];
    if (provider && overriddenTokens.has(provider.tokenId)) providers.splice(index, 1);
  }

  const providerTokenIds = new Set([
    ...providers.map((provider) => provider.tokenId),
    ...bindings.map((provider) => provider.tokenId),
    ...moduleProviders.map((provider) => provider.tokenId),
    ...linkedTokens,
  ]);
  for (const provider of providers) {
    for (const dependency of provider.dependencies) {
      if (!dependency.optional && !providerTokenIds.has(dependency.tokenId)) {
        diagnostics.push({
          code: "CROCO_DI_COMPILE_003",
          file: dependency.source.file,
          line: dependency.source.line,
          column: dependency.source.column,
          message: `No scanned provider or explicit binding matches dependency '${dependency.tokenId}' required by '${provider.exportName}'.`,
        });
      }
    }
  }

  if (diagnostics.length > 0) {
    throw new DiCompilerError(sortDiagnostics(diagnostics));
  }

  const sortedProviders = [...providers].sort((left, right) =>
    compareStrings(left.tokenId, right.tokenId),
  );
  const packageProviders = linkedPackages
    .flatMap(({ descriptor }) => descriptor.providers)
    .filter((provider) => !overriddenTokens.has(provider.tokenId));
  const manifestProviders = [
    ...moduleProviders.map(({ tokenExpression: _tokenExpression, ...provider }) => provider),
    ...bindings.map(
      ({ tokenExpression: _tokenExpression, targetExpression: _targetExpression, ...binding }) =>
        binding,
    ),
    ...packageProviders,
    ...sortedProviders.map(
      ({
        classDeclaration: _classDeclaration,
        classExpression: _classExpression,
        sourceFile: _sourceFile,
        ...provider
      }) => provider,
    ),
  ].sort((left, right) => compareStrings(left.tokenId, right.tokenId));
  for (const provider of manifestProviders) {
    const owner = modules.find((module) => module.providers.includes(provider.tokenId));
    if (provider.stereotype === "module-provider" && owner?.id !== provider.moduleName)
      throw packageDescriptorError(
        baseDir,
        provider.source.file,
        `Module provider '${provider.tokenId}' must be owned by module '${provider.moduleName}'.`,
      );
    if (owner) Object.assign(provider, { moduleName: owner.id });
  }
  validateModules(manifestProviders, modules);
  assertManifestProviders(manifestProviders, linkedPackages);

  const graphId = options.graphId ?? path.basename(baseDir);
  const outFile = path.resolve(baseDir, options.outFile ?? ".croco/di.generated.ts");
  const manifestFile = path.resolve(baseDir, options.manifestFile ?? ".croco/di.manifest.json");
  const generatedDir = path.join(baseDir, ".croco");
  const inputHash = createHash("sha256")
    .update(createInputHash(sortedProviders, linkedPackages))
    .update(
      JSON.stringify({
        bindings: options.bindings,
        modules: options.modules,
        moduleProviders: options.moduleProviders,
        files: program
          .getSourceFiles()
          .filter((file) => {
            const sourcePath = path.resolve(file.fileName);
            const relativeToGeneratedDir = path.relative(generatedDir, sourcePath);
            return (
              (!file.isDeclarationFile || referenceFiles.includes(file.fileName)) &&
              sourcePath !== outFile &&
              relativeToGeneratedDir !== "" &&
              (relativeToGeneratedDir.startsWith("..") || path.isAbsolute(relativeToGeneratedDir))
            );
          })
          .map((file) => [normalizePath(path.relative(baseDir, file.fileName)), file.text])
          .sort(),
      }),
    )
    .update(
      JSON.stringify(compilerOptions, (_key, value: unknown) =>
        typeof value === "string" && path.isAbsolute(value)
          ? normalizePath(path.relative(baseDir, value))
          : value,
      ),
    )
    .digest("hex");
  const roots = [
    ...linkedPackages.flatMap(({ descriptor }) => descriptor.roots),
    ...sortedProviders.map((provider) => provider.tokenId),
  ].sort();
  const manifest: DiCompilerManifest = {
    version: DI_MANIFEST_VERSION,
    compilerVersion: DI_COMPILER_VERSION,
    graphId,
    inputHash,
    scan: {
      roots: scanDirs.map(normalizePath).sort(),
      excluded: [...excludes].sort(),
    },
    providers: manifestProviders,
    roots,
    packages: linkedPackages.map(({ descriptor, descriptorFile }) => ({
      packageName: descriptor.packageName,
      packageVersion: descriptor.packageVersion,
      descriptor: normalizePath(path.relative(baseDir, descriptorFile)),
      compilerVersion: descriptor.compilerVersion,
      inputHash: descriptor.inputHash,
    })),
    ...(modules.length ? { modules } : {}),
  };
  const code = createGeneratedCode(
    sortedProviders,
    linkedPackages,
    manifest,
    imports,
    outFile,
    bindings,
    overriddenTokens,
    moduleProviders,
    compilerOptions,
  );
  validateGeneratedCode(code, outFile, files, compilerOptions, baseDir);

  return {
    code,
    manifest,
    outFile,
    manifestFile,
    watchFiles: [
      ...new Set([
        ...files,
        ...referenceFiles,
        ...configInputs.files,
        ...linkedPackages.map(({ descriptorFile }) => descriptorFile),
      ]),
    ].sort(),
    watchDirs: [
      ...new Set([...findScanDirectories(baseDir, scanDirs), ...configInputs.missingDirectories]),
    ].sort(),
  };
}

export function writeDiGraph(result: DiCompilerResult): void {
  fs.mkdirSync(path.dirname(result.outFile), { recursive: true });
  fs.mkdirSync(path.dirname(result.manifestFile), { recursive: true });
  fs.writeFileSync(result.outFile, result.code);
  fs.writeFileSync(result.manifestFile, `${JSON.stringify(result.manifest, null, 2)}\n`);
}

export function createDiPackageDescriptor(
  result: DiCompilerResult,
  options: {
    readonly packageName: string;
    readonly packageVersion: string;
    readonly graphImport: string;
  },
): DiPackageDescriptor {
  if (!options.packageName || !options.packageVersion || !options.graphImport) {
    throw packageDescriptorError(
      process.cwd(),
      result.manifestFile,
      "DI package descriptors require packageName, packageVersion, and graphImport.",
    );
  }
  const packageTokenPrefix = `package:${options.packageName}#`;
  if (
    result.manifest.providers.some((provider) => !provider.tokenId.startsWith(packageTokenPrefix))
  ) {
    throw packageDescriptorError(
      process.cwd(),
      result.manifestFile,
      `Compile the package graph with packageName '${options.packageName}' before creating its descriptor.`,
    );
  }
  return {
    version: DI_PACKAGE_DESCRIPTOR_VERSION,
    packageName: options.packageName,
    packageVersion: options.packageVersion,
    compilerVersion: result.manifest.compilerVersion,
    inputHash: result.manifest.inputHash,
    graph: {
      import: options.graphImport,
      exportName: "generatedDiGraph",
    },
    providers: result.manifest.providers,
    roots: result.manifest.roots,
    ...(result.manifest.modules ? { modules: result.manifest.modules } : {}),
  };
}

export function writeDiPackageDescriptor(
  descriptorFile: string,
  descriptor: DiPackageDescriptor,
): void {
  const resolvedFile = path.resolve(descriptorFile);
  fs.mkdirSync(path.dirname(resolvedFile), { recursive: true });
  fs.writeFileSync(resolvedFile, `${JSON.stringify(descriptor, null, 2)}\n`);
}

function analyzeModuleProviders(
  options: DiCompilerOptions,
  baseDir: string,
  program: ts.Program,
  imports: Map<string, string>,
  referenceFiles: readonly string[],
): (DiManifestProvider & { readonly tokenExpression: string })[] {
  const checker = program.getTypeChecker();
  let referenceIndex = 0;
  const resolve = (reference: ImportReference) => {
    const file = program.getSourceFile(referenceFiles[referenceIndex++] ?? "");
    const symbol = file && checker.getSymbolAtLocation(file);
    const exported =
      symbol &&
      checker.getExportsOfModule(symbol).find((entry) => entry.name === reference.exportName);
    const target =
      exported &&
      (exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported);
    const declaration = target?.valueDeclaration;
    if (!declaration)
      throw packageDescriptorError(
        baseDir,
        reference.moduleSpecifier,
        `Module provider token '${reference.exportName}' must name an exported runtime value.`,
      );
    const normalized = normalizeImportReference(baseDir, reference);
    return {
      tokenId: createReferenceTokenId(baseDir, normalized, options.packageName),
      tokenExpression: addImportReference(imports, normalized),
      source: getSourceLocation(declaration, declaration.getSourceFile(), baseDir),
    };
  };
  return (options.moduleProviders ?? []).map((provider) => {
    const token = resolve(provider.token);
    if (provider.scope !== "singleton")
      throw packageDescriptorError(
        baseDir,
        token.source.file,
        `Module provider '${token.tokenId}' must use singleton scope, matching ModuleContext registration.`,
      );
    return {
      ...token,
      exportName: provider.token.exportName,
      stereotype: "module-provider",
      moduleName: provider.moduleId,
      scope: provider.scope,
      dependencies: (provider.dependencies ?? []).map((dependency) => {
        const resolved = resolve(dependency.token);
        return {
          tokenId: resolved.tokenId,
          source: resolved.source,
          reason: "explicit-token" as const,
          ...(dependency.optional === undefined ? {} : { optional: dependency.optional }),
        };
      }),
    };
  });
}

function analyzeBindings(
  options: DiCompilerOptions,
  baseDir: string,
  imports: Map<string, string>,
  providers: readonly ProviderAnalysis[],
  packages: readonly LinkedPackageAnalysis[],
): BindingAnalysis[] {
  const result: BindingAnalysis[] = [];
  const available = [...providers, ...packages.flatMap((item) => item.descriptor.providers)];
  for (const binding of options.bindings ?? []) {
    const token = normalizeImportReference(baseDir, binding.token);
    const target = normalizeImportReference(baseDir, binding.useExisting);
    const tokenId = createReferenceTokenId(baseDir, token, options.packageName);
    const targetId = createReferenceTokenId(baseDir, target, options.packageName);
    const provider = available.find((item) => item.tokenId === targetId);
    if (!provider)
      throw packageDescriptorError(
        baseDir,
        token.moduleSpecifier,
        `Binding '${tokenId}' references missing provider '${targetId}'.`,
      );
    if (binding.override) {
      for (let index = result.length - 1; index >= 0; index--)
        if (result[index]?.tokenId === tokenId) result.splice(index, 1);
    }
    result.push({
      tokenId,
      exportName: token.exportName,
      stereotype: "binding",
      scope: provider.scope,
      source: provider.source,
      dependencies: [{ tokenId: targetId, reason: "explicit-token", source: provider.source }],
      multiple: binding.multiple ?? false,
      tokenExpression: addImportReference(imports, token),
      targetExpression: addImportReference(imports, target),
    });
  }
  return result;
}

function validateModules(
  providers: readonly DiManifestProvider[],
  modules: NonNullable<DiCompilerOptions["modules"]>,
): void {
  const owners = new Map<string, string>();
  const modulesById = new Map(modules.map((module) => [module.id, module]));
  const providersByToken = new Map(providers.map((provider) => [provider.tokenId, provider]));
  const fail = (message: string, source?: DiSourceLocation): never => {
    throw new DiCompilerError([
      {
        code: "CROCO_DI_COMPILE_003",
        file: source?.file ?? "<modules>",
        line: source?.line ?? 1,
        column: source?.column ?? 1,
        message,
      },
    ]);
  };
  if (modulesById.size !== modules.length) fail("Duplicate module IDs are not allowed.");
  for (const module of modules) {
    for (const imported of module.imports ?? [])
      if (!modulesById.has(imported))
        fail(`Module '${module.id}' imports unknown module '${imported}'.`);
    for (const token of module.providers) {
      if (owners.has(token))
        fail(
          `Provider '${token}' has duplicate module ownership.`,
          providersByToken.get(token)?.source,
        );
      if (!providersByToken.has(token))
        fail(`Module '${module.id}' owns unknown provider '${token}'.`);
      owners.set(token, module.id);
    }
    for (const token of module.exports ?? [])
      if (!module.providers.includes(token))
        fail(`Module '${module.id}' exports unowned provider '${token}'.`);
  }
  for (const provider of providers) {
    const owner = owners.get(provider.tokenId);
    for (const dependency of provider.dependencies) {
      const targetOwner = owners.get(dependency.tokenId);
      if (
        targetOwner &&
        targetOwner !== owner &&
        (!owner ||
          !modulesById.get(owner)?.imports?.includes(targetOwner) ||
          !modulesById.get(targetOwner)?.exports?.includes(dependency.tokenId))
      )
        fail(
          `Provider '${provider.tokenId}' cannot access private provider '${dependency.tokenId}' in module '${targetOwner}'.`,
          dependency.source,
        );
    }
  }
}

function validateGeneratedCode(
  code: string,
  outFile: string,
  files: readonly string[],
  options: ts.CompilerOptions,
  baseDir: string,
): void {
  const compilerOptions = {
    ...options,
    noEmit: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(compilerOptions);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    path.resolve(fileName) === outFile
      ? ts.createSourceFile(fileName, code, languageVersion, true)
      : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([...files, outFile], compilerOptions, host);
  const generated = program.getSourceFile(outFile);
  if (!generated)
    throw packageDescriptorError(
      baseDir,
      outFile,
      "Generated graph could not be loaded for semantic verification.",
    );
  const diagnostics = program.getSemanticDiagnostics(generated);
  if (diagnostics.length)
    throw new DiCompilerError(
      diagnostics.map((diagnostic) => ({
        code: "CROCO_DI_COMPILE_004",
        ...getSourceLocationAtPosition(generated, diagnostic.start ?? 0, baseDir),
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      })),
    );
}

function getSourceLocationAtPosition(
  source: ts.SourceFile,
  position: number,
  baseDir: string,
): DiSourceLocation {
  const location = source.getLineAndCharacterOfPosition(position);
  return {
    file: normalizePath(path.relative(baseDir, source.fileName)),
    line: location.line + 1,
    column: location.character + 1,
  };
}

type PackageDescriptorAnalysis = Omit<LinkedPackageAnalysis, "graphExpression"> & {
  readonly graphReference: ImportReference;
};

function readPackageDescriptors(
  baseDir: string,
  descriptorFiles: readonly string[],
): PackageDescriptorAnalysis[] {
  const requireFromApplication = createRequire(path.join(baseDir, "package.json"));
  return [
    ...new Set(
      descriptorFiles.map((file) => resolveDescriptorFile(baseDir, file, requireFromApplication)),
    ),
  ]
    .sort()
    .map((descriptorFile) => {
      let parsed: unknown;
      let descriptorText: string;
      try {
        descriptorText = fs.readFileSync(descriptorFile, "utf8");
        parsed = JSON.parse(descriptorText);
      } catch (error) {
        throw packageDescriptorError(
          baseDir,
          descriptorFile,
          `Cannot read package descriptor: ${error instanceof Error ? error.message : String(error)}.`,
        );
      }
      if (!isDiPackageDescriptor(parsed)) {
        const field = invalidDescriptorProviderField(parsed);
        if (field) {
          const source = ts.parseJsonText(descriptorFile, descriptorText);
          let node: ts.Node = source.statements[0]?.expression ?? source;
          for (const key of field) {
            const child =
              typeof key === "number" && ts.isArrayLiteralExpression(node)
                ? node.elements[key]
                : typeof key === "string" && ts.isObjectLiteralExpression(node)
                  ? node.properties
                      .filter(
                        (property) =>
                          ts.isPropertyAssignment(property) &&
                          ts.isStringLiteral(property.name) &&
                          property.name.text === key,
                      )
                      .at(-1)
                  : undefined;
            if (!child) break;
            node = ts.isPropertyAssignment(child) ? child.initializer : child;
          }
          const location = source.getLineAndCharacterOfPosition(node.getStart(source));
          const fieldName = field.reduce<string>(
            (name, key) =>
              typeof key === "number" ? `${name}[${key}]` : name ? `${name}.${key}` : key,
            "",
          );
          throw new DiCompilerError([
            {
              code: "CROCO_DI_COMPILE_001",
              file: normalizePath(path.relative(baseDir, descriptorFile)),
              line: location.line + 1,
              column: location.character + 1,
              message: `Invalid package descriptor field '${fieldName}'.`,
            },
          ]);
        }
        throw packageDescriptorError(
          baseDir,
          descriptorFile,
          `Package descriptor must use schema '${DI_PACKAGE_DESCRIPTOR_VERSION}' and declare a generated graph, providers, and roots.`,
        );
      }
      if (parsed.compilerVersion !== DI_COMPILER_VERSION) {
        throw packageDescriptorError(
          baseDir,
          descriptorFile,
          `Package descriptor compiler version '${parsed.compilerVersion}' is incompatible with '${DI_COMPILER_VERSION}'.`,
        );
      }
      const graphImport = parsed.graph.import.startsWith(".")
        ? path.resolve(path.dirname(descriptorFile), parsed.graph.import)
        : parsed.graph.import;
      return {
        descriptor: parsed,
        descriptorFile,
        graphReference: {
          moduleSpecifier: graphImport,
          exportName: parsed.graph.exportName,
        },
      };
    });
}

function isDiPackageDescriptor(value: unknown): value is DiPackageDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const descriptor = value as Partial<DiPackageDescriptor>;
  return (
    descriptor.version === DI_PACKAGE_DESCRIPTOR_VERSION &&
    typeof descriptor.packageName === "string" &&
    descriptor.packageName.length > 0 &&
    typeof descriptor.packageVersion === "string" &&
    descriptor.packageVersion.length > 0 &&
    typeof descriptor.compilerVersion === "string" &&
    typeof descriptor.inputHash === "string" &&
    typeof descriptor.graph === "object" &&
    descriptor.graph !== null &&
    typeof descriptor.graph.import === "string" &&
    descriptor.graph.exportName === "generatedDiGraph" &&
    Array.isArray(descriptor.providers) &&
    descriptor.providers.every(isDiManifestProvider) &&
    Array.isArray(descriptor.roots) &&
    descriptor.roots.every((root) => typeof root === "string") &&
    (descriptor.modules === undefined ||
      (Array.isArray(descriptor.modules) &&
        descriptor.modules.every(
          (module) =>
            typeof module === "object" &&
            module !== null &&
            typeof module.id === "string" &&
            Array.isArray(module.providers) &&
            module.providers.every((token: unknown) => typeof token === "string") &&
            (module.imports === undefined ||
              (Array.isArray(module.imports) &&
                module.imports.every((id: unknown) => typeof id === "string"))) &&
            (module.exports === undefined ||
              (Array.isArray(module.exports) &&
                module.exports.every((token: unknown) => typeof token === "string"))),
        )))
  );
}

function resolveDescriptorFile(
  baseDir: string,
  descriptor: string,
  requireFromApplication: NodeJS.Require,
): string {
  if (path.isAbsolute(descriptor) || descriptor.startsWith(".")) {
    return path.resolve(baseDir, descriptor);
  }
  try {
    return requireFromApplication.resolve(descriptor);
  } catch (error) {
    throw packageDescriptorError(
      baseDir,
      descriptor,
      `Cannot resolve selected package descriptor: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

function isDescriptorRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidSourceField(value: unknown): readonly string[] | undefined {
  if (!isDescriptorRecord(value)) return [];
  if (typeof value.file !== "string") return ["file"];
  for (const key of ["line", "column"]) {
    if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1) return [key];
  }
  return undefined;
}

function invalidManifestProviderField(value: unknown): readonly (string | number)[] | undefined {
  if (!isDescriptorRecord(value)) return [];
  for (const key of ["tokenId", "exportName", "stereotype"]) {
    if (typeof value[key] !== "string") return [key];
  }
  if (!["singleton", "request", "transient"].includes(value.scope as string)) return ["scope"];
  const sourceField = invalidSourceField(value.source);
  if (sourceField) return ["source", ...sourceField];
  if (value.multiple !== undefined && typeof value.multiple !== "boolean") return ["multiple"];
  if (value.moduleName !== undefined && typeof value.moduleName !== "string") return ["moduleName"];
  if (!Array.isArray(value.dependencies)) return ["dependencies"];
  for (const [index, dependency] of value.dependencies.entries()) {
    const prefix = ["dependencies", index];
    if (!isDescriptorRecord(dependency)) return prefix;
    if (typeof dependency.tokenId !== "string") return [...prefix, "tokenId"];
    if (
      !["constructor-type", "explicit-token", "explicit-many-token"].includes(
        dependency.reason as string,
      )
    )
      return [...prefix, "reason"];
    if (dependency.optional !== undefined && typeof dependency.optional !== "boolean")
      return [...prefix, "optional"];
    if (
      dependency.parameterIndex !== undefined &&
      (!Number.isSafeInteger(dependency.parameterIndex) ||
        (dependency.parameterIndex as number) < 0)
    )
      return [...prefix, "parameterIndex"];
    if (dependency.propertyKey !== undefined && typeof dependency.propertyKey !== "string")
      return [...prefix, "propertyKey"];
    const dependencySourceField = invalidSourceField(dependency.source);
    if (dependencySourceField) return [...prefix, "source", ...dependencySourceField];
  }
  return undefined;
}

function invalidDescriptorProviderField(value: unknown): readonly (string | number)[] | undefined {
  if (!isDescriptorRecord(value) || !Array.isArray(value.providers)) return undefined;
  for (const [index, provider] of value.providers.entries()) {
    const field = invalidManifestProviderField(provider);
    if (field) return ["providers", index, ...field];
  }
  return undefined;
}

function isDiManifestProvider(value: unknown): value is DiManifestProvider {
  return invalidManifestProviderField(value) === undefined;
}

function packageDescriptorError(
  baseDir: string,
  descriptorFile: string,
  message: string,
): DiCompilerError {
  return new DiCompilerError([
    {
      code: "CROCO_DI_COMPILE_001",
      file: normalizePath(path.relative(baseDir, descriptorFile)),
      line: 1,
      column: 1,
      message,
    },
  ]);
}

type DependencyReferenceContext = {
  readonly baseDir: string;
  readonly checker: ts.TypeChecker;
  readonly packageName?: string;
  readonly configuredTokens: ReadonlySet<string>;
  readonly availablePackageTokens: ReadonlySet<string>;
  readonly packageDescriptors: readonly PackageDescriptorAnalysis[];
  readonly localSources: ReadonlySet<ts.SourceFile>;
};

type DependencyReference = ResolvedImportReference & {
  readonly linkedTokenId?: string;
};

function analyzeDependencies(
  input: DependencyReferenceContext & {
    readonly classDeclaration: ts.ClassDeclaration;
    readonly diagnostics: DiCompilerDiagnostic[];
    readonly imports: Map<string, string>;
    readonly sourceFile: ts.SourceFile;
  },
): DependencyAnalysis[] {
  if (
    input.classDeclaration.heritageClauses?.some(
      (clause) => clause.token === ts.SyntaxKind.ExtendsKeyword,
    )
  ) {
    input.diagnostics.push(
      createDiagnostic(
        input.classDeclaration,
        input.sourceFile,
        "CROCO_DI_COMPILE_002",
        "Inherited providers are not supported by the DI compiler; declare constructor and injected properties on a provider without extends.",
        input.baseDir,
      ),
    );
    return [];
  }
  const constructors = input.classDeclaration.members.filter(ts.isConstructorDeclaration);
  const overload = constructors.find((declaration) => !declaration.body);
  if (overload) {
    input.diagnostics.push(
      createDiagnostic(
        overload,
        input.sourceFile,
        "CROCO_DI_COMPILE_002",
        "Constructor overloads are not supported by the DI compiler. Declare a single constructor signature with its injection decorators.",
        input.baseDir,
      ),
    );
    return [];
  }
  const [constructor] = constructors;
  const dependencies: DependencyAnalysis[] = [];
  for (const [parameterIndex, parameter] of (constructor?.parameters ?? []).entries()) {
    const injection = getInjectionDecorator(parameter, input.checker);
    if (injection) {
      const [argument] = injection.call.arguments;
      const tokenExpression = argument ? unwrapLazyReference(argument) : undefined;
      const reference = tokenExpression
        ? resolveExpressionReference(tokenExpression, input)
        : resolveParameterTypeReference(parameter, input);
      if (!reference) {
        input.diagnostics.push(
          createDiagnostic(
            tokenExpression ?? parameter,
            input.sourceFile,
            "CROCO_DI_COMPILE_002",
            `Parameter ${parameterIndex} uses a token expression that cannot be resolved without executing user code.`,
            input.baseDir,
          ),
        );
        continue;
      }
      const expression = addImportReference(input.imports, reference);
      dependencies.push({
        tokenId:
          reference.linkedTokenId ??
          createReferenceTokenId(input.baseDir, reference, input.packageName),
        reason: tokenExpression
          ? injection.name === "InjectMany"
            ? "explicit-many-token"
            : "explicit-token"
          : "constructor-type",
        parameterIndex,
        source: getSourceLocation(parameter, input.sourceFile, input.baseDir),
        expression,
        many: injection.name === "InjectMany",
        optional: injection.name === "InjectOptional",
      });
      continue;
    }

    const typeReference = resolveParameterTypeReference(parameter, input);
    if (!typeReference) {
      input.diagnostics.push(
        createDiagnostic(
          parameter,
          input.sourceFile,
          "CROCO_DI_COMPILE_002",
          `Parameter ${parameterIndex} requires a concrete class type or an explicit @Inject(token).`,
          input.baseDir,
        ),
      );
      continue;
    }
    const expression = addImportReference(input.imports, typeReference);
    dependencies.push({
      tokenId: createReferenceTokenId(input.baseDir, typeReference, input.packageName),
      reason: "constructor-type",
      parameterIndex,
      source: getSourceLocation(parameter, input.sourceFile, input.baseDir),
      expression,
      many: false,
    });
  }

  for (const property of input.classDeclaration.members.filter(ts.isPropertyDeclaration)) {
    const injection = getInjectionDecorator(property, input.checker);
    if (!injection) {
      continue;
    }
    const [argument] = injection.call.arguments;
    const tokenExpression = argument ? unwrapLazyReference(argument) : undefined;
    const reference = tokenExpression
      ? resolveExpressionReference(tokenExpression, input)
      : resolvePropertyTypeReference(property, input);
    if (!reference || !property.name || !ts.isIdentifier(property.name)) {
      input.diagnostics.push(
        createDiagnostic(
          property,
          input.sourceFile,
          "CROCO_DI_COMPILE_004",
          "Property injection requires an identifier property and a statically resolvable token or class type.",
          input.baseDir,
        ),
      );
      continue;
    }
    dependencies.push({
      tokenId:
        reference.linkedTokenId ??
        createReferenceTokenId(input.baseDir, reference, input.packageName),
      reason: tokenExpression
        ? injection.name === "InjectMany"
          ? "explicit-many-token"
          : "explicit-token"
        : "constructor-type",
      propertyKey: property.name.text,
      source: getSourceLocation(property, input.sourceFile, input.baseDir),
      expression: addImportReference(input.imports, reference),
      many: injection.name === "InjectMany",
      optional: injection.name === "InjectOptional",
    });
  }
  return dependencies;
}

function getInjectionDecorator(
  node: ts.ParameterDeclaration | ts.PropertyDeclaration,
  checker: ts.TypeChecker,
):
  | {
      readonly name: "Inject" | "InjectMany" | "InjectOptional";
      readonly call: ts.CallExpression;
    }
  | undefined {
  for (const decorator of ts.getDecorators(node) ?? []) {
    if (!ts.isCallExpression(decorator.expression)) {
      continue;
    }
    const name = getCrocoDecoratorName(decorator, checker);
    if (name === "Inject" || name === "InjectMany" || name === "InjectOptional") {
      return { name, call: decorator.expression };
    }
  }
  return undefined;
}

function getStereotype(
  declaration: ts.ClassDeclaration,
  checker: ts.TypeChecker,
  baseDir: string,
): string | undefined {
  const stereotypes = new Set<string>();
  for (const decorator of ts.getDecorators(declaration) ?? []) {
    const name = getCrocoDecoratorName(decorator, checker);
    if (name && STEREOTYPES.has(name)) {
      stereotypes.add(name);
    }
  }
  const protocols = [...stereotypes].filter((name) => name !== "Component").sort();
  if (protocols.length > 1) {
    throw new DiCompilerError([
      createDiagnostic(
        declaration,
        declaration.getSourceFile(),
        "CROCO_DI_COMPILE_002",
        `Provider declares conflicting protocol stereotypes: ${protocols.join(", ")}. Use one protocol role per provider.`,
        baseDir,
      ),
    ]);
  }
  return protocols[0] ?? (stereotypes.has("Component") ? "Component" : undefined);
}

function getCrocoDecoratorName(
  decorator: ts.Decorator,
  checker: ts.TypeChecker,
): string | undefined {
  const expression = ts.isCallExpression(decorator.expression)
    ? decorator.expression.expression
    : decorator.expression;
  const symbol = checker.getSymbolAtLocation(expression);
  if (!symbol) {
    return undefined;
  }
  const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const declaration = resolved.declarations?.[0];
  const name = resolved.getName();
  if (!declaration || ![...STEREOTYPES, "Inject", "InjectMany", "InjectOptional"].includes(name)) {
    return undefined;
  }
  const file = normalizePath(declaration.getSourceFile().fileName);
  const isCrocoDeclaration =
    file.includes("/node_modules/@croco/") ||
    file.includes("/packages/framework-context/") ||
    file.includes("/packages/protocols-rest/") ||
    file.includes("/packages/protocols-graphql/");
  return isCrocoDeclaration ? name : undefined;
}

function getDeclaredScope(
  declaration: ts.ClassDeclaration,
  checker: ts.TypeChecker,
  baseDir: string,
): "singleton" | "request" | "transient" {
  for (const decorator of ts.getDecorators(declaration) ?? []) {
    const name = getCrocoDecoratorName(decorator, checker);
    if (!name || !STEREOTYPES.has(name)) continue;
    if (!ts.isCallExpression(decorator.expression)) {
      continue;
    }
    const [options] = decorator.expression.arguments;
    if (!options || (name !== "Component" && ts.isStringLiteral(options))) continue;
    if (
      name === "GraphQLResolver" &&
      checker.getTypeAtLocation(options).getConstructSignatures().length > 0
    ) {
      continue;
    }
    const fail = (): never => {
      throw new DiCompilerError([
        createDiagnostic(
          options,
          declaration.getSourceFile(),
          "CROCO_DI_COMPILE_002",
          "Provider options and scope must be static object literals with a valid singleton, request, or transient scope.",
          baseDir,
        ),
      ]);
    };
    if (!ts.isObjectLiteralExpression(options)) fail();
    if (!ts.isObjectLiteralExpression(options)) continue;
    if (
      options.properties.some(
        (property) =>
          ts.isSpreadAssignment(property) ||
          (property.name && ts.isComputedPropertyName(property.name)) ||
          (ts.isShorthandPropertyAssignment(property) && property.name.text === "scope"),
      )
    )
      fail();
    const scopeProperty = options.properties.find(
      (property) =>
        property.name &&
        ((ts.isIdentifier(property.name) && property.name.text === "scope") ||
          (ts.isStringLiteral(property.name) && property.name.text === "scope")),
    );
    if (!scopeProperty) continue;
    if (!ts.isPropertyAssignment(scopeProperty)) return fail();
    if (!ts.isStringLiteral(scopeProperty.initializer)) return fail();
    const scope = scopeProperty.initializer.text;
    if (scope === "singleton" || scope === "request" || scope === "transient") {
      return scope;
    }
    fail();
  }
  return "singleton";
}

function resolveParameterTypeReference(
  parameter: ts.ParameterDeclaration,
  context: DependencyReferenceContext,
): DependencyReference | undefined {
  if (!parameter.type || !ts.isTypeReferenceNode(parameter.type)) {
    return undefined;
  }
  const { checker } = context;
  const locationSymbol = checker.getSymbolAtLocation(parameter.type.typeName);
  const type = checker.getTypeAtLocation(parameter.type);
  const symbol = locationSymbol ?? type.aliasSymbol ?? type.getSymbol();
  const resolved =
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  if (!symbol || !resolved?.declarations?.some(ts.isClassDeclaration)) {
    return undefined;
  }
  return resolveSymbolReference(symbol, parameter.type.typeName, context);
}

function resolvePropertyTypeReference(
  property: ts.PropertyDeclaration,
  context: DependencyReferenceContext,
): DependencyReference | undefined {
  if (!property.type || !ts.isTypeReferenceNode(property.type)) {
    return undefined;
  }
  const { checker } = context;
  const locationSymbol = checker.getSymbolAtLocation(property.type.typeName);
  const type = checker.getTypeAtLocation(property.type);
  const symbol = locationSymbol ?? type.aliasSymbol ?? type.getSymbol();
  return symbol ? resolveSymbolReference(symbol, property.type.typeName, context) : undefined;
}

function resolveExpressionReference(
  expression: ts.Expression,
  context: DependencyReferenceContext,
  members: readonly ts.MemberName[] = [],
): DependencyReference | undefined {
  if (ts.isIdentifier(expression)) {
    const symbol = context.checker.getSymbolAtLocation(expression);
    return symbol && resolveSymbolReference(symbol, expression, context, members);
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return resolveExpressionReference(expression.expression, context, [
      expression.name,
      ...members,
    ]);
  }
  return undefined;
}

function resolveNamespaceReference(
  initialModule: ts.StringLiteral,
  initialImport: ResolvedImportReference,
  members: readonly ts.MemberName[],
  context: DependencyReferenceContext,
  forwardedModule?: ts.StringLiteral,
): DependencyReference | undefined {
  const { checker, baseDir, availablePackageTokens, configuredTokens, packageName } = context;
  const routes = [{ moduleSpecifier: initialModule, imported: initialImport }];
  for (const [index, name] of members.entries()) {
    if (forwardedModule && !forwardedModule.text.startsWith(".")) {
      routes.push({
        moduleSpecifier: forwardedModule,
        imported: {
          moduleSpecifier: forwardedModule.text,
          exportName: name.text,
          memberPath: members.slice(index + 1).map(({ text }) => text),
        },
      });
    }
    const member = checker.getSymbolAtLocation(name);
    const resolved = member && getRuntimeValueReference(member, checker);
    if (!resolved) return undefined;
    const { symbol: target } = resolved;
    if (target.declarations?.some(ts.isSourceFile)) {
      forwardedModule = resolved.namespaceModule;
      continue;
    }

    const valueMembers = members.slice(index + 1);
    const memberPath = valueMembers.map(({ text }) => text);
    for (const { moduleSpecifier, imported } of routes) {
      if (moduleSpecifier.text.startsWith(".")) continue;
      const importedToken = createReferenceTokenId(baseDir, imported);
      const module = checker.getSymbolAtLocation(moduleSpecifier);
      const registered = availablePackageTokens.has(importedToken);
      const exact = registered
        ? validateExactPackageBinding(module, imported, target, valueMembers, checker)
        : undefined;
      if (exact && configuredTokens.has(importedToken)) return exact;
      if (module) {
        const exportedNames = getRuntimeExportNames(module, target, checker);
        if (exportedNames.includes(name.text)) {
          const direct = {
            moduleSpecifier: moduleSpecifier.text,
            exportName: name.text,
            memberPath,
          };
          const directToken = createReferenceTokenId(baseDir, direct);
          const directBindingMatches =
            (directToken === importedToken && exact !== undefined) ||
            valueMembers.length === 0 ||
            matchesPackageBinding(module, packageExportPath(direct), target, valueMembers, checker);
          if (configuredTokens.has(directToken) && directBindingMatches) {
            return validateExactPackageBinding(module, direct, target, valueMembers, checker);
          }
          const reference = resolveImportReference(
            direct,
            target,
            context,
            memberPath.length === 0,
          );
          if (reference !== direct) return reference;
          if (availablePackageTokens.has(directToken) && directBindingMatches) {
            return validateExactPackageBinding(module, direct, target, valueMembers, checker);
          }
        }
        const local = memberPath.length === 0 ? resolveScannedClass(target, context) : undefined;
        if (local) return local;
        if (registered) return exact;
        const candidates = registeredPackageExports(
          module,
          target,
          exportedNames,
          imported.moduleSpecifier,
          valueMembers,
          context,
        );
        if (candidates.length > 1) return undefined;
        if (candidates.length === 1) return candidates[0];
        if (valueMembers.length === 0 && imported.memberPath?.length) {
          const linkedTokenId = resolveLinkedNamespaceToken(module, target, imported, context);
          if (linkedTokenId) return { ...imported, linkedTokenId };
        }
      }
    }
    const imported = routes.at(-1)?.imported ?? initialImport;
    const reference = resolveImportReference(imported, target, context, memberPath.length === 0);
    if (reference === imported || memberPath.length === 0) return reference;
    const local = { ...reference, memberPath };
    if (!configuredTokens.has(createReferenceTokenId(baseDir, local, packageName))) return local;
    const source = target.declarations?.[0]?.getSourceFile();
    const module = source && checker.getSymbolAtLocation(source);
    return validateExactPackageBinding(module, local, target, valueMembers, checker);
  }
  return undefined;
}

function resolveLinkedNamespaceToken(
  module: ts.Symbol,
  target: ts.Symbol,
  imported: ResolvedImportReference,
  { baseDir, checker, packageDescriptors }: DependencyReferenceContext,
): string | undefined {
  const declaration = target.valueDeclaration;
  const entrypoint = module.declarations?.find(ts.isSourceFile)?.fileName;
  if (!declaration || !entrypoint || packageDescriptors.length === 0) return undefined;

  const source = declaration.getSourceFile();
  const sourceModule = checker.getSymbolAtLocation(source);
  if (!sourceModule) return undefined;
  const exportName = ts.isClassDeclaration(declaration)
    ? getNamedClassExport(declaration, checker)
    : preferredExportName(target.getName(), getRuntimeExportNames(sourceModule, target, checker));
  if (exportName === undefined) return undefined;

  const tokenId = createReferenceTokenId(baseDir, {
    moduleSpecifier: imported.moduleSpecifier,
    exportName,
  });
  const providers = packageDescriptors.flatMap(({ descriptor, descriptorFile }) =>
    descriptor.providers
      .filter((provider) => provider.tokenId === tokenId && provider.stereotype !== "binding")
      .map((provider) => ({ sourceFile: provider.source.file, descriptorFile })),
  );
  if (providers.length === 0) return undefined;

  const packageManifest = findPackageManifest(entrypoint);
  if (!packageManifest || packageManifest !== findPackageManifest(source.fileName)) {
    return undefined;
  }
  const declarationFile = fs.realpathSync(source.fileName);
  const packageRoot = path.dirname(packageManifest);
  for (const { sourceFile, descriptorFile } of providers) {
    if (findPackageManifest(descriptorFile) !== packageManifest) continue;

    const descriptorDirectory = path.dirname(fs.realpathSync(descriptorFile));
    const outputRoot =
      path.basename(descriptorDirectory) === ".croco"
        ? path.dirname(descriptorDirectory)
        : descriptorDirectory;
    const providerPath = sourceFileStem(sourceFile);
    if (
      sourceFileStem(path.relative(packageRoot, declarationFile)) === providerPath ||
      sourceFileStem(path.relative(outputRoot, declarationFile)) === providerPath
    ) {
      return tokenId;
    }
  }
  return undefined;
}

function findPackageManifest(fileName: string): string | undefined {
  let directory = path.dirname(fileName);
  for (;;) {
    const manifest = path.join(directory, "package.json");
    if (fs.existsSync(manifest)) return fs.realpathSync(manifest);
    const parent = path.dirname(directory);
    if (parent === directory || path.basename(directory) === "node_modules") return undefined;
    directory = parent;
  }
}

function sourceFileStem(fileName: string): string {
  return normalizePath(fileName).replace(/(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/u, "");
}

function resolveSymbolReference(
  symbol: ts.Symbol,
  location: ts.Node,
  context: DependencyReferenceContext,
  members: readonly ts.MemberName[] = [],
): DependencyReference | undefined {
  const { checker } = context;
  const declaration = symbol.declarations?.[0];
  const memberPath = members.map(({ text }) => text);
  if (declaration && ts.isNamespaceImport(declaration)) {
    const { moduleSpecifier } = declaration.parent.parent;
    const [exportName, ...rest] = memberPath;
    if (
      declaration.parent.isTypeOnly ||
      !ts.isStringLiteral(moduleSpecifier) ||
      exportName === undefined
    ) {
      return undefined;
    }
    return resolveNamespaceReference(
      moduleSpecifier,
      { moduleSpecifier: moduleSpecifier.text, exportName, memberPath: rest },
      members,
      context,
    );
  }
  if (declaration && (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration))) {
    const namedImport = ts.isImportSpecifier(declaration) ? declaration : undefined;
    const importDeclaration = namedImport ? namedImport.parent.parent.parent : declaration.parent;
    if (
      ts.isImportDeclaration(importDeclaration) &&
      ts.isStringLiteral(importDeclaration.moduleSpecifier)
    ) {
      const imported = {
        moduleSpecifier: importDeclaration.moduleSpecifier.text,
        exportName: namedImport
          ? (namedImport.propertyName?.text ?? namedImport.name.text)
          : "default",
      };
      const target = checker.getAliasedSymbol(symbol);
      if (members.length && target.declarations?.some(ts.isSourceFile)) {
        const resolved = getRuntimeValueReference(symbol, checker);
        if (!resolved) return undefined;
        return resolveNamespaceReference(
          importDeclaration.moduleSpecifier,
          { ...imported, memberPath },
          members,
          context,
          resolved.namespaceModule,
        );
      }
      const reference = resolveImportReference(imported, target, context, members.length === 0);
      const requestedReference = members.length ? { ...reference, memberPath } : reference;
      if (
        reference === imported &&
        !imported.moduleSpecifier.startsWith(".") &&
        context.availablePackageTokens.has(
          createReferenceTokenId(context.baseDir, requestedReference),
        )
      ) {
        return validateExactPackageBinding(
          checker.getSymbolAtLocation(importDeclaration.moduleSpecifier),
          requestedReference,
          target,
          members,
          checker,
        );
      }
      if (
        reference === imported &&
        !imported.moduleSpecifier.startsWith(".") &&
        (ts.isTypeReferenceNode(location.parent) || getRuntimeValueReference(symbol, checker))
      ) {
        const module = checker.getSymbolAtLocation(importDeclaration.moduleSpecifier);
        if (module) {
          const candidates = registeredPackageExports(
            module,
            target,
            getRuntimeExportNames(module, target, checker),
            imported.moduleSpecifier,
            members,
            context,
          );
          if (candidates.length > 1) return undefined;
          if (candidates.length === 1) return candidates[0];
        }
      }
      return requestedReference;
    }
  }
  const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const resolvedDeclaration = resolved.declarations?.[0];
  if (!resolvedDeclaration) {
    return undefined;
  }
  const sourceFile = resolvedDeclaration.getSourceFile();
  if (sourceFile.isDeclarationFile && sourceFile.fileName.includes("typescript/lib/")) {
    return undefined;
  }
  return {
    moduleSpecifier: sourceFile.fileName,
    exportName: ts.isClassDeclaration(resolvedDeclaration)
      ? (getNamedClassExport(resolvedDeclaration, checker) ?? resolved.getName())
      : resolved.getName() || location.getText(),
    ...(members.length ? { memberPath } : {}),
  };
}

function resolveImportReference(
  imported: ResolvedImportReference,
  target: ts.Symbol,
  context: DependencyReferenceContext,
  allowLocalAlias: boolean,
): ResolvedImportReference {
  const { baseDir, checker, configuredTokens } = context;
  if (!imported.moduleSpecifier.startsWith(".")) {
    if (!allowLocalAlias || configuredTokens.has(createReferenceTokenId(baseDir, imported)))
      return imported;
    return resolveScannedClass(target, context) ?? imported;
  }
  const declaration = target.declarations?.[0];
  if (!declaration) return imported;

  const source = declaration.getSourceFile();
  const classExport = ts.isClassDeclaration(declaration)
    ? getNamedClassExport(declaration, checker)
    : undefined;
  const module = checker.getSymbolAtLocation(source);
  const names =
    module && classExport === undefined ? getRuntimeExportNames(module, target, checker) : [];
  const exportName = classExport ?? preferredExportName(target.getName(), names);
  return exportName === undefined ? imported : { moduleSpecifier: source.fileName, exportName };
}

function resolveScannedClass(
  target: ts.Symbol,
  { baseDir, checker, localSources }: DependencyReferenceContext,
): ResolvedImportReference | undefined {
  const declaration = target.declarations?.find(ts.isClassDeclaration);
  if (!declaration) return undefined;
  const source = declaration.getSourceFile();
  if (!localSources.has(source) || !getStereotype(declaration, checker, baseDir)) return undefined;

  const exportName = getNamedClassExport(declaration, checker);
  return exportName === undefined ? undefined : { moduleSpecifier: source.fileName, exportName };
}

function registeredPackageExports(
  module: ts.Symbol,
  target: ts.Symbol,
  exportNames: readonly string[],
  moduleSpecifier: string,
  members: readonly ts.MemberName[],
  { baseDir, checker, availablePackageTokens }: DependencyReferenceContext,
): ResolvedImportReference[] {
  const memberPath = members.map(({ text }) => text);
  const candidates = exportNames
    .map((exportName) => ({ moduleSpecifier, exportName, memberPath }))
    .filter((reference) => availablePackageTokens.has(createReferenceTokenId(baseDir, reference)));
  if (members.length === 0) return candidates;

  return candidates.filter(({ exportName }) =>
    matchesPackageBinding(module, [exportName, ...memberPath].join("."), target, members, checker),
  );
}

function matchesPackageBinding(
  module: ts.Symbol,
  bindingName: string,
  target: ts.Symbol,
  members: readonly ts.MemberName[],
  checker: ts.TypeChecker,
): boolean {
  const binding = checker.tryGetMemberInModuleExports(bindingName, module);
  const actual = binding && getRuntimeValueReference(binding, checker)?.symbol;
  if (members.length === 0) return actual === target;

  const sameOrigin = compareStaticTokenOrigins(actual, target, members, checker);
  if (sameOrigin !== undefined) return sameOrigin;

  const declaration = actual?.valueDeclaration;
  if (!declaration || !isConstVariableDeclaration(declaration) || !declaration.initializer)
    return false;

  let expression = unwrapStaticExpression(declaration.initializer);
  for (const member of [...members].reverse()) {
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== member.text) {
      return false;
    }
    expression = unwrapStaticExpression(expression.expression);
  }
  return getRuntimeExpressionSymbol(expression, checker) === target;
}

function packageExportPath(reference: ResolvedImportReference): string {
  return [reference.exportName, ...(reference.memberPath ?? [])].join(".");
}

function validateExactPackageBinding(
  module: ts.Symbol | undefined,
  reference: ResolvedImportReference,
  target: ts.Symbol,
  members: readonly ts.MemberName[],
  checker: ts.TypeChecker,
): ResolvedImportReference | undefined {
  if (!module || !reference.memberPath?.length) return reference;

  const binding = checker.tryGetMemberInModuleExports(packageExportPath(reference), module);
  const actual = binding && getRuntimeValueReference(binding, checker)?.symbol;
  return compareStaticTokenOrigins(actual, target, members, checker) === false
    ? undefined
    : reference;
}

function compareStaticTokenOrigins(
  actual: ts.Symbol | undefined,
  target: ts.Symbol,
  members: readonly ts.MemberName[],
  checker: ts.TypeChecker,
): boolean | undefined {
  const lastMember = members.at(-1);
  const requested = lastMember ? checker.getSymbolAtLocation(lastMember) : target;
  if (!actual || !requested) return undefined;
  if (actual === requested) return true;

  const access = lastMember?.parent;
  const receiver = access && ts.isPropertyAccessExpression(access) ? access.expression : undefined;
  const registeredOrigin = getStaticTokenOrigin(actual, checker);
  const requestedOrigin = getStaticTokenOrigin(requested, checker, receiver);
  return registeredOrigin && requestedOrigin ? registeredOrigin === requestedOrigin : undefined;
}

function getStaticTokenOrigin(
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
  receiver?: ts.Expression,
): ts.ClassDeclaration | ts.NewExpression | undefined {
  const seen = new Set<ts.Declaration>();
  let declaration = symbol.valueDeclaration;
  while (declaration && !seen.has(declaration)) {
    seen.add(declaration);
    if (ts.isClassDeclaration(declaration)) return declaration;

    const holder =
      receiver && getRuntimeExpressionSymbol(unwrapStaticExpression(receiver), checker);
    const initializer = getImmutableInitializer(declaration, holder?.valueDeclaration);
    if (!initializer) return undefined;
    const expression = unwrapStaticExpression(initializer);
    if (ts.isNewExpression(expression)) {
      const constructor = getRuntimeExpressionSymbol(
        unwrapStaticExpression(expression.expression),
        checker,
      );
      const isCrocoToken =
        constructor?.getName() === "Token" &&
        constructor.declarations?.some((node) => {
          const file = normalizePath(node.getSourceFile().fileName);
          return (
            file.includes("/packages/framework-context/") ||
            file.includes("/node_modules/@croco/framework-context/")
          );
        });
      return isCrocoToken ? expression : undefined;
    }
    const shorthand = ts.isShorthandPropertyAssignment(declaration)
      ? checker.getShorthandAssignmentValueSymbol(declaration)
      : undefined;
    declaration = shorthand
      ? getRuntimeValueReference(shorthand, checker)?.symbol.valueDeclaration
      : getRuntimeExpressionSymbol(expression, checker)?.valueDeclaration;
    receiver = ts.isPropertyAccessExpression(expression) ? expression.expression : undefined;
  }
  return undefined;
}

function getImmutableInitializer(
  declaration: ts.Declaration,
  holder: ts.Declaration | undefined,
): ts.Expression | undefined {
  if (isConstVariableDeclaration(declaration)) return declaration.initializer;
  if (
    ts.isPropertyDeclaration(declaration) &&
    holder === declaration.parent &&
    ts.getModifiers(declaration)?.some(({ kind }) => kind === ts.SyntaxKind.ReadonlyKeyword)
  ) {
    return declaration.initializer;
  }
  if (!ts.isPropertyAssignment(declaration) && !ts.isShorthandPropertyAssignment(declaration))
    return undefined;

  let expression: ts.Node = declaration.parent;
  let constAssertion = false;
  while (isTransparentExpression(expression.parent)) {
    expression = expression.parent;
    if (
      ts.isAssertionExpression(expression) &&
      ts.isTypeReferenceNode(expression.type) &&
      ts.isIdentifier(expression.type.typeName) &&
      expression.type.typeName.text === "const"
    ) {
      constAssertion = true;
    }
  }
  if (!constAssertion || holder !== expression.parent || !isConstVariableDeclaration(holder))
    return undefined;
  return ts.isPropertyAssignment(declaration) ? declaration.initializer : declaration.name;
}

function getRuntimeExpressionSymbol(
  expression: ts.Expression,
  checker: ts.TypeChecker,
): ts.Symbol | undefined {
  if (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression)) return undefined;
  const symbol = checker.getSymbolAtLocation(
    ts.isPropertyAccessExpression(expression) ? expression.name : expression,
  );
  return symbol && getRuntimeValueReference(symbol, checker)?.symbol;
}

function unwrapStaticExpression(expression: ts.Expression): ts.Expression {
  while (isTransparentExpression(expression)) expression = expression.expression;
  return expression;
}

function isTransparentExpression(
  node: ts.Node,
): node is
  | ts.AssertionExpression
  | ts.ParenthesizedExpression
  | ts.NonNullExpression
  | ts.SatisfiesExpression {
  return (
    ts.isAssertionExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}

function isConstVariableDeclaration(node: ts.Node): node is ts.VariableDeclaration {
  return (
    ts.isVariableDeclaration(node) &&
    ts.isVariableDeclarationList(node.parent) &&
    !!(node.parent.flags & ts.NodeFlags.Const)
  );
}

function unwrapLazyReference(expression: ts.Expression): ts.Expression | undefined {
  if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
    if (ts.isBlock(expression.body)) {
      const [statement] = expression.body.statements;
      return statement && ts.isReturnStatement(statement) ? statement.expression : undefined;
    }
    return expression.body;
  }
  return expression;
}

function createGeneratedCode(
  providers: readonly ProviderAnalysis[],
  linkedPackages: readonly LinkedPackageAnalysis[],
  manifest: DiCompilerManifest,
  imports: ReadonlyMap<string, string>,
  outFile: string,
  bindings: readonly BindingAnalysis[],
  overriddenTokens: ReadonlySet<string>,
  moduleProviders: readonly (DiManifestProvider & { readonly tokenExpression: string })[],
  compilerOptions: ts.CompilerOptions,
): string {
  const lines = [
    "// AUTO-GENERATED BY @croco/esbuild-plugin - DO NOT EDIT",
    'import { GENERATED_DI_GRAPH_VERSION, defineGeneratedDiGraph } from "@croco/framework-context";',
    ...(bindings.length
      ? [
          'import type { Token } from "@croco/framework-context";',
          "type BoundValue<T> = T extends Token<infer Value> ? Value : T extends abstract new (...args: never[]) => infer Value ? Value : unknown;",
        ]
      : []),
  ];
  for (const [moduleSpecifier, alias] of [...imports.entries()].sort(([left], [right]) =>
    compareStrings(left, right),
  )) {
    lines.push(
      `import * as ${alias} from ${JSON.stringify(toGeneratedImport(moduleSpecifier, outFile, compilerOptions))};`,
    );
  }
  lines.push("", "export const generatedDiGraph = defineGeneratedDiGraph({");
  lines.push("  version: GENERATED_DI_GRAPH_VERSION,");
  lines.push(`  graphId: ${JSON.stringify(manifest.graphId)},`);
  lines.push(`  compilerVersion: ${JSON.stringify(manifest.compilerVersion)},`);
  lines.push(`  inputHash: ${JSON.stringify(manifest.inputHash)},`);
  if (
    moduleProviders.length ||
    linkedPackages.some(({ descriptor }) =>
      descriptor.providers.some((provider) => provider.stereotype === "module-provider"),
    )
  ) {
    lines.push("  moduleProviders: [");
    for (const linkedPackage of linkedPackages) {
      if (
        linkedPackage.descriptor.providers.some(
          (provider) => provider.stereotype === "module-provider",
        )
      )
        lines.push(`    ...(${linkedPackage.graphExpression}.moduleProviders ?? []),`);
    }
    for (const provider of moduleProviders)
      lines.push(
        `    { token: ${provider.tokenExpression}, tokenId: ${JSON.stringify(provider.tokenId)}, moduleName: ${JSON.stringify(provider.moduleName)}, scope: ${JSON.stringify(provider.scope)}, sourceLocation: ${JSON.stringify(provider.source)} },`,
      );
    lines.push("  ],");
  }
  lines.push("  providers: [");
  for (const binding of bindings) {
    lines.push(
      `    { token: ${binding.tokenExpression}, tokenId: ${JSON.stringify(binding.tokenId)}, debugName: ${JSON.stringify(binding.exportName)}, scope: ${JSON.stringify(binding.scope)}, multiple: ${!!binding.multiple}, ${manifest.providers.find((provider) => provider.tokenId === binding.tokenId)?.moduleName ? `moduleName: ${JSON.stringify(manifest.providers.find((provider) => provider.tokenId === binding.tokenId)?.moduleName)},` : ""} dependencies: [{ token: ${binding.targetExpression}, tokenId: ${JSON.stringify(binding.dependencies[0]?.tokenId)} }], factory: (resolver): BoundValue<typeof ${binding.tokenExpression}> => resolver.get(${binding.targetExpression}), sourceLocation: ${JSON.stringify(binding.source)} },`,
    );
  }
  for (const linkedPackage of linkedPackages) {
    lines.push(
      `    ...${linkedPackage.graphExpression}.providers${overriddenTokens.size ? `.filter(provider => !${JSON.stringify([...overriddenTokens])}.includes(provider.tokenId))` : ""},`,
    );
  }
  for (const provider of providers) {
    lines.push("    {");
    lines.push(`      token: ${provider.classExpression},`);
    lines.push(`      tokenId: ${JSON.stringify(provider.tokenId)},`);
    lines.push(`      debugName: ${JSON.stringify(provider.exportName)},`);
    lines.push(`      kind: ${JSON.stringify(toGeneratedProviderKind(provider.stereotype))},`);
    lines.push(`      scope: ${JSON.stringify(provider.scope)},`);
    const moduleName = manifest.providers.find(
      (item) => item.tokenId === provider.tokenId,
    )?.moduleName;
    if (moduleName) lines.push(`      moduleName: ${JSON.stringify(moduleName)},`);
    lines.push("      dependencies: [");
    for (const dependency of provider.dependencies) {
      lines.push("        {");
      lines.push(`          token: ${dependency.expression},`);
      lines.push(`          tokenId: ${JSON.stringify(dependency.tokenId)},`);
      if (dependency.many) lines.push("          many: true,");
      if (dependency.optional) lines.push("          optional: true,");
      if (dependency.parameterIndex !== undefined)
        lines.push(`          parameterIndex: ${dependency.parameterIndex},`);
      if (dependency.propertyKey !== undefined)
        lines.push(`          propertyKey: ${JSON.stringify(dependency.propertyKey)},`);
      lines.push(`          sourceLocation: ${JSON.stringify(dependency.source)},`);
      lines.push("        },");
    }
    lines.push("      ],");
    const constructorDependencies = provider.dependencies.filter(
      (dependency) => dependency.parameterIndex !== undefined,
    );
    const propertyDependencies = provider.dependencies.filter(
      (dependency) => dependency.propertyKey !== undefined,
    );
    const argumentsList = constructorDependencies.map(
      (dependency) =>
        `resolver.${dependency.optional ? "getOptional" : dependency.many ? "getMany" : "get"}(${dependency.expression})`,
    );
    if (propertyDependencies.length === 0) {
      lines.push(
        `      factory: (${constructorDependencies.length ? "resolver" : ""}) => new ${provider.classExpression}(${argumentsList.join(", ")}),`,
      );
    } else {
      lines.push("      factory: (resolver) => {");
      lines.push(
        `        const instance = new ${provider.classExpression}(${argumentsList.join(", ")});`,
      );
      for (const dependency of propertyDependencies) {
        lines.push(
          `        instance[${JSON.stringify(dependency.propertyKey)}] = resolver.${dependency.optional ? "getOptional" : dependency.many ? "getMany" : "get"}(${dependency.expression});`,
        );
      }
      lines.push("        return instance;");
      lines.push("      },");
    }
    lines.push(`      sourceLocation: ${JSON.stringify(provider.source)},`);
    lines.push("    },");
  }
  lines.push("  ],", "  roots: [");
  for (const linkedPackage of linkedPackages) {
    lines.push(`    ...${linkedPackage.graphExpression}.roots,`);
  }
  for (const provider of providers) lines.push(`    ${provider.classExpression},`);
  lines.push("  ],", "});", "");
  return lines.join("\n");
}

function assertManifestProviders(
  providers: readonly DiManifestProvider[],
  linkedPackages: readonly LinkedPackageAnalysis[],
): void {
  const packageVersions = new Map<string, string>();
  for (const { descriptor, descriptorFile } of linkedPackages) {
    const existingVersion = packageVersions.get(descriptor.packageName);
    if (existingVersion && existingVersion !== descriptor.packageVersion) {
      throw new DiCompilerError([
        {
          code: "CROCO_DI_COMPILE_003",
          file: normalizePath(descriptorFile),
          line: 1,
          column: 1,
          message: `Package '${descriptor.packageName}' is linked with conflicting versions '${existingVersion}' and '${descriptor.packageVersion}'.`,
        },
      ]);
    }
    packageVersions.set(descriptor.packageName, descriptor.packageVersion);
  }

  const firstProviderById = new Map<string, DiManifestProvider>();
  for (const provider of providers) {
    const existing = firstProviderById.get(provider.tokenId);
    if (existing && (!existing.multiple || !provider.multiple)) {
      throw new DiCompilerError([
        {
          code: "CROCO_DI_COMPILE_003",
          ...provider.source,
          message: `Provider token '${provider.tokenId}' is declared by both '${existing.exportName}' and '${provider.exportName}'.`,
        },
      ]);
    }
    firstProviderById.set(provider.tokenId, provider);
  }

  const byId = new Map<string, DiManifestProvider[]>();
  for (const provider of providers)
    byId.set(provider.tokenId, [...(byId.get(provider.tokenId) ?? []), provider]);
  for (const provider of providers) {
    for (const dependency of provider.dependencies) {
      if (
        dependency.reason !== "explicit-many-token" &&
        (byId.get(dependency.tokenId)?.length ?? 0) > 1
      )
        throw new DiCompilerError([
          {
            code: "CROCO_DI_COMPILE_003",
            ...dependency.source,
            message: `Dependency '${dependency.tokenId}' is ambiguous; use @InjectMany or an override.`,
          },
        ]);
      if (!dependency.optional && !byId.has(dependency.tokenId))
        throw new DiCompilerError([
          {
            code: "CROCO_DI_COMPILE_003",
            ...dependency.source,
            message: `No provider matches dependency '${dependency.tokenId}' required by '${provider.exportName}'.`,
          },
        ]);
    }
  }
  const active = new Set<string>();
  const complete = new Set<DiManifestProvider>();
  const visit = (provider: DiManifestProvider, pathIds: string[]): void => {
    if (active.has(provider.tokenId)) {
      const cycle = [...pathIds, provider.tokenId];
      throw new DiCompilerError([
        {
          code: "CROCO_DI_COMPILE_003",
          ...provider.source,
          message: `Eager constructor dependency cycle: ${cycle.join(" -> ")}.`,
        },
      ]);
    }
    if (complete.has(provider)) return;
    active.add(provider.tokenId);
    for (const dependency of provider.dependencies) {
      for (const target of byId.get(dependency.tokenId) ?? [])
        visit(target, [...pathIds, provider.tokenId]);
    }
    active.delete(provider.tokenId);
    complete.add(provider);
  };
  for (const provider of providers) visit(provider, []);

  for (const provider of providers) {
    if (provider.scope !== "singleton") continue;
    const inspectScope = (current: DiManifestProvider, seen: Set<DiManifestProvider>): void => {
      for (const dependency of current.dependencies) {
        for (const target of byId.get(dependency.tokenId) ?? []) {
          if (seen.has(target)) continue;
          if (target.scope === "request" || target.scope === "transient") {
            throw new DiCompilerError([
              {
                code: "CROCO_DI_COMPILE_003",
                ...dependency.source,
                message: `Singleton provider '${provider.exportName}' cannot capture ${target.scope} provider '${target.exportName}'.`,
              },
            ]);
          }
          seen.add(target);
          inspectScope(target, seen);
        }
      }
    };
    inspectScope(provider, new Set([provider]));
  }
}

function toGeneratedProviderKind(
  stereotype: string,
): "component" | "rest-controller" | "graphql-resolver" {
  if (stereotype === "Controller") return "rest-controller";
  if (stereotype === "GraphQLResolver") return "graphql-resolver";
  return "component";
}

function addSourceReference(
  imports: Map<string, string>,
  baseDir: string,
  fileName: string,
  exportName: string,
): string {
  return addImportReference(imports, {
    moduleSpecifier: path.resolve(fileName),
    exportName,
  });
}

function addImportReference(
  imports: Map<string, string>,
  reference: ResolvedImportReference,
): string {
  let alias = imports.get(reference.moduleSpecifier);
  if (!alias) {
    alias = `source${imports.size}`;
    imports.set(reference.moduleSpecifier, alias);
  }
  const exported = /^[A-Za-z_$][\w$]*$/u.test(reference.exportName)
    ? `${alias}.${reference.exportName}`
    : `${alias}[${JSON.stringify(reference.exportName)}]`;
  return (
    exported + (reference.memberPath ?? []).map((name) => `[${JSON.stringify(name)}]`).join("")
  );
}

function normalizeImportReference(baseDir: string, reference: ImportReference): ImportReference {
  return reference.moduleSpecifier.startsWith(".")
    ? { ...reference, moduleSpecifier: path.resolve(baseDir, reference.moduleSpecifier) }
    : reference;
}

function createReferenceTokenId(
  baseDir: string,
  reference: ResolvedImportReference,
  packageName?: string,
): string {
  const exportName = [reference.exportName, ...(reference.memberPath ?? [])].join(".");
  if (path.isAbsolute(reference.moduleSpecifier)) {
    return createLocalTokenId(baseDir, reference.moduleSpecifier, exportName, packageName);
  }
  return `package:${reference.moduleSpecifier}#${exportName}`;
}

function createLocalTokenId(
  baseDir: string,
  fileName: string,
  exportName: string,
  packageName?: string,
): string {
  if (packageName && !normalizePath(path.relative(baseDir, fileName)).startsWith("../")) {
    return `package:${packageName}#${exportName}`;
  }
  return createAppTokenId(baseDir, fileName, exportName);
}

function createAppTokenId(baseDir: string, fileName: string, exportName: string): string {
  const relative = normalizePath(path.relative(baseDir, fileName)).replace(
    /\.(tsx?|mts|cts)$/u,
    "",
  );
  return `app:${relative}#${exportName}`;
}

function createInputHash(
  providers: readonly ProviderAnalysis[],
  linkedPackages: readonly LinkedPackageAnalysis[],
): string {
  const input = {
    providers: providers.map((provider) => ({
      tokenId: provider.tokenId,
      scope: provider.scope,
      stereotype: provider.stereotype,
      dependencies: provider.dependencies.map((dependency) => ({
        tokenId: dependency.tokenId,
        reason: dependency.reason,
        parameterIndex: dependency.parameterIndex,
        propertyKey: dependency.propertyKey,
        optional: dependency.optional,
        many: dependency.many,
      })),
    })),
    packages: linkedPackages.map(({ descriptor }) => ({
      packageName: descriptor.packageName,
      packageVersion: descriptor.packageVersion,
      compilerVersion: descriptor.compilerVersion,
      inputHash: descriptor.inputHash,
    })),
  };
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function findScanDirectories(baseDir: string, scanDirs: readonly string[]): string[] {
  const directories = new Set<string>();
  const visit = (directory: string): void => {
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) return;
    directories.add(directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
      if (entry.isDirectory()) visit(path.join(directory, entry.name));
  };
  for (const directory of scanDirs) visit(path.resolve(baseDir, directory));
  return [...directories].sort();
}

function findCandidateFiles(
  baseDir: string,
  scanDirs: readonly string[],
  excludes: readonly string[],
): string[] {
  const files: string[] = [];
  const visit = (candidate: string): void => {
    if (!fs.existsSync(candidate)) return;
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(candidate).sort()) visit(path.join(candidate, entry));
      return;
    }
    const relative = normalizePath(path.relative(baseDir, candidate));
    if (!/\.(ts|tsx|mts|cts)$/u.test(candidate) || candidate.endsWith(".d.ts")) return;
    if (excludes.some((pattern) => globMatches(pattern, relative))) return;
    files.push(path.resolve(candidate));
  };
  for (const scanDir of scanDirs) visit(path.resolve(baseDir, scanDir));
  return [...new Set(files)].sort();
}

function readCompilerOptions(
  baseDir: string,
  explicitConfig: string | undefined,
  configInputs: { files: Set<string>; missingDirectories: Set<string> },
): ts.CompilerOptions {
  const configHost = {
    ...ts.sys,
    fileExists(file: string): boolean {
      // TypeScript can reject an extensionless extends path without reading any file.
      configInputs.files.add(path.resolve(baseDir, file));
      return ts.sys.fileExists(file);
    },
    readFile(file: string): string | undefined {
      configInputs.files.add(path.resolve(baseDir, file));
      return ts.sys.readFile(file);
    },
    directoryExists(directory: string): boolean {
      // TypeScript can skip file probes inside a missing package config directory.
      const exists = ts.sys.directoryExists(directory);
      if (!exists) configInputs.missingDirectories.add(path.resolve(baseDir, directory));
      return exists;
    },
  };
  const configPath = explicitConfig
    ? path.resolve(baseDir, explicitConfig)
    : ts.findConfigFile(baseDir, configHost.fileExists, "tsconfig.json");
  if (!configPath) {
    return {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      experimentalDecorators: true,
      skipLibCheck: true,
    };
  }
  const configLocation = {
    file: normalizePath(path.relative(baseDir, configPath)),
    line: 1,
    column: 1,
  };
  let configText = "";
  const config = ts.readConfigFile(configPath, (file) => {
    const text = configHost.readFile(file);
    if (text !== undefined) configText = text;
    return text;
  });
  if (config.error) throw new DiCompilerError([toDiDiagnostic(config.error)]);

  const configDir = path.dirname(configPath);
  const sourceConfig = ts.parseJsonSourceFileConfigFileContent(
    ts.parseJsonText(configPath, configText),
    configHost,
    configDir,
  );
  checkConfigDiagnostics(sourceConfig.errors);

  // Keep the existing option precedence and serialization for generated graphs.
  const parsed = ts.parseJsonConfigFileContent(config.config, configHost, configDir);
  checkConfigDiagnostics(parsed.errors);
  return parsed.options;

  function checkConfigDiagnostics(diagnostics: readonly ts.Diagnostic[]): void {
    // DI scans its own inputs and accepts an empty files list (TS18002) or no matching inputs (TS18003).
    const errors = diagnostics.filter(({ code }) => code !== 18002 && code !== 18003);
    if (errors.length) throw new DiCompilerError(sortDiagnostics(errors.map(toDiDiagnostic)));
  }

  function toDiDiagnostic(diagnostic: ts.Diagnostic): DiCompilerDiagnostic {
    const source = diagnostic.file;
    return {
      code: "CROCO_DI_COMPILE_001",
      ...(source && diagnostic.start !== undefined
        ? getSourceLocationAtPosition(source, diagnostic.start, baseDir)
        : configLocation),
      message: `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
    };
  }
}

function getNamedClassExport(
  declaration: ts.ClassDeclaration,
  checker: ts.TypeChecker,
): string | undefined {
  if (!declaration.name) return undefined;
  const classSymbol = checker.getSymbolAtLocation(declaration.name);
  const moduleSymbol = checker.getSymbolAtLocation(declaration.getSourceFile());
  if (!classSymbol || !moduleSymbol) return undefined;
  const names = getRuntimeExportNames(moduleSymbol, classSymbol, checker).filter(
    (name) => name !== "default",
  );
  return preferredExportName(declaration.name.text, names);
}

function getRuntimeExportNames(
  module: ts.Symbol,
  target: ts.Symbol,
  checker: ts.TypeChecker,
): string[] {
  return checker
    .getExportsOfModule(module)
    .flatMap((entry) =>
      getRuntimeValueReference(entry, checker)?.symbol === target ? [entry.name] : [],
    );
}

function getRuntimeValueReference(
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
): { symbol: ts.Symbol; namespaceModule?: ts.StringLiteral } | undefined {
  if (!(symbol.flags & ts.SymbolFlags.Alias)) {
    return symbol.flags & ts.SymbolFlags.Value ? { symbol } : undefined;
  }
  const visited = new Set<ts.Symbol>();
  let target: ts.Symbol | undefined = symbol;
  let namespaceModule: ts.StringLiteral | undefined;
  while (target && target.flags & ts.SymbolFlags.Alias) {
    if (visited.has(target) || target.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) {
      return undefined;
    }
    const declaration = target.declarations?.[0];
    const moduleSpecifier =
      declaration && ts.isNamespaceExport(declaration)
        ? declaration.parent.moduleSpecifier
        : declaration && ts.isNamespaceImport(declaration)
          ? declaration.parent.parent.moduleSpecifier
          : undefined;
    if (moduleSpecifier && ts.isStringLiteral(moduleSpecifier)) namespaceModule = moduleSpecifier;
    visited.add(target);
    target = checker.getImmediateAliasedSymbol(target);
  }
  return target && target.flags & ts.SymbolFlags.Value
    ? { symbol: target, namespaceModule }
    : undefined;
}

function preferredExportName(name: string, exportedNames: string[]): string | undefined {
  return exportedNames.includes(name) ? name : exportedNames.sort(compareStrings)[0];
}

function getSourceLocation(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  baseDir: string,
): DiSourceLocation {
  const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return {
    file: normalizePath(path.relative(baseDir, sourceFile.fileName)),
    line: position.line + 1,
    column: position.character + 1,
  };
}

function createDiagnostic(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  code: DiCompilerDiagnostic["code"],
  message: string,
  baseDir: string,
): DiCompilerDiagnostic {
  return { code, ...getSourceLocation(node, sourceFile, baseDir), message };
}

function sortDiagnostics(diagnostics: readonly DiCompilerDiagnostic[]): DiCompilerDiagnostic[] {
  return [...diagnostics].sort(
    (left, right) =>
      compareStrings(left.file, right.file) ||
      left.line - right.line ||
      left.column - right.column ||
      compareStrings(left.code, right.code),
  );
}

function formatDiagnostic(diagnostic: DiCompilerDiagnostic): string {
  return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ${diagnostic.code} ${diagnostic.message}`;
}

function globMatches(pattern: string, fileName: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*\*/gu, "::DOUBLE_STAR::")
    .replace(/\*/gu, "[^/]*")
    .replace(/::DOUBLE_STAR::/gu, ".*")
    .replace(/\?/gu, "[^/]");
  return new RegExp(`^${escaped}$`, "u").test(fileName);
}

function toGeneratedImport(
  moduleSpecifier: string,
  outFile: string,
  compilerOptions: ts.CompilerOptions,
): string {
  if (!path.isAbsolute(moduleSpecifier)) return moduleSpecifier;
  const sourceSpecifier = /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(moduleSpecifier)
    ? moduleSpecifier
    : (ts.resolveModuleName(moduleSpecifier, outFile, compilerOptions, ts.sys).resolvedModule
        ?.resolvedFileName ?? moduleSpecifier);
  const moduleKind = compilerOptions.module ?? ts.ModuleKind.CommonJS;
  const nodeResolution =
    compilerOptions.moduleResolution === ts.ModuleResolutionKind.Node16 ||
    compilerOptions.moduleResolution === ts.ModuleResolutionKind.NodeNext ||
    (compilerOptions.moduleResolution === undefined &&
      moduleKind >= ts.ModuleKind.Node16 &&
      moduleKind <= ts.ModuleKind.NodeNext);
  const tsImportExtension = nodeResolution ? ".js" : "";
  const tsxImportExtension =
    nodeResolution && compilerOptions.jsx === ts.JsxEmit.Preserve ? ".jsx" : tsImportExtension;
  const relative = normalizePath(path.relative(path.dirname(outFile), sourceSpecifier))
    .replace(/(?:\.d)?\.mts$/u, ".mjs")
    .replace(/(?:\.d)?\.cts$/u, ".cjs")
    .replace(/\.tsx$/u, tsxImportExtension)
    .replace(/\.d\.ts$/u, ".js")
    .replace(/\.ts$/u, tsImportExtension);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function normalizePath(value: string): string {
  return value.replace(/\\/gu, "/");
}
