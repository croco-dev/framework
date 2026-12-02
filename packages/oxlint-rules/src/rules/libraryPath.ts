import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizePatterns } from "@pnpm/workspace.package-patterns";
import JSON5 from "json5";
import { braceExpand, Minimatch } from "minimatch";
import picomatch from "picomatch";
import stripJsonComments from "strip-json-comments";
import { CST, isAlias, isScalar, Lexer, parseDocument, visit, YAMLParseError } from "yaml";
import type { MinimatchOptions } from "minimatch";
import type { BigIntStats } from "node:fs";
import type * as TypeScript from "typescript";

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
const DIRECT_LIBRARY_LAYERS: readonly string[] = [
  "domain",
  "service",
  "application",
  "datasource",
  "ui",
];
const LIBRARY_LAYOUT_DIRECTORIES = ["src", ...DIRECT_LIBRARY_LAYERS];
const LIBRARY_ENTRYPOINTS = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
];
const PNPM_PACKAGE_MANIFESTS = ["package.json", "package.json5", "package.yaml"] as const;
const NPM_PACKAGE_MANIFESTS = ["package.json"] as const;
type PackageManifestName = (typeof PNPM_PACKAGE_MANIFESTS)[number];
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
// Fit the largest decoded file and its bounded projected strings in one cache entry.
const MAX_CACHED_METADATA_BYTES = 18 * 1024 * 1024;
const MAX_LIBRARY_COLLECTION_ENTRIES = 512;
const MAX_CACHED_METADATA_ENTRIES = MAX_LIBRARY_COLLECTION_ENTRIES * 2;
const MAX_CACHED_LIBRARY_COLLECTIONS = 32;
const MAX_INHERITED_POLICIES = 32;
const MAX_POLICY_PATH_LENGTH = 4_096;
const MAX_TYPESCRIPT_POLICY_CHARACTERS = 256 * 1024;
const MAX_YAML_TOKENS = 65_536;
const MAX_YAML_FIELD_SEPARATORS = 4_096;
const MAX_YAML_ALIASES = 32;
const MAX_WORKSPACE_PATTERN_LENGTH = 65_536 - "/package.{json,yaml,json5}".length;
const MAX_BRACED_PATTERN_LENGTH = 4_096;
const MAX_WORKSPACE_PATTERNS = 4_096;
const MAX_WORKSPACE_EXPANSIONS = 4_096;
const MAX_PATTERN_EXPANSIONS = 256;
const MAX_WORKSPACE_PATTERN_CHARACTERS = 512 * 1024;
const MAX_WORKSPACE_PATH_COMPONENTS = 128;
const MAX_NPM_WORKSPACE_COMPARISON_WORK = 65_536;
const MAX_NPM_WORKSPACE_CHARACTER_COMPARISON_WORK = 16 * 1024 * 1024;
const MAX_AMBIGUOUS_GLOB_COMPONENTS = 2;
const METADATA_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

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

function isLibrarySourcePath(relativePath: string | undefined): boolean {
  return relativePath?.split("/", 2).includes("src") === true;
}

function hasOwnLibraryCollection(directory: string, filename: string): boolean {
  const relativePath = path.relative(directory, filename);
  if (
    isOutsideWorkspace(relativePath) ||
    (path.basename(directory) === "src" && !isNamedPackage(directory))
  ) {
    return false;
  }
  const relativeSource = relativePath.split(path.sep).join("/");
  return (
    hasDirectory(path.join(directory, "libs")) ||
    (!isLibrarySourcePath(relativeSource) && getLibPathParts(directory, filename) !== null)
  );
}

function isUnavailableFilesystemEvidence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "ENAMETOOLONG" ||
    code === "EISDIR" ||
    code === "ELOOP"
  );
}

type MetadataCacheEntry = { identity: string; bytes: number; value: unknown };
const metadataCache = { entries: new Map<string, MetadataCacheEntry>(), bytes: 0 };
const peerMetadataCache = { entries: new Map<string, MetadataCacheEntry>(), bytes: 0 };

function metadataIdentity(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

function readWorkspaceMetadata<
  T extends {
    patterns?: readonly string[];
    extends?: readonly string[];
    jsonImports?: readonly string[];
    localSideEffects?: readonly string[];
    workspace?: boolean;
  } | null,
>(
  filename: string,
  parse: (contents: string, hasByteOrderMark: boolean) => T | undefined,
  cacheKey = filename,
  cache = metadataCache,
): T | undefined {
  let descriptor: number | undefined;
  try {
    const stats = lstatSync(filename, { bigint: true });
    if (!stats.isFile() || stats.size > BigInt(MAX_METADATA_BYTES)) {
      return undefined;
    }
    const identity = metadataIdentity(stats);
    const cached = cache.entries.get(cacheKey);
    if (cached?.identity === identity) {
      return cached.value as T | undefined;
    }
    descriptor = openSync(filename, METADATA_OPEN_FLAGS);
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || metadataIdentity(opened) !== identity) {
      return undefined;
    }
    const bytes = Number(stats.size);
    const buffer = Buffer.alloc(bytes + 1);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (length !== bytes) {
      return undefined;
    }
    let value: T | undefined;
    try {
      const contents = buffer.subarray(0, length);
      if (isUtf8(contents)) {
        const text = contents.toString("utf8");
        value = parse(text.replace(/^\uFEFF/u, ""), text.startsWith("\uFEFF"));
      }
    } catch (error) {
      if (!isInvalidMetadata(error)) {
        throw error;
      }
    }
    if (cached) {
      cache.entries.delete(cacheKey);
      cache.bytes -= cached.bytes;
    }
    // A projected string token can share the decoded file's backing storage.
    const entries = [value?.patterns, value?.extends, value?.jsonImports, value?.localSideEffects];
    let projectedBytes = 0;
    for (const strings of entries) {
      for (const entry of strings ?? []) {
        projectedBytes += 32 + entry.length * 2;
      }
    }
    const retainedBytes = 128 + (projectedBytes === 0 ? 0 : bytes * 2 + projectedBytes);
    if (retainedBytes > MAX_CACHED_METADATA_BYTES) {
      return value;
    }
    while (
      cache.entries.size >= MAX_CACHED_METADATA_ENTRIES ||
      cache.bytes + retainedBytes > MAX_CACHED_METADATA_BYTES
    ) {
      const oldest = cache.entries.entries().next().value;
      if (!oldest) {
        break;
      }
      cache.entries.delete(oldest[0]);
      cache.bytes -= oldest[1].bytes;
    }
    cache.entries.set(cacheKey, { identity, bytes: retainedBytes, value });
    cache.bytes += retainedBytes;
    return value;
  } catch (error) {
    if (isUnavailableFilesystemEvidence(error)) {
      return undefined;
    }
    throw error;
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}

function isInvalidMetadata(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    error instanceof YAMLParseError ||
    error instanceof ReferenceError ||
    error instanceof RangeError
  );
}

function hasBoundedYamlStructure(contents: string): boolean {
  let tokens = 0;
  let fields = 0;
  let aliases = 0;
  let scalarContent = false;
  // Alias resolution and mapping conversion need bounds separate from the token count.
  for (const token of new Lexer().lex(contents)) {
    if (++tokens > MAX_YAML_TOKENS) {
      return false;
    }
    if (scalarContent) {
      scalarContent = false;
      continue;
    }
    scalarContent = token === CST.SCALAR;
    const type = CST.tokenType(token);
    // Bare flow-map entries and explicit keys can omit the colon.
    const separatesFields =
      type === "map-value-ind" || type === "explicit-key-ind" || type === "comma";
    if (
      (separatesFields && ++fields > MAX_YAML_FIELD_SEPARATORS) ||
      (type === "alias" && ++aliases > MAX_YAML_ALIASES)
    ) {
      return false;
    }
  }
  return true;
}

function parseYamlMetadata(contents: string): unknown {
  if (!hasBoundedYamlStructure(contents)) {
    return undefined;
  }
  // The default duplicate-key check scans the preceding keys for every map entry.
  const document = parseDocument(contents, {
    merge: false,
    uniqueKeys: false,
    logLevel: "error",
    prettyErrors: false,
  });
  if (document.errors.length > 0) {
    return undefined;
  }
  // Merge keys can re-convert shared mappings outside the ordinary alias limit.
  let hasAmbiguousKey = false;
  visit(document, {
    Map(_key, map) {
      const keys = new Set<unknown>();
      for (const { key } of map.items) {
        const resolved = isAlias(key) ? key.resolve(document) : key;
        const identity = isScalar(resolved) ? resolved.value : resolved;
        if (keys.has(identity)) {
          hasAmbiguousKey = true;
          return visit.BREAK;
        }
        keys.add(identity);
      }
    },
    Pair(_key, pair) {
      const key = pair.key;
      if (
        isScalar(key) &&
        ((key.source === "<<" && key.type === "PLAIN") || key.tag === "tag:yaml.org,2002:merge")
      ) {
        hasAmbiguousKey = true;
        return visit.BREAK;
      }
    },
  });
  if (hasAmbiguousKey) {
    return undefined;
  }
  try {
    return document.toJS();
  } catch (error) {
    // Typed YAML collections can fail validation after the AST has been composed.
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
}

type PackageModuleType = "module" | "commonjs";

function readPackageManifest(
  directory: string,
  manifestNames: readonly PackageManifestName[] = PNPM_PACKAGE_MANIFESTS,
  markerOnly = false,
):
  | {
      named: boolean;
      patterns?: readonly string[];
      workspace?: boolean;
      moduleType?: PackageModuleType;
    }
  | undefined {
  for (const name of manifestNames) {
    const filename = path.join(directory, name);
    if (!existsSync(filename)) {
      continue;
    }
    return readWorkspaceMetadata(
      filename,
      (contents) => {
        const manifest: unknown =
          name === "package.json"
            ? JSON.parse(contents)
            : name === "package.json5"
              ? JSON5.parse(contents)
              : parseYamlMetadata(contents);
        if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
          return undefined;
        }
        const {
          name: packageName,
          workspaces,
          type,
        } = manifest as {
          name?: unknown;
          workspaces?: unknown;
          type?: unknown;
        };
        const packages =
          workspaces && typeof workspaces === "object" && "packages" in workspaces
            ? workspaces.packages
            : workspaces;
        const named = typeof packageName === "string" && packageName.trim() !== "";
        const patterns = isWorkspacePatternList(packages) ? packages : undefined;
        const moduleType = type === "module" || type === "commonjs" ? type : undefined;
        return markerOnly
          ? { named, workspace: Boolean(patterns?.length && prepareWorkspace("npm", patterns)) }
          : { named, patterns, moduleType };
      },
      filename,
      markerOnly ? peerMetadataCache : metadataCache,
    );
  }
  return undefined;
}

function workspacePathDepth(value: string): number {
  return value.split(/[\\/]/u, MAX_WORKSPACE_PATH_COMPONENTS + 1).length;
}

function isWorkspacePattern(pattern: unknown): pattern is string {
  return (
    typeof pattern === "string" &&
    pattern.length <= MAX_WORKSPACE_PATTERN_LENGTH &&
    !pattern.includes("\0") &&
    pattern.trim() !== "" &&
    workspacePathDepth(pattern) <= MAX_WORKSPACE_PATH_COMPONENTS
  );
}

function isWorkspacePatternList(patterns: unknown): patterns is string[] {
  return (
    Array.isArray(patterns) &&
    patterns.length <= MAX_WORKSPACE_PATTERNS &&
    patterns.every(isWorkspacePattern) &&
    patterns.reduce((total, pattern) => total + pattern.length, 0) <=
      MAX_WORKSPACE_PATTERN_CHARACTERS
  );
}

function isNamedPackage(directory: string): boolean {
  return readPackageManifest(directory)?.named === true;
}

type WorkspaceDeclaration = {
  packageManager: "npm" | "pnpm";
  patterns: readonly string[];
};

type WorkspaceMembership = (relativePath: string, root: string) => boolean | undefined;

function readNpmWorkspaceDeclaration(directory: string): WorkspaceDeclaration | undefined {
  const patterns = readPackageManifest(directory, NPM_PACKAGE_MANIFESTS)?.patterns;
  return patterns?.length && hasValidWorkspacePatterns("npm", patterns)
    ? { packageManager: "npm", patterns }
    : undefined;
}

function parsePnpmWorkspaceDeclaration(
  contents: string,
): { patterns: readonly string[] } | null | undefined {
  const config = parseYamlMetadata(contents);
  if (config === undefined) {
    return undefined;
  }
  if (config !== null && (typeof config !== "object" || Array.isArray(config))) {
    return null;
  }
  const packages = (config as { packages?: unknown } | null)?.packages;
  // pnpm's config defaults to the root package when packages is omitted.
  const patterns = packages === undefined ? [] : packages;
  return isWorkspacePatternList(patterns) ? { patterns } : null;
}

function readWorkspaceDeclaration(directory: string): WorkspaceDeclaration | undefined {
  const pnpmManifest = path.join(directory, "pnpm-workspace.yaml");
  const pnpmDeclaration = existsSync(pnpmManifest)
    ? readWorkspaceMetadata(pnpmManifest, parsePnpmWorkspaceDeclaration)
    : undefined;
  if (pnpmDeclaration === undefined) {
    return readNpmWorkspaceDeclaration(directory);
  }
  return pnpmDeclaration && hasValidWorkspacePatterns("pnpm", pnpmDeclaration.patterns)
    ? { packageManager: "pnpm", patterns: pnpmDeclaration.patterns }
    : undefined;
}

// The metadata caches retain declarations, while compiled matchers live only here.
const workspaceCache = new Map<string, WorkspaceMembership | null>();
const workspacePatternMetadata = new WeakMap<
  readonly string[],
  { key: string; valid: Partial<Record<WorkspaceDeclaration["packageManager"], boolean>> }
>();

function hasValidWorkspacePatterns(
  packageManager: WorkspaceDeclaration["packageManager"],
  patterns: readonly string[],
): boolean {
  return (
    workspacePatternMetadata.get(patterns)?.valid[packageManager] ??
    prepareWorkspace(packageManager, patterns) !== undefined
  );
}

function hasCrossComponentClass(glob: string): boolean {
  let classDepth = 0;
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (classDepth && (character === "/" || (character === "\\" && glob[index + 1] === "/"))) {
      return true;
    }
    if (character === "\\") {
      index += 1;
    } else if (character === "[") {
      classDepth += 1;
    } else if (character === "]" && classDepth) {
      classDepth -= 1;
    }
  }
  return false;
}

function hasBoundedGlobMatching(glob: string): boolean {
  if (workspacePathDepth(glob) > MAX_WORKSPACE_PATH_COMPONENTS || hasCrossComponentClass(glob)) {
    return false;
  }
  let ambiguousComponents = 0;
  let hasGroup = false;
  for (const component of glob.split("/")) {
    // Mask fixed-width tokens without joining the wildcard spans on either side.
    const operators = component.replace(/\\.|\[(?:\\.|[^[\\\]])*\]/gu, "x");
    const group = operators.match(/[()]/gu)?.join("");
    if (group) {
      if (
        hasGroup ||
        group !== "()" ||
        !/[!@?+*]\(/u.test(operators) ||
        /\)[+?]/u.test(operators)
      ) {
        return false;
      }
      if (/[+*]\(/u.test(operators)) {
        // Repetition is unambiguous when each choice starts with a different literal.
        const repeated = /^[+*]\(([\w.-]+(?:\|[\w.-]+)*)\)$/u.exec(component);
        if (!repeated) {
          return false;
        }
        const choices = repeated[1].split("|");
        if (new Set(choices.map((choice) => choice[0])).size !== choices.length) {
          return false;
        }
      }
      hasGroup = true;
    }
    const spans = operators.match(/\*+|\(/gu)?.length ?? 0;
    if (spans > 2) {
      return false;
    }
    if (
      (spans > 1 || /^\*{2,}$/u.test(operators)) &&
      ++ambiguousComponents > MAX_AMBIGUOUS_GLOB_COMPONENTS
    ) {
      return false;
    }
  }
  return true;
}

const PNPM_GLOB_OPTIONS = {
  nobrace: true,
  regex: false,
  nonegate: true,
  posix: true,
  literalBrackets: false,
};

function hasBoundedPnpmMatching(glob: string, dot: boolean): boolean {
  let ambiguousComponents = 0;
  let spans = 0;
  let spansPath = false;
  const boundsComponent = () =>
    spans <= 2 &&
    ((!spansPath && spans <= 1) || ++ambiguousComponents <= MAX_AMBIGUOUS_GLOB_COMPONENTS);
  // Count Picomatch's actual wildcard tokens and reject classes that can match a separator.
  const options = { ...PNPM_GLOB_OPTIONS, maxLength: glob.length, dot };
  for (const { type, value } of picomatch.parse(glob, options).tokens) {
    if (type === "slash") {
      if (!boundsComponent()) {
        return false;
      }
      spans = 0;
      spansPath = false;
    } else if (type === "globstar" || type === "star" || (type === "paren" && value === "(")) {
      spans += 1;
      spansPath ||= type === "globstar";
    } else if (
      type === "bracket" &&
      value.startsWith("[") &&
      value.endsWith("]") &&
      picomatch.toRegex(`^(?:${value})$`).test("/")
    ) {
      return false;
    }
  }
  return boundsComponent();
}

function createWorkspacePatternBudget() {
  let remainingExpansions = MAX_WORKSPACE_EXPANSIONS;
  let remainingCharacters = MAX_WORKSPACE_PATTERN_CHARACTERS;
  return (pattern: string) => {
    // Counting the results bounds expansion output, while the brace parser also scans its input.
    if (pattern.length > MAX_BRACED_PATTERN_LENGTH && pattern.includes("{")) {
      return undefined;
    }
    const allowance = Math.min(
      MAX_PATTERN_EXPANSIONS,
      remainingExpansions,
      Math.floor(remainingCharacters / Math.max(1, pattern.length)),
    );
    if (allowance === 0) {
      return undefined;
    }
    const braceExpandMax = allowance + 1;
    const expansions = braceExpand(pattern, { braceExpandMax });
    const characters = expansions.reduce((total, glob) => total + glob.length, 0);
    if (
      expansions.length === 0 ||
      expansions.length > allowance ||
      characters > remainingCharacters ||
      !expansions.every(hasBoundedGlobMatching)
    ) {
      return undefined;
    }
    remainingExpansions -= expansions.length;
    remainingCharacters -= characters;
    return { expansions, braceExpandMax };
  };
}

type ExpandWorkspacePattern = ReturnType<typeof createWorkspacePatternBudget>;

function prepareWorkspace(
  packageManager: "npm" | "pnpm",
  patterns: readonly string[],
): WorkspaceMembership | undefined {
  let metadata = workspacePatternMetadata.get(patterns);
  if (!metadata) {
    if (
      patterns.length > MAX_WORKSPACE_PATTERNS ||
      patterns.reduce((total, pattern) => total + pattern.length, 0) >
        MAX_WORKSPACE_PATTERN_CHARACTERS
    ) {
      return undefined;
    }
    metadata = {
      key: createHash("sha256").update(JSON.stringify(patterns)).digest("hex"),
      valid: {},
    };
    workspacePatternMetadata.set(patterns, metadata);
  }
  const key = `${packageManager}:${metadata.key}`;
  const cached = workspaceCache.get(key);
  if (cached !== undefined) {
    metadata.valid[packageManager] = cached !== null;
    return cached ?? undefined;
  }
  const expand = createWorkspacePatternBudget();
  let membership: WorkspaceMembership | undefined;
  try {
    membership =
      packageManager === "npm"
        ? prepareNpmWorkspace(patterns, expand)
        : preparePnpmWorkspace(patterns, expand);
  } catch (error) {
    if (!isInvalidMetadata(error)) {
      throw error;
    }
  }
  const oldest = workspaceCache.keys().next().value;
  if (workspaceCache.size >= 8 && oldest !== undefined) {
    workspaceCache.delete(oldest);
  }
  workspaceCache.set(key, membership ?? null);
  metadata.valid[packageManager] = membership !== undefined;
  return membership;
}

function prepareNpmWorkspace(
  patterns: readonly string[],
  expand: ExpandWorkspacePattern,
): WorkspaceMembership | undefined {
  const compile = (pattern: string, options?: MinimatchOptions) => {
    const checked = expand(pattern);
    return (
      checked && new Minimatch(pattern, { ...options, braceExpandMax: checked.braceExpandMax })
    );
  };
  let exclusionsCount = 0;
  let inclusionComparisonWork = 0;
  let inclusionCharacterWork = 0;
  for (const pattern of patterns) {
    if ((pattern.match(/^!+/)?.[0].length ?? 0) % 2 === 1) {
      exclusionsCount += 1;
    } else {
      // Matching a globstar exclusion against an inclusion can scan growing path prefixes.
      inclusionComparisonWork += workspacePathDepth(pattern) ** 2;
      inclusionCharacterWork += pattern.length ** 2;
    }
  }
  if (
    exclusionsCount * inclusionComparisonWork > MAX_NPM_WORKSPACE_COMPARISON_WORK ||
    exclusionsCount * inclusionCharacterWork > MAX_NPM_WORKSPACE_CHARACTER_COMPARISON_WORK
  ) {
    return undefined;
  }
  const inclusions: string[] = [];
  let exclusions: { glob: string; matcher: Minimatch }[] = [];
  for (const pattern of patterns) {
    const prefix = pattern.match(/^!+/)?.[0].length ?? 0;
    const glob = pattern.slice(prefix).replace(/^\.?\/+/, "");
    if (prefix % 2 === 1) {
      const matcher = compile(glob);
      if (!matcher) {
        return undefined;
      }
      exclusions.push({ glob, matcher });
    } else {
      // npm removes an earlier exclusion only if the inclusion pattern itself matches it.
      for (let index = 0; index < exclusions.length; index += 1) {
        if (exclusions[index].matcher.match(glob)) {
          exclusions.splice(index, 1);
        }
      }
      inclusions.push(glob);
    }
  }
  // npm's final Glob walk treats leading hash and bang characters as part of the pattern.
  const nocase = process.platform === "darwin" || process.platform === "win32";
  const globOptions = { nocomment: true, nonegate: true, nocase, optimizationLevel: 2 };
  const includedPaths = inclusions
    .filter((pattern) => !exclusions.some(({ matcher }) => matcher.match(pattern)))
    .map((pattern) => {
      const glob = compile(pattern.replace(/\\/g, "/").replace(/\/?$/, "/"), {
        ...globOptions,
        nocaseMagicOnly: nocase,
      });
      if (!glob) {
        return undefined;
      }
      // npm orders the discovered directories with its original patterns, including comment handling.
      const workspaceMatch = new Minimatch(pattern, {
        partial: true,
        windowsPathsNoEscape: true,
        braceExpandMax: glob.options.braceExpandMax,
      });
      return { glob, workspaceMatch };
    });
  const excludedPaths = exclusions.map(({ glob }) => compile(glob, { ...globOptions, dot: true }));
  if (
    !includedPaths.every((matcher) => matcher !== undefined) ||
    !excludedPaths.every((matcher) => matcher !== undefined)
  ) {
    return undefined;
  }
  return (relativePath) => {
    const directoryPath = `${relativePath}/`;
    if (
      excludedPaths.some((matcher) => matcher.match(relativePath) || matcher.match(directoryPath))
    ) {
      return false;
    }
    return (
      (includedPaths.some(({ glob }) => glob.match(directoryPath)) &&
        includedPaths.some(({ workspaceMatch }) => workspaceMatch.match(relativePath))) ||
      undefined
    );
  };
}

function preparePnpmWorkspace(
  patterns: readonly string[],
  expand: ExpandWorkspacePattern,
): WorkspaceMembership | undefined {
  const included: string[] = [];
  const excluded: string[] = [];
  const absoluteIncludes = new Set<string>();
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const body = negated ? pattern.slice(1) : pattern;
    if (path.isAbsolute(body)) {
      // The pinned CLI discovers absolute literal directories, but ignores absolute exclusions.
      if (!negated && !/[\\*?[\]{}<>()]/u.test(body)) {
        absoluteIncludes.add(path.resolve(body));
      }
      continue;
    }
    (negated ? excluded : included).push(path.posix.normalize(body));
  }
  const expandGlobs = (globs: string[]) =>
    normalizePatterns(globs).map((pattern) => expand(pattern)?.expansions);
  const includes = expandGlobs(included);
  const excludes = expandGlobs(excluded);
  if (
    !includes.every((entry) => entry !== undefined) ||
    !excludes.every((entry) => entry !== undefined)
  ) {
    return undefined;
  }
  const includePatterns = includes.flat();
  const excludePatterns = excludes.flat();
  if (
    !includePatterns.every((glob) => hasBoundedPnpmMatching(glob, false)) ||
    !excludePatterns.every((glob) => hasBoundedPnpmMatching(glob, true))
  ) {
    return undefined;
  }
  const includesByAnchor = new Map<number, string[]>();
  for (const pattern of includePatterns) {
    const prefixLength = pattern.match(/^(?:\.\.\/)+/u)?.[0].length ?? 0;
    const levels = prefixLength / 3;
    const matches = includesByAnchor.get(levels) ?? [];
    matches.push(pattern.slice(prefixLength));
    includesByAnchor.set(levels, matches);
  }
  const includeMatchers = Array.from(includesByAnchor, ([levels, globs]) => ({
    levels,
    matches: picomatch(globs, PNPM_GLOB_OPTIONS),
  }));
  const excludesManifest = picomatch(excludePatterns, {
    ...PNPM_GLOB_OPTIONS,
    dot: true,
  });
  return (relativePath, root) => {
    const manifestPath = `${relativePath}/package.json`;
    if (excludesManifest(manifestPath)) {
      return false;
    }
    if (absoluteIncludes.size > 0 && absoluteIncludes.has(path.resolve(root, relativePath))) {
      return true;
    }
    // pnpm rebases positive parent-relative patterns, but checks negatives from the original root.
    const rootSegments = path.relative(path.parse(root).root, root).split(path.sep).filter(Boolean);
    for (const { levels, matches } of includeMatchers) {
      if (levels <= rootSegments.length) {
        const candidate = rootSegments.slice(rootSegments.length - levels).concat(manifestPath);
        if (matches(candidate.join("/"))) {
          return true;
        }
      }
    }
    return undefined;
  };
}

function isIgnoredWorkspacePath(
  segments: readonly string[],
  packageManager: WorkspaceDeclaration["packageManager"],
): boolean {
  return segments.some(
    (segment) =>
      segment === "node_modules" || (packageManager === "pnpm" && segment === "bower_components"),
  );
}

function workspacePathMembership(
  root: string,
  directory: string,
  declaration: WorkspaceDeclaration,
): boolean | undefined {
  const segments = path.relative(root, directory).split(path.sep);
  if (
    segments.length > MAX_WORKSPACE_PATH_COMPONENTS ||
    isIgnoredWorkspacePath(segments, declaration.packageManager)
  ) {
    return undefined;
  }
  const relative = segments.join("/");
  return prepareWorkspace(declaration.packageManager, declaration.patterns)?.(relative, root);
}

function isWorkspaceMember(
  root: string,
  project: string,
  declaration: WorkspaceDeclaration,
  boundary = root,
): boolean {
  const relative = path.relative(root, project);
  if (
    isOutsideWorkspace(relative) ||
    isIgnoredWorkspacePath(relative.split(path.sep), declaration.packageManager)
  ) {
    return false;
  }
  const manifestNames: readonly PackageManifestName[] =
    declaration.packageManager === "pnpm" ? PNPM_PACKAGE_MANIFESTS : NPM_PACKAGE_MANIFESTS;
  for (let directory = project; directory !== boundary; directory = path.dirname(directory)) {
    if (!readPackageManifest(directory, manifestNames)) {
      continue;
    }
    const included = workspacePathMembership(root, directory, declaration);
    if (
      included === false &&
      isIncludedLibraryLayer(directory, { directory: root, declaration }, boundary)
    ) {
      return true;
    }
    if (included !== undefined) {
      return included;
    }
  }
  return false;
}

function hasWorkspaceMarker(directory: string): boolean {
  if (existsSync(path.join(directory, ".git")) || hasOwnPackageLock(directory)) {
    return true;
  }
  // Retain compact peer evidence separately so membership data cannot evict a complete scan.
  const pnpmManifest = path.join(directory, "pnpm-workspace.yaml");
  const pnpmMarker = existsSync(pnpmManifest)
    ? readWorkspaceMetadata(
        pnpmManifest,
        (contents) => {
          const declaration = parsePnpmWorkspaceDeclaration(contents);
          return declaration === undefined
            ? undefined
            : { workspace: Boolean(declaration && prepareWorkspace("pnpm", declaration.patterns)) };
        },
        pnpmManifest,
        peerMetadataCache,
      )
    : undefined;
  return (
    pnpmMarker?.workspace ??
    readPackageManifest(directory, NPM_PACKAGE_MANIFESTS, true)?.workspace ??
    false
  );
}

function hasLibraryLayoutDirectory(directory: string, name: string): boolean {
  const candidate = path.join(directory, name);
  return (
    hasDirectory(candidate) &&
    (name === "src"
      ? !hasWorkspaceMarker(candidate)
      : !existsSync(path.join(candidate, ".git")) &&
        (!hasOwnPackageLock(candidate) ||
          (isNamedPackage(candidate) && !readWorkspaceDeclaration(candidate))))
  );
}

function hasLibrarySourceLayout(directory: string): boolean {
  return (
    hasRegularWorkspaceEntry(directory, LIBRARY_ENTRYPOINTS) ||
    LIBRARY_LAYOUT_DIRECTORIES.some((name) => hasLibraryLayoutDirectory(directory, name))
  );
}

function hasLibraryLayout(directory: string): boolean {
  return (
    hasRegularWorkspaceEntry(directory, NPM_PACKAGE_MANIFESTS) || hasLibrarySourceLayout(directory)
  );
}

const libraryCollectionCache = new Map<
  string,
  { identity: string; names: readonly string[] | undefined }
>();

function readLibraryDirectoryNames(collection: string): readonly string[] | undefined {
  const stats = lstatSync(collection, { bigint: true });
  if (!stats.isDirectory()) {
    return [];
  }
  const identity = metadataIdentity(stats);
  const cached = libraryCollectionCache.get(collection);
  if (cached?.identity === identity) {
    return cached.names;
  }

  const directory = opendirSync(collection);
  let names: readonly string[] | undefined;
  try {
    const candidates: string[] = [];
    for (let index = 0; index <= MAX_LIBRARY_COLLECTION_ENTRIES; index += 1) {
      const entry = directory.readSync();
      if (!entry) {
        names = candidates;
        break;
      }
      if (entry.isDirectory()) {
        candidates.push(entry.name);
      }
    }
  } finally {
    directory.closeSync();
  }
  const oldest = libraryCollectionCache.keys().next().value;
  if (!cached && libraryCollectionCache.size >= MAX_CACHED_LIBRARY_COLLECTIONS && oldest) {
    libraryCollectionCache.delete(oldest);
  }
  libraryCollectionCache.set(collection, { identity, names });
  return names;
}

function hasDirectory(directory: string): boolean {
  try {
    return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (error) {
    if (isUnavailableFilesystemEvidence(error)) {
      return false;
    }
    throw error;
  }
}

function hasSiblingLibraryLayer(directory: string, layer: string): boolean {
  return DIRECT_LIBRARY_LAYERS.some(
    (peer) => peer !== layer && hasLibraryLayoutDirectory(directory, peer),
  );
}

function hasNestedLibraryCollection(
  collection: string,
  excludedEntry?: string,
): boolean | undefined {
  try {
    return readLibraryDirectoryNames(collection)?.some(
      (entry) =>
        entry !== excludedEntry &&
        (excludedEntry === undefined || !hasWorkspaceMarker(path.join(collection, entry))) &&
        hasDirectory(path.join(collection, entry, "libs")),
    );
  } catch (error) {
    if (isUnavailableFilesystemEvidence(error)) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "EACCES" || code === "EPERM" ? undefined : false;
    }
    throw error;
  }
}

function hasGroupedLibraryCollections(directory: string): boolean {
  return (
    hasNestedLibraryCollection(path.join(directory, "apps")) === true ||
    hasNestedLibraryCollection(path.join(directory, "templates")) === true
  );
}

function hasProjectLibraryCollections(directory: string): boolean {
  return (
    hasLibraryPackage(path.join(directory, "libs")) === true ||
    hasGroupedLibraryCollections(directory)
  );
}

function findSharedAppWorkspace(app: string): string | undefined {
  const appCollection = path.dirname(app);
  if (
    path.basename(appCollection) !== "apps" ||
    !hasDirectory(path.join(app, "libs")) ||
    hasWorkspaceMarker(app)
  ) {
    return undefined;
  }
  const workspace = path.dirname(appCollection);
  return hasLibraryPackage(path.join(workspace, "libs")) ||
    hasNestedLibraryCollection(appCollection, path.basename(app)) !== false
    ? workspace
    : undefined;
}

function hasLibraryPackage(
  collection: string,
  {
    excludedDomain,
    sourceLayer,
    namedOnly,
    includeUnmarked,
  }: {
    excludedDomain?: string;
    sourceLayer?: string;
    namedOnly?: boolean;
    includeUnmarked?: boolean;
  } = {},
): boolean | undefined {
  try {
    return readLibraryDirectoryNames(collection)?.some((name) => {
      if (name === excludedDomain) {
        return false;
      }
      const library = path.join(collection, name);
      if (namedOnly && !isNamedPackage(library)) {
        return false;
      }
      if (
        excludedDomain !== undefined &&
        hasDirectory(path.join(library, "libs")) &&
        hasDefaultOxlintConfig(library) &&
        isNamedPackage(library) &&
        !hasLibrarySourceLayout(library) &&
        !hasWorkspaceMarker(path.dirname(collection))
      ) {
        return false;
      }
      return (
        (includeUnmarked ||
          hasLibraryLayout(library) ||
          Boolean(sourceLayer && existsSync(path.join(library, sourceLayer)))) &&
        !hasWorkspaceMarker(library)
      );
    });
  } catch (error) {
    if (isUnavailableFilesystemEvidence(error)) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "EACCES" || code === "EPERM" ? undefined : false;
    }
    throw error;
  }
}

function findInheritedLibraryWorkspace(
  boundary: string | undefined,
  nestedRoot: string,
  usesProjectPolicy: (directory: string) => boolean,
): string | undefined {
  for (
    let directory = path.dirname(nestedRoot);
    directory !== boundary && directory !== path.dirname(directory);
    directory = path.dirname(directory)
  ) {
    if (usesProjectPolicy(directory) && ownsConfiguredLibraryWorkspace(directory, nestedRoot)) {
      return directory;
    }
  }
  return undefined;
}

function ownsConfiguredLibraryWorkspace(directory: string, nestedRoot: string): boolean {
  const relativeRoot = path.relative(directory, nestedRoot);
  if (isOutsideWorkspace(relativeRoot) || isWithinLibraryTree(directory, nestedRoot)) {
    return false;
  }
  const [area] = relativeRoot.split(path.sep, 1);
  // A shared policy can apply to several separate exports under an ordinary directory.
  return (
    relativeRoot === "" ||
    area === "apps" ||
    area === "templates" ||
    area === "src" ||
    isNamedPackage(directory) ||
    hasLibraryPackage(path.join(directory, "libs")) === true
  );
}

function resolveUnmarkedWorkspace(
  directory: string,
  filename: string,
  hasSourcePolicy: boolean,
  usesProjectPolicy: (directory: string) => boolean,
): string {
  let libraryDirectory: string | undefined;
  // A shared config can sit above the source tree and a nested config can sit inside it.
  for (
    let ancestor = path.dirname(filename);
    ancestor !== path.dirname(ancestor);
    ancestor = path.dirname(ancestor)
  ) {
    if (path.basename(ancestor) !== "libs") {
      continue;
    }

    const parent = path.dirname(ancestor);
    const source = getLibPathParts(parent, filename);
    if (!source) {
      continue;
    }
    const [sourceDomain, sourcePath] = source;
    const domainDirectory = path.join(ancestor, sourceDomain);
    const nestedLibraryDirectory = path.join(domainDirectory, "libs");
    if (
      hasSourcePolicy &&
      domainDirectory === directory &&
      libraryDirectory === nestedLibraryDirectory &&
      isNamedPackage(directory) &&
      !hasLibrarySourceLayout(directory)
    ) {
      break;
    }
    const sourceSegments = sourcePath.split("/");
    const [sourceLayer, nestedLayer] = sourceSegments;
    const policyPath = getLibPathParts(parent, directory)?.[1];
    const isConfiguredCollection =
      (hasSourcePolicy && parent === directory) || usesProjectPolicy(parent);
    const isConfiguredSourceCollection = hasSourcePolicy && parent === path.join(directory, "src");
    let peerLibrary: boolean | undefined;
    const hasPeer = () =>
      (peerLibrary ??= hasLibraryPackage(ancestor, { excludedDomain: sourceDomain }));
    let manifestNamesDomain: boolean | undefined;
    const hasNamedManifest = () => (manifestNamesDomain ??= isNamedPackage(domainDirectory));
    if (
      ancestor === directory &&
      hasSourcePolicy &&
      (isNamedPackage(directory) || (sourceDomain === "otherlibs" && hasPeer() === false))
    ) {
      continue;
    }
    // A peer cannot establish a domain for ordinary source in a separately configured package.
    if (
      !libraryDirectory &&
      hasSourcePolicy &&
      policyPath &&
      !isConfiguredCollection &&
      !isLibrarySourcePath(policyPath) &&
      !DIRECT_LIBRARY_LAYERS.includes(policyPath.split("/", 1)[0]) &&
      isNamedPackage(directory) &&
      !hasLibraryLayout(domainDirectory)
    ) {
      continue;
    }
    const ordinarySourceIndex = sourceSegments.indexOf("src", 1);
    if (
      !libraryDirectory &&
      ordinarySourceIndex > 0 &&
      !(
        DIRECT_LIBRARY_LAYERS.includes(sourceLayer) &&
        hasSiblingLibraryLayer(domainDirectory, sourceLayer)
      ) &&
      !hasNamedManifest() &&
      hasProjectLibraryCollections(
        path.join(domainDirectory, ...sourceSegments.slice(0, ordinarySourceIndex)),
      )
    ) {
      continue;
    }
    if (
      sourceLayer === "src" &&
      nestedLayer === "src" &&
      !isConfiguredCollection &&
      !hasNamedManifest() &&
      !hasPeer() &&
      !hasSiblingLibraryLayer(path.join(domainDirectory, "src"), "src")
    ) {
      continue;
    }
    const otherLibsIndex = sourceSegments.indexOf("otherlibs");
    if (
      !libraryDirectory &&
      otherLibsIndex === 0 &&
      domainDirectory === directory &&
      hasSourcePolicy
    ) {
      continue;
    }
    if (!libraryDirectory && otherLibsIndex >= 0 && !hasNamedManifest()) {
      const layerIndex = sourceLayer === "src" ? 1 : 0;
      const layer = sourceSegments[layerIndex];
      const inLibraryLayer =
        otherLibsIndex > layerIndex &&
        DIRECT_LIBRARY_LAYERS.includes(layer) &&
        (isConfiguredCollection ||
          hasSiblingLibraryLayer(
            path.join(domainDirectory, ...sourceSegments.slice(0, layerIndex)),
            layer,
          ));
      if (
        !inLibraryLayer &&
        (hasPeer() === false ||
          (otherLibsIndex > 0 &&
            hasProjectLibraryCollections(
              path.join(domainDirectory, ...sourceSegments.slice(0, otherLibsIndex)),
            )))
      ) {
        continue;
      }
    }
    let ownsDomain: boolean | undefined;
    const hasDomainEvidence = () =>
      (ownsDomain ??=
        (hasNamedManifest() &&
          ((hasSourcePolicy && parent === directory) || hasDefaultOxlintConfig(parent))) ||
        (hasLibraryLayout(domainDirectory) && hasPeer()));
    // A checkout's own collection distinguishes it from a domain under its outer libs path.
    if (
      existsSync(nestedLibraryDirectory) &&
      hasLibraryPackage(nestedLibraryDirectory) &&
      !hasDomainEvidence()
    ) {
      continue;
    }
    const namedLayer = DIRECT_LIBRARY_LAYERS.includes(sourceLayer);
    const hasLayerManifest = () => isNamedPackage(path.join(domainDirectory, sourceLayer));
    const hasPeerLayer = () => hasSiblingLibraryLayer(domainDirectory, sourceLayer);
    const shallowDirectLayer = sourceSegments.length === 2;
    const directLayer =
      namedLayer &&
      (policyPath === "" ||
        policyPath === sourceLayer ||
        shallowDirectLayer ||
        hasPeerLayer() ||
        hasPeer());
    const entrypoint = sourcePath !== "" && !sourcePath.includes("/");
    const hasLayerInCollection =
      !sourceSegments.includes("src") &&
      sourceSegments.slice(0, -1).some((segment) => DIRECT_LIBRARY_LAYERS.includes(segment)) &&
      (isConfiguredCollection ||
        hasLibraryPackage(ancestor, { excludedDomain: sourceDomain, includeUnmarked: true }));
    const nestedLayerEvidence =
      DIRECT_LIBRARY_LAYERS.includes(nestedLayer) &&
      (isConfiguredCollection ||
        hasSiblingLibraryLayer(path.join(domainDirectory, sourceLayer), nestedLayer));
    // An arbitrary folder followed by src can be the checkout itself, not a library layout.
    const hasSourceLayout =
      sourceLayer === "src" ||
      (nestedLayer === "src" && (namedLayer || hasNamedManifest() || hasPeer()));
    if (
      ancestor !== directory &&
      !isConfiguredSourceCollection &&
      !hasLayerInCollection &&
      !nestedLayerEvidence &&
      !hasSourceLayout &&
      !directLayer &&
      !entrypoint &&
      !hasNamedManifest() &&
      !hasDomainEvidence() &&
      !hasLayerManifest() &&
      !(
        sourcePath.includes("/") &&
        hasLibraryPackage(ancestor, {
          excludedDomain: sourceDomain,
          sourceLayer,
          includeUnmarked: isConfiguredCollection,
        })
      )
    ) {
      continue;
    }
    // A policy at a domain-shaped path could belong to a checkout under an outer libs directory.
    if (policyPath === "" && !directLayer && !hasPeer() && !hasNamedManifest()) {
      continue;
    }
    if (!libraryDirectory) {
      libraryDirectory = ancestor;
      continue;
    }

    const nestedCollection = getLibPathParts(parent, libraryDirectory)?.[1];
    const [nestedLayerName, nestedChild] = nestedCollection?.split("/", 2) ?? [];
    if (
      nestedCollection !== undefined &&
      (nestedCollection === "" ||
        nestedLayerName === "libs" ||
        isLibrarySourcePath(nestedCollection) ||
        (DIRECT_LIBRARY_LAYERS.includes(nestedLayerName) && nestedChild === "libs") ||
        hasNamedManifest()) &&
      hasDomainEvidence()
    ) {
      libraryDirectory = ancestor;
      continue;
    }
    if (!nestedCollection || !isLibrarySourcePath(nestedCollection)) {
      continue;
    }
    const nestedSource = nestedCollection.startsWith("src/")
      ? "src"
      : nestedCollection.split("/", 2).join("/");
    const enclosingSourceDirectory = path.join(domainDirectory, nestedSource);
    const nestedBranch = path
      .relative(enclosingSourceDirectory, libraryDirectory)
      .split(path.sep, 1)[0];
    if (
      // A cwd or policy inside src/libs cannot distinguish a private collection from a checkout.
      hasPeer() ||
      (namedLayer && (hasPeerLayer() || hasLayerManifest())) ||
      hasNamedManifest() ||
      hasSiblingLibraryLayer(enclosingSourceDirectory, nestedBranch)
    ) {
      libraryDirectory = ancestor;
    }
  }

  if (!libraryDirectory) {
    return path.dirname(filename);
  }
  if (libraryDirectory === directory) {
    const [sourceDomain] = path.relative(directory, filename).split(path.sep, 1);
    // A checkout named libs can have its own collection beside ordinary source folders.
    if (
      getLibPathParts(directory, filename) ||
      (hasSourcePolicy &&
        !isNamedPackage(path.join(directory, sourceDomain)) &&
        hasOwnLibraryCollection(directory, filename))
    ) {
      return directory;
    }
  }

  const inferredRoot = path.dirname(libraryDirectory);
  const commonWorkspace =
    findSharedAppWorkspace(inferredRoot) ??
    findInheritedLibraryWorkspace(directory, inferredRoot, usesProjectPolicy);
  if (commonWorkspace) {
    return commonWorkspace;
  }
  return hasSourcePolicy && ownsConfiguredLibraryWorkspace(directory, inferredRoot)
    ? directory
    : inferredRoot;
}

function hasDefaultOxlintConfig(directory: string): boolean {
  return hasRegularWorkspaceEntry(directory, CONFIG_FILENAMES);
}

function findInvocationPolicyDirectory(cwd: string): string | undefined {
  let directory = cwd;
  while (true) {
    // Oxlint follows config links while discovering the invocation's policy.
    if (hasRegularWorkspaceEntry(directory, CONFIG_FILENAMES, statSync)) {
      return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}

function hasRegularWorkspaceEntry(
  directory: string,
  names: readonly string[],
  readStats = lstatSync,
): boolean {
  return names.some((name) => {
    try {
      return readStats(path.join(directory, name), { throwIfNoEntry: false })?.isFile() === true;
    } catch (error) {
      if (isUnavailableFilesystemEvidence(error)) {
        return false;
      }
      throw error;
    }
  });
}

function hasOwnPackageLock(directory: string): boolean {
  return hasRegularWorkspaceEntry(directory, [
    "npm-shrinkwrap.json",
    "package-lock.json",
    "pnpm-lock.yaml",
  ]);
}

function hasLockedLibraryScope(directory: string, filename: string): boolean {
  return (
    hasOwnPackageLock(directory) &&
    (getLibPathParts(directory, filename) !== null || hasProjectLibraryCollections(directory))
  );
}

const loadTypeScript = createRequire(import.meta.url);

function isTypeOnlyPolicyNamespace(
  ts: typeof TypeScript,
  node: TypeScript.ModuleDeclaration,
  depth = 0,
): boolean {
  const { body } = node;
  return Boolean(
    body &&
    depth < MAX_INHERITED_POLICIES &&
    (ts.isModuleBlock(body)
      ? body.statements.every(
          (statement) =>
            ts.isInterfaceDeclaration(statement) ||
            ts.isTypeAliasDeclaration(statement) ||
            (ts.isModuleDeclaration(statement) &&
              isTypeOnlyPolicyNamespace(ts, statement, depth + 1)),
        )
      : ts.isModuleDeclaration(body) && isTypeOnlyPolicyNamespace(ts, body, depth + 1)),
  );
}

function isErasedPolicyDeclaration(ts: typeof TypeScript, node: TypeScript.Node): boolean {
  return (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) ||
    (ts.isExportDeclaration(node) && node.isTypeOnly) ||
    (ts.isModuleDeclaration(node) && isTypeOnlyPolicyNamespace(ts, node)) ||
    (ts.canHaveModifiers(node) &&
      Boolean(ts.getModifiers(node)?.some(({ kind }) => kind === ts.SyntaxKind.DeclareKeyword)))
  );
}

function isLocalTypeOnlyExport(ts: typeof TypeScript, node: TypeScript.Node): boolean {
  return (
    ts.isExportDeclaration(node) &&
    !node.moduleSpecifier &&
    node.exportClause !== undefined &&
    ts.isNamedExports(node.exportClause) &&
    node.exportClause.elements.every((entry) => entry.isTypeOnly)
  );
}

function* policyNodes(
  ts: typeof TypeScript,
  root: TypeScript.Node,
  runtimeOnly = false,
): IterableIterator<TypeScript.Node> {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (
      runtimeOnly &&
      ((ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) ||
        ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.isTypeOnly) ||
        isErasedPolicyDeclaration(ts, node))
    ) {
      continue;
    }
    yield node;
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
}

function isPolicyPropertyName(ts: typeof TypeScript, node: TypeScript.Identifier): boolean {
  const parent = node.parent;
  return (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyAccessExpression(parent)) &&
    parent.name === node
  );
}

function readUnaliasedPolicyConstant(
  ts: typeof TypeScript,
  source: TypeScript.SourceFile,
  binding: TypeScript.Identifier,
): TypeScript.Expression | undefined {
  const declaration = source.statements
    .filter(ts.isVariableStatement)
    .filter((statement) => statement.declarationList.flags & ts.NodeFlags.Const)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === binding.text);
  if (!declaration?.initializer) {
    return undefined;
  }
  // A named export binds the identifier without reading it during module initialization.
  if (!ts.isExportSpecifier(binding.parent) && declaration.end > binding.getStart(source)) {
    return undefined;
  }

  // An object bound by const can still be changed through another use of its binding.
  let references = 0;
  for (const node of policyNodes(ts, source, true)) {
    if (
      ts.isIdentifier(node) &&
      node.text === binding.text &&
      !isPolicyPropertyName(ts, node) &&
      ++references > 2
    ) {
      return undefined;
    }
  }
  return declaration.initializer;
}

function isPolicyPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value.length <= MAX_POLICY_PATH_LENGTH &&
    !value.includes("\0")
  );
}

type PolicyLineage = {
  extends: readonly string[];
  jsonImports?: readonly string[];
  localSideEffects?: readonly string[];
  complete: boolean;
};
type PolicyFormat = "json-file" | "module" | "json-module";
type PolicyModuleMode = PackageModuleType | "syntax";
type PolicyImport = { specifier: string; json: boolean };

function policyImportLineage(
  imports: readonly PolicyImport[],
  complete: boolean,
  localSideEffects: readonly string[],
): PolicyLineage {
  const inherited: string[] = [];
  const jsonImports: string[] = [];
  for (const { specifier, json } of imports) {
    (json ? jsonImports : inherited).push(specifier);
  }
  return { extends: inherited, jsonImports, localSideEffects, complete };
}

function policyImportFormat(
  ts: typeof TypeScript,
  attributes: TypeScript.ImportAttributes | undefined,
): "module" | "json-module" | undefined {
  if (!attributes) {
    return "module";
  }
  if (attributes.token !== ts.SyntaxKind.WithKeyword) {
    return undefined;
  }
  const [attribute] = attributes.elements;
  if (attributes.elements.length === 0) {
    return "module";
  }
  return attributes.elements.length === 1 &&
    attribute?.name.text === "type" &&
    ts.isStringLiteral(attribute.value) &&
    attribute.value.text === "json"
    ? "json-module"
    : undefined;
}

function isLocalPolicySpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("file:") ||
    path.isAbsolute(specifier)
  );
}

function readStaticPolicyImport(
  ts: typeof TypeScript,
  specifier: string,
  attributes: TypeScript.ImportAttributes | undefined,
): PolicyImport | undefined {
  if (!isPolicyPath(specifier) || !isLocalPolicySpecifier(specifier)) {
    return undefined;
  }
  const format = policyImportFormat(ts, attributes);
  return format ? { specifier, json: format === "json-module" } : undefined;
}

function unwrapPolicyExpression(
  ts: typeof TypeScript,
  expression: TypeScript.Expression,
): TypeScript.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

function readCommonJsPolicyExport(
  ts: typeof TypeScript,
  source: TypeScript.SourceFile,
): TypeScript.Expression | undefined {
  const statements = source.statements.filter(
    (statement) =>
      !isErasedPolicyDeclaration(ts, statement) &&
      !ts.isEmptyStatement(statement) &&
      (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)),
  );
  const statement = statements.pop();
  if (
    !statement ||
    !ts.isExpressionStatement(statement) ||
    statements.length > MAX_INHERITED_POLICIES
  ) {
    return undefined;
  }
  const expression = statement.expression;
  if (
    !ts.isBinaryExpression(expression) ||
    expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken
  ) {
    return undefined;
  }
  const target = expression.left;
  if (
    !ts.isPropertyAccessExpression(target) ||
    !ts.isIdentifier(target.expression) ||
    target.expression.text !== "module" ||
    target.name.text !== "exports"
  ) {
    return undefined;
  }
  // Only the exported constant and the constants it directly aliases may precede the assignment.
  let value = unwrapPolicyExpression(ts, expression.right);
  for (const binding of statements.toReversed()) {
    if (
      !ts.isIdentifier(value) ||
      !ts.isVariableStatement(binding) ||
      !(binding.declarationList.flags & ts.NodeFlags.Const) ||
      binding.declarationList.declarations.length !== 1
    ) {
      return undefined;
    }
    const [declaration] = binding.declarationList.declarations;
    if (
      !declaration.initializer ||
      !ts.isIdentifier(declaration.name) ||
      declaration.name.text !== value.text
    ) {
      return undefined;
    }
    value = unwrapPolicyExpression(ts, declaration.initializer);
  }
  return expression.right;
}

function requiresPolicyTransform(ts: typeof TypeScript, node: TypeScript.Node): boolean {
  return (
    ts.isModuleDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isImportEqualsDeclaration(node) ||
    (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent)) ||
    (ts.canHaveDecorators(node) && Boolean(ts.getDecorators(node)?.length))
  );
}

function readTypeScriptPolicyParents(
  filename: string,
  contents: string,
  mode: PolicyModuleMode,
  checkNativeSyntax: boolean,
): PolicyLineage | undefined {
  if (contents.length > MAX_TYPESCRIPT_POLICY_CHARACTERS) {
    return undefined;
  }
  // Read direct imported policy objects without evaluating a configuration module.
  const ts = loadTypeScript("typescript") as typeof TypeScript;
  const isJavaScript = /\.[cm]?js$/u.test(filename);
  if (checkNativeSyntax && !isJavaScript && filename.split(path.sep).includes("node_modules")) {
    return undefined;
  }
  if (checkNativeSyntax && isJavaScript) {
    const { diagnostics } = ts.transpileModule(contents, {
      fileName: filename,
      compilerOptions: { module: ts.ModuleKind.NodeNext, allowJs: true },
      reportDiagnostics: true,
    });
    if (diagnostics?.some(({ category }) => category === ts.DiagnosticCategory.Error)) {
      return undefined;
    }
  }
  const source = ts.createSourceFile(filename, contents, ts.ScriptTarget.Latest, true);
  for (const node of policyNodes(ts, source)) {
    if (node.flags & ts.NodeFlags.ThisNodeHasError) {
      return undefined;
    }
  }
  if (checkNativeSyntax && !isJavaScript && process.features.typescript === "strip") {
    for (const node of policyNodes(ts, source, true)) {
      if (requiresPolicyTransform(ts, node)) {
        return undefined;
      }
    }
  }
  const unwrapConstant = (expression: TypeScript.Expression | undefined) => {
    let value = expression && unwrapPolicyExpression(ts, expression);
    for (let depth = 0; value && ts.isIdentifier(value); depth += 1) {
      if (depth >= MAX_INHERITED_POLICIES) {
        return undefined;
      }
      const initializer = readUnaliasedPolicyConstant(ts, source, value);
      if (!initializer) {
        break;
      }
      value = unwrapPolicyExpression(ts, initializer);
    }
    return value;
  };
  const bindings = new Map<
    string,
    PolicyImport & { name: TypeScript.Identifier; namespace?: true }
  >();
  const localSideEffects: string[] = [];
  const hasOnlyDefaultBindings = (
    entries: readonly (TypeScript.ImportSpecifier | TypeScript.ExportSpecifier)[],
  ) =>
    !checkNativeSyntax ||
    entries.every(
      (entry) => entry.isTypeOnly || (entry.propertyName ?? entry.name).text === "default",
    );
  const defaultBinding = (
    value: TypeScript.Expression | undefined,
  ): TypeScript.Identifier | undefined => {
    if (!value) {
      return undefined;
    }
    if (ts.isIdentifier(value)) {
      const binding = bindings.get(value.text);
      return binding && !binding.namespace ? value : undefined;
    }
    if (!ts.isPropertyAccessExpression(value) && !ts.isElementAccessExpression(value)) {
      return undefined;
    }
    const propertyName = ts.isPropertyAccessExpression(value)
      ? value.name.text
      : ts.isStringLiteralLike(value.argumentExpression)
        ? value.argumentExpression.text
        : undefined;
    if (propertyName !== "default") {
      return undefined;
    }
    const namespace = unwrapConstant(value.expression);
    return namespace && ts.isIdentifier(namespace) && bindings.get(namespace.text)?.namespace
      ? namespace
      : undefined;
  };
  let defineConfig: string | undefined;
  let delegation: { policy: PolicyImport; declaration: TypeScript.ExportDeclaration } | undefined;
  let exportedConfig = mode === "module" ? undefined : readCommonJsPolicyExport(ts, source);
  if (mode === "commonjs" && !exportedConfig) {
    return undefined;
  }
  let defaultExports = exportedConfig ? 1 : 0;
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      defaultExports += 1;
      exportedConfig = statement.expression;
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const entries = statement.exportClause.elements.filter(
        (entry) => !entry.isTypeOnly && entry.name.text === "default",
      );
      defaultExports += entries.length;
      const entry = entries[0];
      if (entry) {
        const name = entry.propertyName ?? entry.name;
        if (!statement.moduleSpecifier && ts.isIdentifier(name)) {
          exportedConfig = name;
        } else if (
          name.text === "default" &&
          statement.moduleSpecifier &&
          ts.isStringLiteral(statement.moduleSpecifier) &&
          hasOnlyDefaultBindings(statement.exportClause.elements)
        ) {
          const policy = readStaticPolicyImport(
            ts,
            statement.moduleSpecifier.text,
            statement.attributes,
          );
          if (policy) {
            delegation = { policy, declaration: statement };
          }
        }
      }
    } else if (
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)
    ) {
      defaultExports += 1;
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const imported = statement.importClause;
    if (imported?.isTypeOnly) {
      continue;
    }
    const specifier = statement.moduleSpecifier.text;
    if (!isPolicyPath(specifier)) {
      return undefined;
    }
    const namedImports =
      imported?.namedBindings && ts.isNamedImports(imported.namedBindings)
        ? imported.namedBindings.elements
        : undefined;
    if (!imported || (!imported.name && namedImports?.every((entry) => entry.isTypeOnly))) {
      if (checkNativeSyntax && isLocalPolicySpecifier(specifier)) {
        if (localSideEffects.length >= MAX_INHERITED_POLICIES) {
          return undefined;
        }
        localSideEffects.push(specifier);
      }
      continue;
    }
    // An inactive edge can verify the preset's default binding and aliases of it.
    const policyImport =
      !namedImports || hasOnlyDefaultBindings(namedImports)
        ? readStaticPolicyImport(ts, specifier, statement.attributes)
        : undefined;
    if (policyImport && imported.name) {
      bindings.set(imported.name.text, { name: imported.name, ...policyImport });
    }
    if (policyImport && imported.namedBindings && ts.isNamespaceImport(imported.namedBindings)) {
      const name = imported.namedBindings.name;
      bindings.set(name.text, { name, namespace: true, ...policyImport });
    }
    if (imported.namedBindings && ts.isNamedImports(imported.namedBindings)) {
      for (const binding of imported.namedBindings.elements) {
        if (binding.isTypeOnly) {
          continue;
        }
        if (
          specifier === "oxlint" &&
          (binding.propertyName ?? binding.name).text === "defineConfig" &&
          policyImportFormat(ts, statement.attributes) === "module"
        ) {
          defineConfig = binding.name.text;
        }
        // The lineage reader inspects only the imported module's default export.
        if (policyImport && (binding.propertyName ?? binding.name).text === "default") {
          bindings.set(binding.name.text, { name: binding.name, ...policyImport });
        }
      }
    }
  }
  if (defaultExports !== 1) {
    return undefined;
  }
  if (delegation) {
    const { policy, declaration } = delegation;
    // Additional runtime statements can change the object before the re-export is read.
    const complete = source.statements.every(
      (statement) =>
        statement === declaration ||
        ts.isEmptyStatement(statement) ||
        isLocalTypeOnlyExport(ts, statement) ||
        isErasedPolicyDeclaration(ts, statement),
    );
    return policyImportLineage(complete ? [policy] : [], complete, localSideEffects);
  }
  const readBindingLineage = (parents: readonly TypeScript.Identifier[], complete: boolean) => {
    // A default import used elsewhere may have been customized by this module.
    const knownUses = new Set([...parents, ...Array.from(bindings.values(), ({ name }) => name)]);
    for (const node of policyNodes(ts, source, true)) {
      if (ts.isIdentifier(node) && !knownUses.has(node) && !isPolicyPropertyName(ts, node)) {
        bindings.delete(node.text);
      }
    }
    const imports: PolicyImport[] = [];
    for (const parent of parents) {
      const binding = bindings.get(parent.text);
      if (!binding) {
        complete = false;
      } else {
        imports.push(binding);
      }
    }
    return policyImportLineage(imports, complete, localSideEffects);
  };
  let config = unwrapConstant(exportedConfig);
  if (
    config &&
    ts.isCallExpression(config) &&
    ts.isIdentifier(config.expression) &&
    config.expression.text === defineConfig &&
    config.arguments.length === 1
  ) {
    config = unwrapConstant(config.arguments[0]);
  }
  const preset = defaultBinding(config);
  if (preset) {
    return readBindingLineage([preset], true);
  }
  if (!config || !ts.isObjectLiteralExpression(config)) {
    return undefined;
  }
  let remainingProperties = MAX_INHERITED_POLICIES * 4;
  // An unknown write may replace extends; an absent write leaves the previous value intact.
  const findExtends = (
    object: TypeScript.ObjectLiteralExpression,
    depth: number,
  ): TypeScript.Expression | false | undefined => {
    if (depth >= MAX_INHERITED_POLICIES) {
      return false;
    }
    for (const property of object.properties.toReversed()) {
      if (--remainingProperties < 0) {
        return false;
      }
      if (ts.isSpreadAssignment(property)) {
        const spread = unwrapConstant(property.expression);
        if (!spread || !ts.isObjectLiteralExpression(spread)) {
          return false;
        }
        const inherited = findExtends(spread, depth + 1);
        if (inherited !== undefined) {
          return inherited;
        }
        continue;
      }
      const computed = ts.isComputedPropertyName(property.name);
      const name = computed ? unwrapPolicyExpression(ts, property.name.expression) : property.name;
      if (!name || (computed && !ts.isStringLiteralLike(name) && !ts.isNumericLiteral(name))) {
        return false;
      }
      if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "extends") {
        if (ts.isPropertyAssignment(property)) {
          return property.initializer;
        }
        return ts.isShorthandPropertyAssignment(property) ? property.name : false;
      }
    }
    return undefined;
  };
  const parents = findExtends(config, 0);
  if (!parents) {
    return { extends: [], localSideEffects, complete: parents === undefined };
  }
  const parentBindings: TypeScript.Identifier[] = [];
  let remainingElements = MAX_INHERITED_POLICIES * 4;
  let complete = true;
  let shadowsUndefined: boolean | undefined;
  const isAbsentExtends = (expression: TypeScript.Expression | undefined) => {
    if (!expression || !ts.isIdentifier(expression) || expression.text !== "undefined") {
      return false;
    }
    if (shadowsUndefined === undefined) {
      shadowsUndefined = false;
      for (const node of policyNodes(ts, source, true)) {
        if (
          ts.isIdentifier(node) &&
          node.text === "undefined" &&
          "name" in node.parent &&
          node.parent.name === node &&
          !isPolicyPropertyName(ts, node)
        ) {
          shadowsUndefined = true;
          break;
        }
      }
    }
    return !shadowsUndefined;
  };
  const readParents = (expression: TypeScript.Expression, depth: number, optional = true): void => {
    const list = unwrapConstant(expression);
    if (optional && isAbsentExtends(list)) {
      return;
    }
    if (!list || !ts.isArrayLiteralExpression(list) || depth >= MAX_INHERITED_POLICIES) {
      complete = false;
      return;
    }
    for (const element of list.elements) {
      if (--remainingElements < 0) {
        complete = false;
        return;
      }
      const parent = unwrapConstant(element);
      const binding = defaultBinding(parent);
      if (parent && ts.isSpreadElement(parent)) {
        readParents(parent.expression, depth + 1, false);
      } else if (binding) {
        parentBindings.push(binding);
      } else if (parent && ts.isObjectLiteralExpression(parent)) {
        const inlineParents = findExtends(parent, depth + 1);
        if (inlineParents) {
          readParents(inlineParents, depth + 1);
        } else if (inlineParents === false) {
          complete = false;
        }
      } else {
        complete = false;
      }
    }
  };
  readParents(parents, 0);
  if (remainingElements < 0 || parentBindings.length === 0) {
    return { extends: [], localSideEffects, complete };
  }
  return readBindingLineage(parentBindings, complete);
}

function isModulePolicyFile(filename: string): boolean {
  const extension = path.extname(filename);
  return [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].includes(extension);
}

function getPolicyModuleMode(
  filename: string,
  checkoutBoundary?: string,
): PolicyModuleMode | undefined {
  const extension = path.extname(filename);
  if (extension === ".mjs" || extension === ".mts") {
    return "module";
  }
  if (extension === ".cjs" || extension === ".cts") {
    return "commonjs";
  }
  if (extension !== ".js" && extension !== ".ts") {
    return undefined;
  }
  for (let directory = path.dirname(filename); ; directory = path.dirname(directory)) {
    if (path.basename(directory) === "node_modules") {
      return "syntax";
    }
    if (existsSync(path.join(directory, "package.json"))) {
      if (checkoutBoundary && isOutsideWorkspace(path.relative(checkoutBoundary, directory))) {
        return undefined;
      }
      const manifest = readPackageManifest(directory, NPM_PACKAGE_MANIFESTS);
      return manifest && (manifest.moduleType ?? "syntax");
    }
    if (directory === path.dirname(directory)) {
      return "syntax";
    }
  }
}

function isPolicyObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasCompleteJsonModuleLineage(config: Record<string, unknown>): boolean {
  const objects = [config];
  for (const object of objects) {
    const parents = "extends" in object ? object.extends : [];
    if (
      !Array.isArray(parents) ||
      objects.length + parents.length > MAX_INHERITED_POLICIES ||
      !parents.every(isPolicyObject)
    ) {
      return false;
    }
    objects.push(...parents);
  }
  return true;
}

function normalizeOxlintJsonComments(contents: string): string {
  if (!contents.includes("#") && !contents.includes("/*")) {
    return contents;
  }
  let result = "";
  let start = 0;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents[index];
    const next = contents[index + 1];
    if (character === '"') {
      for (index += 1; index < contents.length && contents[index] !== '"'; index += 1) {
        if (contents[index] === "\\") {
          index += 1;
        }
      }
    } else if (character === "/" && next === "*") {
      const end = contents.indexOf("*/", index + 2);
      if (end < 0) {
        // Oxlint blanks the remainder even when a block comment reaches EOF.
        return result + contents.slice(start, index);
      }
      index = end + 1;
    } else if (character === "#" || (character === "/" && next === "/")) {
      if (character === "#") {
        result += contents.slice(start, index) + "//";
        start = index + 1;
      }
      index = contents.indexOf("\n", index + 1);
      if (index < 0) {
        break;
      }
    }
  }
  return result + contents.slice(start);
}

function readPolicyLineage(
  filename: string,
  policyFile: string,
  format: PolicyFormat,
  mode: PolicyModuleMode | undefined,
  checkNativeSyntax: boolean,
): PolicyLineage | undefined {
  const extension = path.extname(policyFile);
  if ((format === "module" && !mode) || (format === "json-module" && extension !== ".json")) {
    return undefined;
  }
  return readWorkspaceMetadata(
    policyFile,
    (contents, hasByteOrderMark) => {
      if (mode) {
        return readTypeScriptPolicyParents(filename, contents, mode, checkNativeSyntax);
      }
      if (format === "json-file" && hasByteOrderMark) {
        return undefined;
      }
      const config: unknown = JSON.parse(
        format === "json-module"
          ? contents
          : stripJsonComments(normalizeOxlintJsonComments(contents), { trailingCommas: true }),
      );
      if (!isPolicyObject(config)) {
        return undefined;
      }
      if (format === "json-module") {
        // A JSON import is an object preset. Its extends entries cannot name configuration files.
        return { extends: [], complete: hasCompleteJsonModuleLineage(config) };
      }
      const parents = "extends" in config ? config.extends : [];
      if (
        !Array.isArray(parents) ||
        parents.length > MAX_INHERITED_POLICIES ||
        !parents.every((parent): parent is string => isPolicyPath(parent) && parent.includes("."))
      ) {
        return undefined;
      }
      return { extends: parents, complete: true };
    },
    `policy:${format}:${mode ?? "none"}:${checkNativeSyntax}:${filename}`,
  );
}

function defaultPolicyFile(directory: string, selected = false): string | undefined {
  const readStats = selected ? statSync : lstatSync;
  const configs = CONFIG_FILENAMES.filter((name) =>
    hasRegularWorkspaceEntry(directory, [name], readStats),
  );
  return configs.length === 1 ? path.join(directory, configs[0]) : undefined;
}

function resolvePhysicalPath(filename: string): string | undefined {
  try {
    return realpathSync.native(filename);
  } catch (error) {
    if (isUnavailableFilesystemEvidence(error)) {
      return undefined;
    }
    throw error;
  }
}

function resolveTypeScriptPolicyImport(importer: string, specifier: string): string | undefined {
  try {
    const filename = fileURLToPath(new URL(specifier, pathToFileURL(importer)));
    return isPolicyPath(filename) ? filename : undefined;
  } catch (error) {
    if (error instanceof TypeError || error instanceof URIError) {
      return undefined;
    }
    throw error;
  }
}

function policyDirectories(
  selectedPolicy: string | undefined,
  checkoutBoundary?: string,
  activePolicyPath?: string,
): ReadonlySet<string> {
  const directories = new Set<string>();
  const physicalBoundary = checkoutBoundary && resolvePhysicalPath(checkoutBoundary);
  if (!selectedPolicy || (checkoutBoundary && !physicalBoundary)) {
    return directories;
  }
  const activePolicyFile = activePolicyPath && resolvePhysicalPath(activePolicyPath);
  const visited = new Map<string, string | null>();
  const activeFiles = new Set<string>();
  const visitPolicy = (filename: string, format: PolicyFormat): boolean => {
    const key = `${format}:${filename}`;
    const cached = visited.get(key);
    if (cached !== undefined) {
      return cached !== null && !activeFiles.has(cached);
    }
    if (visited.size >= MAX_INHERITED_POLICIES) {
      return false;
    }
    visited.set(key, null);
    if (checkoutBoundary && isOutsideWorkspace(path.relative(checkoutBoundary, filename))) {
      return false;
    }
    const physicalFile = resolvePhysicalPath(filename);
    if (
      !physicalFile ||
      activeFiles.has(physicalFile) ||
      (physicalBoundary && isOutsideWorkspace(path.relative(physicalBoundary, physicalFile)))
    ) {
      return false;
    }

    const parent = path.dirname(filename);
    // An inactive ancestry link can identify the policy currently selected by Oxlint.
    const policyFile =
      checkoutBoundary && physicalFile !== activePolicyFile ? filename : physicalFile;
    const mode =
      format === "module" ? getPolicyModuleMode(physicalFile, physicalBoundary) : undefined;
    const parseFilename = format === "module" ? physicalFile : filename;
    const checkNativeSyntax = Boolean(checkoutBoundary && format === "module");
    const lineage = readPolicyLineage(parseFilename, policyFile, format, mode, checkNativeSyntax);
    if (checkoutBoundary && !lineage?.complete) {
      return false;
    }
    // Check direct local dependencies without reading or evaluating their contents.
    if (
      physicalBoundary &&
      lineage?.localSideEffects?.some((specifier) => {
        const imported = resolveTypeScriptPolicyImport(physicalFile, specifier);
        const physicalImport =
          imported && !isOutsideWorkspace(path.relative(physicalBoundary, imported))
            ? resolvePhysicalPath(imported)
            : undefined;
        return (
          !physicalImport ||
          isOutsideWorkspace(path.relative(physicalBoundary, physicalImport)) ||
          !hasRegularWorkspaceEntry(path.dirname(physicalImport), [path.basename(physicalImport)])
        );
      })
    ) {
      return false;
    }
    if (
      !lineage &&
      (filename !== selectedPolicy ||
        !hasRegularWorkspaceEntry(path.dirname(policyFile), [path.basename(policyFile)]))
    ) {
      return false;
    }

    activeFiles.add(physicalFile);
    let complete = true;
    const parents: { specifier: string; format: PolicyFormat }[] = (lineage?.extends ?? []).map(
      (specifier) => ({ specifier, format: format === "module" ? "module" : "json-file" }),
    );
    for (const specifier of lineage?.jsonImports ?? []) {
      parents.push({ specifier, format: "json-module" });
    }
    for (const parentPolicy of parents) {
      const { specifier, format: nextFormat } = parentPolicy;
      // JSON is opened by Oxlint with parent components intact; TS imports use Node resolution.
      const inherited =
        format === "module"
          ? resolveTypeScriptPolicyImport(physicalFile, specifier)
          : path.isAbsolute(specifier)
            ? specifier
            : `${parent}${path.sep}${specifier}`;
      if ((!inherited || !visitPolicy(inherited, nextFormat)) && checkoutBoundary) {
        complete = false;
        break;
      }
    }
    activeFiles.delete(physicalFile);
    if (complete) {
      const directory =
        format !== "json-file" && filename !== selectedPolicy
          ? path.dirname(physicalFile)
          : parent.split(path.sep).includes("..")
            ? resolvePhysicalPath(parent)
            : path.normalize(parent);
      if (directory) {
        directories.add(directory);
      }
    }
    if (complete) {
      visited.set(key, physicalFile);
    }
    return complete;
  };
  const rootFormat = isModulePolicyFile(selectedPolicy) ? "module" : "json-file";
  if (!visitPolicy(selectedPolicy, rootFormat) && checkoutBoundary) {
    directories.clear();
  }
  return directories;
}

function createProjectPolicyLookup(
  explicitPolicy: string | undefined,
  invocationPolicyDirectory: string | undefined,
) {
  let inheritedDirectories: ReadonlySet<string> | undefined;
  return (directory: string): boolean => {
    if (
      !explicitPolicy &&
      (directory === invocationPolicyDirectory ||
        (!disableNestedConfig && hasDefaultOxlintConfig(directory)))
    ) {
      return true;
    }
    inheritedDirectories ??= policyDirectories(
      explicitPolicy ??
        (invocationPolicyDirectory && defaultPolicyFile(invocationPolicyDirectory, true)),
    );
    return inheritedDirectories.has(directory);
  };
}

function getSourceProjectLayout(
  directory: string,
  filename: string,
): "direct" | "nested" | "project" | undefined {
  const manifest = readPackageManifest(directory);
  if (!manifest) {
    return undefined;
  }
  if (hasOwnPackageLock(directory)) {
    return "project";
  }
  if (!manifest.named) {
    return undefined;
  }
  if (hasGroupedLibraryCollections(directory)) {
    return "project";
  }
  if (hasLibraryPackage(path.join(directory, "libs"))) {
    return "direct";
  }
  return getLibPathParts(directory, filename) ? "nested" : undefined;
}

function isSeparateSourceProject(
  directory: string,
  filename: string,
  ownsProjectBoundary = false,
): boolean {
  const parent = path.dirname(directory);
  if (path.basename(parent) !== "libs") {
    return true;
  }
  const enclosingProject = path.dirname(parent);
  const enclosingProjectIsNamed =
    hasWorkspaceMarker(enclosingProject) ||
    hasDefaultOxlintConfig(enclosingProject) ||
    isNamedPackage(enclosingProject);
  // A named member of an existing collection can have private libraries of its own.
  if (
    hasLibraryPackage(parent, {
      excludedDomain: path.basename(directory),
      namedOnly: !enclosingProjectIsNamed,
    }) !== false
  ) {
    return false;
  }
  return (
    ownsProjectBoundary || getLibPathParts(directory, filename) !== null || !enclosingProjectIsNamed
  );
}

function isInsideEstablishedLibrary(workspaceRoot: string, directory: string): boolean {
  const nestedPath = getLibPathParts(workspaceRoot, directory)?.[1];
  if (!nestedPath) {
    return false;
  }
  const enclosingDomain = path.resolve(directory, ...nestedPath.split("/").map(() => ".."));
  const [first, second] = nestedPath.split("/", 2);
  const layer = first === "src" ? second : first;
  const layerRoot = first === "src" ? path.join(enclosingDomain, first) : enclosingDomain;
  return (
    isNamedPackage(enclosingDomain) ||
    (hasLibraryLayout(enclosingDomain) &&
      hasLibraryPackage(path.dirname(enclosingDomain), {
        excludedDomain: path.basename(enclosingDomain),
      }) !== false) ||
    (layer !== undefined &&
      DIRECT_LIBRARY_LAYERS.includes(layer) &&
      isNamedPackage(path.join(layerRoot, layer)) &&
      hasSiblingLibraryLayer(layerRoot, layer))
  );
}

function resolveGitWorkspace(
  checkoutRoot: string,
  sourceProject: string | undefined,
  filename: string,
  usesProjectPolicy: (directory: string) => boolean,
  explicitPolicy: string | undefined,
  invocationPolicyDirectory: string | undefined,
): string {
  if (!sourceProject || isInsideEstablishedLibrary(checkoutRoot, sourceProject)) {
    return checkoutRoot;
  }
  const library = getLibPathParts(checkoutRoot, sourceProject);
  if (!library) {
    return hasLockedLibraryScope(sourceProject, filename) ? sourceProject : checkoutRoot;
  }
  let ownsGroupedScope = false;
  if (hasGroupedLibraryCollections(sourceProject)) {
    // A library-local config can override rules without changing the checkout's boundary.
    const selectedDirectory = explicitPolicy
      ? path.dirname(explicitPolicy)
      : invocationPolicyDirectory;
    const usesPolicyOutsideLibrary =
      selectedDirectory &&
      (explicitPolicy || disableNestedConfig) &&
      !isWithinLibraryTree(checkoutRoot, selectedDirectory);
    const checkoutPolicy = usesPolicyOutsideLibrary
      ? undefined
      : defaultPolicyFile(checkoutRoot, selectedDirectory === checkoutRoot);
    ownsGroupedScope = checkoutPolicy
      ? policyDirectories(
          checkoutPolicy,
          selectedDirectory === checkoutRoot ? undefined : checkoutRoot,
          explicitPolicy,
        ).has(sourceProject)
      : usesProjectPolicy(sourceProject);
  }
  if (library[1] || hasLockedLibraryScope(sourceProject, filename) || ownsGroupedScope) {
    return sourceProject;
  }
  // An ordinary library can keep its own source beside a private collection.
  const hasDirectLayers = DIRECT_LIBRARY_LAYERS.some(
    (layer) =>
      hasLibraryLayoutDirectory(sourceProject, layer) &&
      hasSiblingLibraryLayer(sourceProject, layer),
  );
  const canBeSourceExport =
    !hasDirectLayers &&
    !existsSync(path.join(sourceProject, "src")) &&
    getLibPathParts(sourceProject, filename);
  return canBeSourceExport ? sourceProject : checkoutRoot;
}

type DeclaredWorkspace = { directory: string; declaration: WorkspaceDeclaration };

function isIncludedLibraryLayer(
  directory: string,
  workspace: DeclaredWorkspace,
  boundary = workspace.directory,
): boolean {
  const relative = path.relative(boundary, directory);
  if (isOutsideWorkspace(relative)) {
    return false;
  }
  const segments = relative.split(path.sep);
  const outerCollection = segments.indexOf("libs");
  let collection = outerCollection;
  // Consume the domain name with each collection, including domains named "libs".
  for (
    let nested = segments.indexOf("libs", collection + 2);
    nested >= 0;
    nested = segments.indexOf("libs", nested + 2)
  ) {
    collection = nested;
  }
  if (collection < 0 || collection + 2 >= segments.length) {
    return false;
  }
  const libraryPath = segments.slice(collection + 2).join("/");
  const layer = libraryPath.replace(/^src\/|\/src$/gu, "");
  if (libraryPath !== "src" && !DIRECT_LIBRARY_LAYERS.includes(layer)) {
    return false;
  }
  const library = path.join(boundary, ...segments.slice(0, collection + 2));
  // A nested collection must supply its own membership evidence.
  const membershipBoundary = collection === outerCollection ? boundary : path.dirname(library);
  const parent = path.dirname(directory);
  return (
    isWorkspaceMember(workspace.directory, library, workspace.declaration, membershipBoundary) ||
    (parent !== library &&
      isWorkspaceMember(workspace.directory, parent, workspace.declaration, membershipBoundary))
  );
}

function canClaimSource(
  directory: string,
  filename: string,
  enclosingRoot: string | undefined,
): boolean {
  if (!enclosingRoot || directory === enclosingRoot) {
    return true;
  }
  if (isInsideEstablishedLibrary(enclosingRoot, directory)) {
    return false;
  }
  if (getLibPathParts(directory, filename)) {
    return true;
  }
  const library = getLibPathParts(enclosingRoot, directory);
  // Peer libraries establish the outer collection even when this domain has no manifest.
  return (
    !library ||
    library[1] !== "" ||
    hasLibraryPackage(path.dirname(directory), { excludedDomain: path.basename(directory) }) ===
      false
  );
}

function resolveDeclaredWorkspace(
  declarations: readonly DeclaredWorkspace[],
  sourceProjects: readonly string[],
  filename: string,
  enclosingRoot: string | undefined,
  usesProjectPolicy: (directory: string) => boolean,
): string | undefined {
  if (declarations.length === 0) {
    return undefined;
  }
  const sourceDirectory = path.dirname(filename);
  const workspaceChain = declarations.toReversed();
  let applicableWorkspaces = workspaceChain;
  const findExcludingWorkspace = (directory: string): DeclaredWorkspace | undefined => {
    for (const workspace of applicableWorkspaces) {
      // Both sets of directories were collected from the same source ancestor chain.
      if (workspace.directory.length >= directory.length) {
        continue;
      }
      const membership = workspacePathMembership(
        workspace.directory,
        directory,
        workspace.declaration,
      );
      if (membership !== undefined) {
        return membership ? undefined : workspace;
      }
    }
    return undefined;
  };
  const hasHostMember = (directory: string, excludedBy: DeclaredWorkspace | undefined): boolean =>
    applicableWorkspaces.some((host) => {
      if (
        host.directory.length >= directory.length ||
        (excludedBy && host.directory.length > excludedBy.directory.length)
      ) {
        return false;
      }
      // An exact root exclusion does not exclude actual packages beneath that root.
      return (
        isWorkspaceMember(host.directory, sourceDirectory, host.declaration, directory) ||
        (!excludedBy && isWorkspaceMember(host.directory, directory, host.declaration))
      );
    });
  // Resolve host membership first. An independently locked workspace starts a new inner scope.
  const declaredRoots = new Set(declarations.map(({ directory }) => directory));
  let lockedDeclaration: DeclaredWorkspace | undefined;
  for (const [index, workspace] of workspaceChain.entries()) {
    if (!hasOwnPackageLock(workspace.directory)) {
      continue;
    }
    if (hasHostMember(workspace.directory, findExcludingWorkspace(workspace.directory))) {
      continue;
    }
    lockedDeclaration = workspace;
    applicableWorkspaces = workspaceChain.slice(index);
  }
  const lockedRoot = Array.from(new Set([...sourceProjects, ...declaredRoots]))
    .sort((first, second) => second.length - first.length)
    .find((directory) => {
      if (directory === lockedDeclaration?.directory) {
        // An installed host still defers to the membership of an unmatched or excluded project.
        return directory !== workspaceChain[0].directory;
      }
      if (declaredRoots.has(directory) || !hasOwnPackageLock(directory)) {
        return false;
      }
      const excludedBy = findExcludingWorkspace(directory);
      // A lock in a conventional layer does not split an included library.
      return (
        excludedBy !== undefined &&
        !hasHostMember(directory, excludedBy) &&
        !applicableWorkspaces.some(
          (workspace) =>
            workspace.directory.length < directory.length &&
            isIncludedLibraryLayer(directory, workspace),
        )
      );
    });
  if (lockedRoot) {
    return lockedRoot;
  }

  // The enclosing workspace's actual member takes precedence over private declarations.
  const owner = declarations.findLast(({ directory, declaration }) => {
    const named = isNamedPackage(directory);
    const excludedBy = named ? findExcludingWorkspace(directory) : undefined;
    if (excludedBy && isIncludedLibraryLayer(directory, excludedBy)) {
      return false;
    }
    const hasExcludedRoot =
      excludedBy &&
      declaration.packageManager === "pnpm" &&
      !isInsideEstablishedLibrary(excludedBy.directory, directory);
    const [sourceArea] = path.relative(directory, filename).split(path.sep, 1);
    const library = getLibPathParts(directory, filename);
    const ownsNamedWorkspace =
      named && (!enclosingRoot || !isInsideEstablishedLibrary(enclosingRoot, directory));
    const ownsRootPackage = ownsNamedWorkspace && library === null && usesProjectPolicy(directory);
    const ownsNamedLayout =
      ownsNamedWorkspace && (library !== null || !LIBRARY_LAYOUT_DIRECTORIES.includes(sourceArea));
    return (
      (excludedBy !== undefined ||
        ownsNamedLayout ||
        ownsRootPackage ||
        canClaimSource(directory, filename, enclosingRoot)) &&
      (hasExcludedRoot ||
        ownsRootPackage ||
        isWorkspaceMember(directory, sourceDirectory, declaration))
    );
  });
  if (owner) {
    return owner.directory;
  }

  const enclosing = declarations.findLast(({ directory, declaration }) => {
    if (directory === enclosingRoot) {
      return true;
    }
    if (!canClaimSource(directory, filename, enclosingRoot)) {
      return false;
    }
    const enclosingLibrary = enclosingRoot && getLibPathParts(enclosingRoot, directory);
    const manifest = readPackageManifest(directory);
    if (
      enclosingRoot &&
      enclosingLibrary?.[1] &&
      ((!manifest && !hasOwnPackageLock(directory)) ||
        isInsideEstablishedLibrary(enclosingRoot, directory))
    ) {
      return false;
    }
    return (
      declaration.packageManager === "pnpm" ||
      getLibPathParts(directory, filename) !== null ||
      manifest?.named ||
      hasOwnPackageLock(directory) ||
      (manifest !== undefined &&
        declaration.patterns.some(
          (pattern) =>
            !pattern.startsWith("!") && path.posix.normalize(pattern.replace(/\/+$/, "")) !== ".",
        ))
    );
  });
  if (!enclosing) {
    return lockedDeclaration?.directory;
  }
  const { directory, declaration } = enclosing;

  return (
    sourceProjects.findLast((project) => {
      if (
        project === directory ||
        isOutsideWorkspace(path.relative(directory, project)) ||
        isWorkspaceMember(directory, project, declaration)
      ) {
        return false;
      }
      const insideLibrary = isInsideEstablishedLibrary(directory, project);
      const isolatedCollection =
        getLibPathParts(project, filename) !== null &&
        !insideLibrary &&
        !existsSync(path.join(project, "src"));
      if (workspacePathMembership(directory, project, declaration) === false) {
        const nestedArchive = getLibPathParts(directory, project)?.[1].startsWith("libs/");
        return (
          isolatedCollection ||
          ((!insideLibrary || nestedArchive) &&
            (hasOwnPackageLock(project) || usesProjectPolicy(project)))
        );
      }
      return isolatedCollection && isSeparateSourceProject(project, filename);
    }) ?? directory
  );
}

export function findWorkspaceRoot(filename: string, cwd: string): string {
  const explicitPolicy = cliConfigPath ? path.resolve(cwd, cliConfigPath) : undefined;
  const invocationPolicyDirectory = explicitPolicy ? undefined : findInvocationPolicyDirectory(cwd);
  const nestedConfigsDisabled = Boolean(explicitPolicy) || disableNestedConfig;
  const explicitConfigDirectory = explicitPolicy && path.dirname(explicitPolicy);
  const usesProjectPolicy = createProjectPolicyLookup(explicitPolicy, invocationPolicyDirectory);
  const configDirectory =
    explicitConfigDirectory && !isOutsideWorkspace(path.relative(explicitConfigDirectory, filename))
      ? explicitConfigDirectory
      : undefined;
  let discoveredRoot: string | undefined;
  let inferredProject: string | undefined;
  const declarations: DeclaredWorkspace[] = [];
  const sourceProjects: string[] = [];

  const sourceDirectory = path.dirname(filename);
  let directory = sourceDirectory;
  while (directory !== path.dirname(directory)) {
    // A declared workspace retains ownership of its libraries and their private collections.
    const declaration = readWorkspaceDeclaration(directory);
    if (declaration) {
      declarations.push({ directory, declaration });
    }
    if (existsSync(path.join(directory, ".git"))) {
      return (
        resolveDeclaredWorkspace(
          declarations,
          sourceProjects,
          filename,
          directory,
          usesProjectPolicy,
        ) ??
        resolveGitWorkspace(
          directory,
          inferredProject,
          filename,
          usesProjectPolicy,
          explicitPolicy,
          invocationPolicyDirectory,
        )
      );
    }
    const projectLayout = getSourceProjectLayout(directory, filename);
    if (projectLayout) {
      sourceProjects.push(directory);
      const ownsProjectBoundary = projectLayout === "project";
      const ownsLockedCollection =
        ownsProjectBoundary && hasLockedLibraryScope(directory, filename);
      if (
        (!inferredProject || !hasOwnPackageLock(inferredProject)) &&
        (ownsProjectBoundary ||
          (!inferredProject &&
            (projectLayout === "direct" || hasOwnLibraryCollection(directory, filename)))) &&
        (ownsLockedCollection || isSeparateSourceProject(directory, filename, ownsProjectBoundary))
      ) {
        inferredProject = directory;
      }
    }
    if (
      (directory === invocationPolicyDirectory || hasDefaultOxlintConfig(directory)) &&
      (!nestedConfigsDisabled ||
        (!cliConfigPath && !isOutsideWorkspace(path.relative(directory, cwd))) ||
        directory === configDirectory ||
        isNamedPackage(directory) ||
        hasLibraryPackage(path.join(directory, "libs")))
    ) {
      // A config inside a library can change its policy without changing the library boundary.
      const isNestedLibraryConfig =
        discoveredRoot && isWithinLibraryTree(directory, discoveredRoot);
      if (
        !discoveredRoot ||
        (isNestedLibraryConfig && !hasOwnLibraryCollection(discoveredRoot, filename)) ||
        (!isNestedLibraryConfig &&
          (isNamedPackage(directory) || hasLibraryPackage(path.join(directory, "libs"))))
      ) {
        discoveredRoot = directory;
      }
    }
    directory = path.dirname(directory);
  }
  const declaredRoot = resolveDeclaredWorkspace(
    declarations,
    sourceProjects,
    filename,
    discoveredRoot,
    usesProjectPolicy,
  );
  if (declaredRoot) {
    return declaredRoot;
  }
  // A selected policy inside a library may override its rules without redefining its scope.
  const policyInsideLibrary =
    discoveredRoot &&
    configDirectory &&
    getLibPathParts(discoveredRoot, configDirectory)?.[1] &&
    !getLibPathParts(configDirectory, filename);
  const inheritedCheckoutPolicy =
    discoveredRoot &&
    configDirectory &&
    path.basename(discoveredRoot) === "libs" &&
    isOutsideWorkspace(path.relative(discoveredRoot, configDirectory)) &&
    hasLibraryPackage(path.join(discoveredRoot, "libs")) &&
    usesProjectPolicy(discoveredRoot);
  const configuredRoot =
    policyInsideLibrary || inheritedCheckoutPolicy
      ? discoveredRoot
      : (configDirectory ?? discoveredRoot);
  const sourceProject = configuredRoot
    ? inferredProject
    : (sourceProjects.findLast(
        (project) =>
          hasOwnLibraryCollection(project, filename) && isSeparateSourceProject(project, filename),
      ) ?? inferredProject);
  if (sourceProject) {
    if (
      configuredRoot &&
      hasOwnPackageLock(sourceProject) &&
      isInsideEstablishedLibrary(configuredRoot, sourceProject)
    ) {
      return configuredRoot;
    }
    const commonWorkspace =
      findSharedAppWorkspace(sourceProject) ??
      (getLibPathParts(sourceProject, filename) && !hasWorkspaceMarker(sourceProject)
        ? findInheritedLibraryWorkspace(configuredRoot, sourceProject, usesProjectPolicy)
        : undefined);
    if (commonWorkspace) {
      return commonWorkspace;
    }
    if (
      configuredRoot &&
      !hasOwnPackageLock(sourceProject) &&
      ownsConfiguredLibraryWorkspace(configuredRoot, sourceProject) &&
      (isNamedPackage(configuredRoot) ||
        ((configuredRoot === configDirectory || hasDefaultOxlintConfig(configuredRoot)) &&
          !hasDefaultOxlintConfig(sourceProject)) ||
        (nestedConfigsDisabled &&
          configDirectory === configuredRoot &&
          (path.dirname(sourceProject) !== configuredRoot ||
            hasDefaultOxlintConfig(configuredRoot) ||
            !hasDefaultOxlintConfig(sourceProject))))
    ) {
      return configuredRoot;
    }
    return sourceProject;
  }
  const inferenceRoot = configuredRoot ?? (explicitPolicy ? cwd : invocationPolicyDirectory);
  return inferenceRoot
    ? resolveUnmarkedWorkspace(
        inferenceRoot,
        filename,
        configuredRoot !== undefined,
        usesProjectPolicy,
      )
    : cwd;
}

export function getLibPathParts(
  workspaceRoot: string,
  filename: string,
): readonly [domain: string, rest: string] | null {
  const relativePath = path.relative(workspaceRoot, filename);
  if (isOutsideWorkspace(relativePath)) {
    return null;
  }

  const match = relativePath
    .split(path.sep)
    .join("/")
    .match(/(?:^|\/)libs\/([^/]+)(?:\/(.*))?$/);
  return match ? [match[1], match[2] ?? ""] : null;
}

export const isDatasourcePath = (pathRest: string): boolean =>
  pathRest.split("/").includes("datasource");
