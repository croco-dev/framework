import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { findWorkspaceRoot } from "../rules/libraryPath.ts";

const pluginPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const OXLINT_TIMEOUT_MS = 30_000;
const backslashArchive = String.raw`libs/outer/archive\one\two\three`;
const oxlintPath = fileURLToPath(
  new URL("../../../../node_modules/oxlint/bin/oxlint", import.meta.url),
);

it.each([
  {
    case: "an adjacent package cannot claim a checkout with its own lint policy",
    checkout: "libs/project",
    source: "libs/orders/src/index.ts",
    imported: "../../billing/src/index",
    files: [
      "package.json",
      "libs/billing/src/index.ts",
      "../peer/package.json",
      "../peer/src/index.ts",
    ],
    policyPackage: ".",
    defaultPolicy: true,
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "checkout named src with a sibling policy",
    checkout: "libs/worktrees/src",
    source: "libs/orders/src/ui/entry.ts",
    imported: "../../../payments/src/payment",
    files: ["libs/payments/src/payment.ts"],
    nestedCwd: "libs/orders/src/ui",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a linked default policy retains the checkout library boundary",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts"],
    linkedDefaultPolicy: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a peer named libs does not change a configured collection's scope",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
      "libs/libs/package.json",
      "libs/libs/src/index.ts",
    ],
    policyPackage: "libs",
    nestedCwd: "libs",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a regular file named libs cannot claim a configured collection",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/libs", "libs/payments/src/datasource/repository.ts"],
    policyPackage: "libs",
    nestedCwd: "libs",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "library root entrypoint",
    checkout: "libs/project",
    source: "libs/orders/index.ts",
    imported: "../payments",
    files: ["libs/orders/src/example.ts", "libs/payments/src/example.ts", "libs/payments/index.ts"],
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "flat library packages with root entrypoints",
    checkout: "libs/project",
    source: "libs/orders/index.ts",
    imported: "../payments/index.ts",
    files: ["libs/payments/index.ts"],
    nestedCwd: "libs/orders",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "shared and datasource exceptions apply beneath an outer libs directory",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/datasource/index.ts",
    imported: "../../../shared/src/format",
    additionalImport: [
      "../../../billing/src/datasource/repository",
      "../../../billing/src/service/payment",
    ],
    files: [
      "libs/shared/src/format.ts",
      "libs/billing/src/datasource/repository.ts",
      "libs/billing/src/service/payment.ts",
    ],
    projectGit: true,
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    diagnosticLine: 3,
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a deep private source collection",
    checkout: "libs/project",
    source: "libs/orders/src/internal/libs/format/src/index.ts",
    imported: "../../../../../../payments/src/payment",
    files: ["libs/payments/src/payment.ts"],
    nestedCwd: "libs/orders/src/internal/libs/format/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "private modules of a single declared workspace package",
    checkout: "libs/project",
    source: "libs/orders/src/service/internal/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    additionalImport: "./datasource/repo",
    workspacePatterns: ["libs/*"],
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/internal/libs/format/src/datasource/repo.ts",
      "libs/orders/src/service/internal/libs/theme/src/index.ts",
    ],
    nestedCwd: "libs/orders",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a declared library with its own policy and private collection",
    checkout: "libs/project",
    source: "libs/orders/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    workspacePatterns: ["libs/*"],
    files: ["libs/orders/package.json", "libs/orders/libs/theme/src/index.ts"],
    nestedCwd: "libs/orders/libs",
    policyPackage: "libs/orders",
    ruleNames: [],
  },
  {
    case: "private modules of a standalone library package",
    checkout: "libs/project",
    source: "libs/orders/src/service/internal/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    additionalImport: "./datasource/repo",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/internal/libs/format/src/datasource/repo.ts",
      "libs/orders/src/service/internal/libs/theme/src/index.ts",
    ],
    nestedCwd: "libs/orders/src/service/internal",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "library package tests outside src",
    checkout: "libs/project",
    source: "libs/orders/test/service/index.ts",
    imported: "../../../payments/src/index",
    additionalImport: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "libs/orders/test/datasource/repository.ts",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
    ],
    nestedCwd: "libs/orders/test",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "tests outside src in domains without package manifests",
    checkout: "libs/project",
    source: "libs/orders/test/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "libs/orders/src/index.ts",
      "libs/payments/src/datasource/repository.ts",
    ],
    nestedCwd: "libs/orders/test",
    policyPackage: ".",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "single package with its own lint policy",
    checkout: "libs/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["libs/orders/package.json", "libs/orders/src/datasource/repository.ts"],
    nestedCwd: "libs/orders/src",
    policyPackage: "libs/orders",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an explicitly selected library policy in a configured Git checkout",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/libs/format/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "custom-policy.json",
    rootDefaultPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "custom root and library policies in the same Git checkout",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/libs/format/src/index.ts",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "custom-policy.json",
    rootCustomPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a sole Git library's source outside its private collection",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/libs/format/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "custom-policy.json",
    rootCustomPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "equivalent custom policies for a source archive inside Git",
    checkout: ".",
    source: "libs/archive/libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["libs/archive/package.json", "libs/archive/libs/payments/src/index.ts"],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.json",
    rootCustomPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  ...["apps", "templates"].flatMap((group) =>
    ["json", "mts"].map((extension) => ({
      case: `equivalent ${group} ${extension} policies for a Git archive with nested library collections`,
      checkout: ".",
      source: `libs/archive/${group}/admin/libs/orders/src/index.ts`,
      imported: "../../../../backoffice/libs/payments/src/index",
      files: [
        "libs/archive/package.json",
        "libs/archive/src/index.ts",
        `libs/archive/${group}/admin/package.json`,
        `libs/archive/${group}/backoffice/libs/payments/src/index.ts`,
      ],
      enclosingGit: true,
      policyPackage: "libs/archive",
      policyFilename: `archive-policy.${extension}`,
      rootCustomPolicy: true,
      nestedCwd: ".",
      ruleNames: ["no-cross-domain-import"],
    })),
  ),
  {
    case: "the selected checkout policy supersedes a default policy for archive ownership",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.json",
    rootCustomPolicy: true,
    rootCustomPolicyEveryRun: true,
    inactiveDefaultOwnPolicy: true,
    nestedCwd: "libs/archive/apps/admin",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "test code in a single library package",
    checkout: "libs/project",
    source: "libs/orders/test/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "libs/orders/test/datasource/repository.ts",
    ],
    nestedCwd: "libs/orders/test",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "top-level source next to the project's own libraries",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "src/datasource/repository.ts",
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "../neighbor/src/index.ts",
    ],
    siblingCheckout: "../neighbor",
    nestedCwd: "src",
    ruleNames: [],
  },
  {
    case: "an import between private packages directly under a library",
    checkout: "libs/project",
    source: "libs/orders/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "libs/orders/libs/theme/src/index.ts",
      "libs/payments/package.json",
    ],
    nestedCwd: "libs/orders/libs",
    ruleNames: [],
  },
  {
    case: "a policy in an established markerless library keeps private imports in its domain",
    checkout: "libs/project",
    source: "libs/orders/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "libs/orders/libs/theme/src/index.ts",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
    ],
    policyPackage: "libs/orders",
    nestedCwd: "libs/orders/libs",
    ruleNames: [],
  },
  {
    case: "test fixture packages of a named library",
    checkout: "libs/project",
    source: "libs/orders/test/fixtures/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: [
      "libs/orders/package.json",
      "libs/orders/test/fixtures/libs/theme/src/index.ts",
      "libs/payments/package.json",
    ],
    nestedCwd: "libs/orders/test/fixtures",
    policyPackage: ".",
    ruleNames: [],
  },
  {
    case: "single library beside its own populated private collection",
    checkout: "libs/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/libs/format/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    nestedCwd: "libs/orders/src",
    policyPackage: ".",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "lockfiles alone leave flat Git libraries in their checkout",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/orders/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/package-lock.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a locked conventional layer with helpers keeps the configured export scope",
    checkout: "project",
    source: "libs/orders/service/src/index.ts",
    imported: "../../../payments/datasource/src/repository",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/orders/service/package-lock.json",
      "libs/orders/service/libs/helpers/src/index.ts",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    policyPackage: ".",
    nestedCwd: "libs/orders/service/src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "single library beside private packages with nested configs disabled",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/orders/libs/format/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    nestedCwd: "..",
    ancestorPolicy: true,
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "packages under a custom layer",
    checkout: "libs/project",
    source: "libs/orders/feature/entry.ts",
    imported: "../../payments/feature/entry",
    files: [
      "libs/orders/feature/package.json",
      "libs/payments/feature/package.json",
      "libs/payments/feature/entry.ts",
    ],
    nestedCwd: "libs/orders/feature",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "libraries with custom source folders and no domain manifests",
    checkout: "project",
    source: "libs/orders/features/service/place.ts",
    imported: "../../../payments/features/pay",
    additionalImport: "../datasource/repository",
    files: ["libs/orders/features/datasource/repository.ts", "libs/payments/features/pay.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/features/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an import outside the source workspace with a shared policy",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: ["libs/orders/package.json", "../other/libs/payments/src/datasource/repository.ts"],
    siblingCheckout: "../other",
    nestedCwd: "..",
    ruleNames: [],
  },
  {
    case: "a shared ancestor policy keeps a markerless export separate",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: ["libs/billing/src/index.ts", "../other/libs/payments/src/datasource/repository.ts"],
    siblingCheckout: "../other",
    policyAtExportRoot: true,
    nestedCwd: "..",
    ruleNames: [],
  },
  {
    case: "a shared ancestor policy keeps a markerless export under outer libs separate",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: ["libs/billing/src/index.ts", "../other/libs/payments/src/datasource/repository.ts"],
    siblingCheckout: "../other",
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "a shared ancestor policy keeps a named export separate",
    checkout: "projects/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "libs/billing/src/index.ts",
      "../other/libs/payments/src/datasource/repository.ts",
    ],
    siblingCheckout: "../other",
    policyAtExportRoot: true,
    nestedCwd: "../..",
    ruleNames: [],
  },
  {
    case: "a locked export keeps relative imports within project",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "package-lock.json",
      "../other/libs/payments/src/datasource/repository.ts",
    ],
    siblingCheckout: "../other",
    policyAtExportRoot: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: [],
  },
  {
    case: "a locked export keeps relative imports within libs/worktrees/project",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "package-lock.json",
      "../other/libs/payments/src/datasource/repository.ts",
    ],
    siblingCheckout: "../other",
    policyAtExportRoot: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: [],
  },
  {
    case: "a nested locked export owns its own libraries",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["package.json", "package-lock.json", "libs/payments/src/datasource/repository.ts"],
    enclosingNpmProject: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a locked export beside an outer Git library owns its own libraries",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "package-lock.json",
      "libs/payments/src/datasource/repository.ts",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "archive-policy.json",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...(process.platform === "win32"
    ? []
    : [
        {
          case: "a literal backslash stays inside the Git checkout",
          checkout: "project",
          source: `${backslashArchive}/libs/orders/src/index.ts`,
          imported: "../../payments/src/index",
          files: [
            "../package.json",
            `${backslashArchive}/package.json`,
            `${backslashArchive}/package-lock.json`,
            `${backslashArchive}/libs/payments/src/index.ts`,
          ],
          projectGit: true,
          policyPackage: backslashArchive,
          policyFilename: "archive-policy.json",
          nestedCwd: `${backslashArchive}/libs/orders/src`,
          ruleNames: ["no-cross-domain-import"],
        },
      ]),
  ...["", "apps/admin/", "templates/addon/"].map((collectionParent) => ({
    case: `a locked export with ${collectionParent}libs keeps ordinary source outside library rules`,
    checkout: "libs/archive",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "package-lock.json",
      `${collectionParent}libs/orders/src/service/index.ts`,
      `${collectionParent}libs/payments/src/datasource/repository.ts`,
      "otherlibs/orders/src/datasource/repository.ts",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "archive-policy.json",
    nestedCwd: "otherlibs/orders/src/service",
    ruleNames: [],
  })),
  {
    case: "a locked app export keeps ordinary source with an external policy",
    checkout: "libs/archive",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "package-lock.json",
      "apps/admin/libs/orders/src/service/index.ts",
      "apps/admin/libs/payments/src/datasource/repository.ts",
      "otherlibs/orders/src/datasource/repository.ts",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    nestedCwd: "../../lint",
    ruleNames: [],
  },
  {
    case: "a locked app export keeps its own scope inside Git",
    checkout: ".",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../../libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/admin/package-lock.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "apps/admin",
    policyFilename: "app-policy.json",
    nestedCwd: "apps/admin",
    ruleNames: [],
  },
  {
    case: "a locked app keeps its scope under an external shared policy",
    checkout: ".",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../../libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/admin/package-lock.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    nestedCwd: "apps/admin",
    ruleNames: [],
  },
  {
    case: "an import outside the archive with a policy in the common parent",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../other/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "libs/orders/package.json",
      "../other/libs/payments/src/datasource/repository.ts",
    ],
    siblingCheckout: "../other",
    nestedCwd: "..",
    ancestorPolicy: true,
    ruleNames: [],
  },
  {
    case: "invocation directory with an unrelated library collection",
    checkout: "libs/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
      "tools/libs/standalone/src/index.ts",
    ],
    nestedCwd: "tools",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "library package with a private libs directory beside src",
    checkout: "libs/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/libs/helpers.ts",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    nestedCwd: "libs/orders",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "default lint policy in a sibling directory",
    checkout: "libs/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    nestedCwd: "../../lint",
    defaultPolicy: true,
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "declared workspace inside an enclosing Git checkout",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["libs/orders/package.json", "libs/payments/package.json", "libs/payments/src/index.ts"],
    workspacePatterns: ["libs/*"],
    enclosingGit: true,
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "source export inside a different Git checkout",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "source export inside a different Git checkout using a custom policy",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "custom-policy.json",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "source export inside a different Git checkout using a sibling policy",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an archive below a grouping directory in a named Git checkout",
    checkout: "libs/worktrees/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "../../../package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an included nested workspace member below an undeclared grouping package",
    checkout: ".",
    source: "libs/orders/service/libs/check/src/index.ts",
    imported: "../../../../../payments/datasource/src/db",
    files: [
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/payments/datasource/package.json",
      "libs/payments/datasource/src/db.ts",
    ],
    enclosingPnpmWorkspace: "packages:\n  - libs/*/*\n",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "source files below an excluded package-discovery directory",
    checkout: ".",
    source: "apps/admin/libs/orders/test/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/admin/libs/orders/package.json",
      "apps/backoffice/libs/payments/package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
    ],
    enclosingPnpmWorkspace: "packages:\n  - apps/*/libs/*\n  - '!**/test/**'\n",
    nestedCwd: "apps/admin/libs/orders/test",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a hidden source export excluded by a pnpm wildcard",
    checkout: "libs/.archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.yaml", "libs/payments/src/index.ts"],
    enclosingPnpmWorkspace: "packages:\n  - libs/.archive\n  - '!libs/**'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    noIgnore: true,
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an excluded source export with a JSON5 manifest",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json5", "libs/payments/src/index.ts"],
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!libs/archive'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "malformed workspace metadata beside a source file",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts"],
    enclosingGit: true,
    nestedWorkspace: "packages: [",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a nested workspace declaration with a collection outside the source path",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/package.json",
      "libs/orders/src/service/libs/helper/src/index.ts",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspace: "packages: []\n",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "private source within a library already owned by an enclosing workspace",
    checkout: ".",
    source: "libs/orders/src/service/libs/private/src/index.ts",
    imported: "./datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/libs/private/src/datasource/repository.ts",
    ],
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspace: "packages: []\n",
    nestedWorkspaceRoot: "libs/orders/src/service",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "ordinary source in a declared workspace with only nested library collections",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "apps/admin/libs/orders/package.json",
      "apps/admin/libs/orders/src/index.ts",
      "src/datasource/repository.ts",
    ],
    localWorkspace: "packages:\n  - apps/*/libs/*\n",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "a Git workspace's only declared package pattern is outside the library collection",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/libs/helper/src/index.ts",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    projectGit: true,
    localWorkspace: "packages:\n  - packages/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an independent app workspace in a Git checkout below an outer libs",
    checkout: "libs/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../../libs/payments/src/datasource/repository",
    files: ["apps/admin/libs/orders/package.json", "libs/payments/src/datasource/repository.ts"],
    projectGit: true,
    nestedWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspaceRoot: "apps/admin",
    policyPackage: ".",
    nestedCwd: "apps/admin",
    ruleNames: [],
  },
  {
    case: "ordinary source in an unnamed declared source export",
    checkout: "libs/archive",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["apps/admin/libs/orders/package.json", "src/datasource/repository.ts"],
    workspacePatterns: ["apps/*/libs/*"],
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "ordinary source in a declared export under a named Git checkout",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "../../package.json",
      "apps/admin/libs/orders/package.json",
      "apps/admin/libs/orders/src/index.ts",
      "src/datasource/repository.ts",
    ],
    enclosingGit: true,
    localWorkspace: "packages:\n  - apps/*/libs/*\n",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "an enclosing workspace file with multiple YAML documents",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n---\npackages: []\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a library collection symlinked outside the source tree",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["libs/orders/package.json", "libs/orders/src/datasource/repository.ts"],
    linkedLibraries: "libs/orders/libs",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an enclosing workspace marker symlinked outside the source export",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmLink: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an enclosing workspace declaration with an oversized pattern",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: `packages:\n  - libs/archive\n  - ${"x".repeat(65_536)}\n`,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "private fixture modules in a workspace member with a YAML manifest",
    checkout: ".",
    source: "libs/orders/fixtures/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: [
      "libs/orders/package.yaml",
      "libs/orders/fixtures/package.json",
      "libs/orders/fixtures/libs/theme/src/index.ts",
    ],
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n",
    nestedCwd: "libs/orders/fixtures",
    ruleNames: [],
  },
  {
    case: "a source archive outside the enclosing npm workspace membership",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
      "../../packages/main/package.json",
    ],
    enclosingGit: true,
    enclosingWorkspaces: ["packages/*"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a source archive explicitly excluded from an enclosing pnpm workspace",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/index.ts",
      "../main/package.json",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - '!libs/archive'\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an excluded archive with nested collections and a shared lint policy",
    checkout: "libs/archive",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
      "../main/package.json",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - '!libs/archive'\n  - libs/*\n",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded archive named src with nested collections",
    checkout: "libs/src",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["package.json", "apps/backoffice/libs/payments/src/datasource/repository.ts"],
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!libs/src'\n",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "source archive under a pnpm workspace with no member patterns",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/orders/package.json", "libs/payments/src/index.ts"],
    enclosingPnpmWorkspace: "sharedWorkspaceLockfile: true\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an excluded archive beneath an included member",
    checkout: "libs/container/libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "../../package.json",
      "libs/orders/package.json",
      "libs/payments/src/index.ts",
    ],
    enclosingPnpmWorkspace:
      "packages:\n  - libs/**\n  - '!libs/container/libs/archive'\n  - '!libs/container/libs/archive/**'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "adjacent source archives in a directory named libs",
    checkout: "libs/project",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/payments/src/index.ts",
      "../other/package.json",
      "../other/.oxlintrc.json",
      "../other/libs/example/src/index.ts",
    ],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "multiple nested collections in a named project without top-level libs",
    checkout: "libs/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "apps/admin/package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
    ],
    policyPackage: ".",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "ordinary app source below an outer src and domain directory",
    checkout: "libs/archives/src/domain/project",
    source: "apps/api/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "libs/orders/src/index.ts", "apps/api/src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "apps/api/src/service",
    ruleNames: [],
  },
  {
    case: "nested app using the export's libraries with nested configs disabled",
    checkout: "libs/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../../libs/payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts"],
    nestedCwd: "../../lint",
    disabledNested: true,
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "private modules of a single named layer package",
    checkout: "libs/project",
    source: "libs/orders/service/src/internal/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    additionalImport: "./datasource/repo",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/service/src/internal/libs/format/src/datasource/repo.ts",
      "libs/orders/service/src/internal/libs/theme/src/index.ts",
    ],
    policyPackage: ".",
    nestedCwd: "libs/orders/service/src/internal",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "flat package in a separate declared collection",
    checkout: "libs/project",
    source: "libs/orders/index.ts",
    imported: "../../apps/backend/libs/payments/src/index",
    workspacePatterns: ["libs/*", "apps/backend/libs/*"],
    files: [
      "libs/orders/package.json",
      "apps/backend/libs/payments/package.json",
      "apps/backend/libs/payments/src/index.ts",
    ],
    nestedCwd: "libs/orders",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "private modules of a layer-first package",
    checkout: "libs/project",
    source: "libs/orders/service/src/internal/libs/format/src/index.ts",
    imported: "../../../../../../datasource/src/repository",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/datasource/package.json",
      "libs/orders/datasource/src/repository.ts",
    ],
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "independent npm exports sharing an outer libs directory",
    checkout: "libs/project",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "package-lock.json",
      "otherlibs/orders/src/datasource/repository.ts",
      "../neighbor/package.json",
      "../neighbor/package-lock.json",
      "../neighbor/.oxlintrc.json",
      "../neighbor/src/index.ts",
    ],
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src",
    ruleNames: [],
  },
  {
    case: "private modules of a src-first layer package",
    checkout: ".",
    enclosingGit: true,
    source: "libs/orders/src/service/libs/format/src/index.ts",
    imported: "../../../../datasource/repository",
    files: ["libs/orders/src/service/package.json", "libs/orders/src/datasource/repository.ts"],
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a sole Git library organized by direct layers",
    checkout: ".",
    enclosingGit: true,
    source: "libs/orders/service/libs/check/src/index.ts",
    imported: "../../../../datasource/repository",
    files: ["libs/orders/package.json", "libs/orders/datasource/repository.ts"],
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "direct layers keep a sole Git library's private collection in its domain",
    checkout: ".",
    source: "libs/catalog/libs/orders/src/index.ts",
    imported: "../../billing/src/index",
    files: [
      "libs/catalog/package.json",
      "libs/catalog/domain/index.ts",
      "libs/catalog/service/index.ts",
      "libs/catalog/datasource/index.ts",
      "libs/catalog/libs/billing/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/catalog/libs/orders/src",
    ruleNames: [],
  },
  {
    case: "direct layer with a peer library and no sibling layers",
    checkout: "libs/worktrees/project",
    source: "libs/orders/service/entry.ts",
    imported: "../../payments/datasource/repo",
    files: ["libs/payments/datasource/repo.ts", "apps/checker/index.ts"],
    nestedCwd: "apps/checker",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "equivalent custom policies for an archive outside declared npm members",
    checkout: ".",
    source: "libs/archive/libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "packages/main/package.json",
      "libs/archive/package.json",
      "libs/archive/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    workspacePatterns: ["packages/*"],
    workspacePackageName: "example-host",
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.json",
    rootCustomPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "npm counts wildcard spans separated by character classes",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*[c]*[h]*"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "npm honors a literal hash prefix in a workspace exclusion",
    checkout: "#archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../libs/payments/src/datasource/repository",
    files: ["package.json", "package-lock.json", "../libs/payments/src/datasource/repository.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["*", "!#archive"],
    policyAtExportRoot: true,
    nestedCwd: "..",
    noIgnore: true,
    ruleNames: [],
  },
  {
    case: "npm does not include members from a raw hash pattern",
    checkout: "#archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../libs/payments/src/datasource/repository",
    files: ["package.json", "package-lock.json", "../libs/payments/src/datasource/repository.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["#archive"],
    policyAtExportRoot: true,
    nestedCwd: "..",
    noIgnore: true,
    ruleNames: [],
  },
  {
    case: "npm includes a member through a literal hash class",
    checkout: "#archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../libs/payments/src/datasource/repository",
    files: ["package.json", "package-lock.json", "../libs/payments/src/datasource/repository.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["[#]archive"],
    policyAtExportRoot: true,
    nestedCwd: "..",
    noIgnore: true,
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "npm preserves an escaped hash in a workspace exclusion",
    checkout: "#archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../libs/payments/src/datasource/repository",
    files: ["package.json", "package-lock.json", "../libs/payments/src/datasource/repository.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["*", String.raw`!\#archive`],
    policyAtExportRoot: true,
    nestedCwd: "..",
    noIgnore: true,
    ruleNames: [],
  },
  {
    case: "npm preserves escaped brackets in a workspace exclusion",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "libs/orders/package.json",
      "../payments/package.json",
      "../payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*", String.raw`!libs/\[fixture\]`],
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "npm workspace discovery skips dependency directories",
    checkout: "libs/orders/node_modules/archive",
    source: "libs/inventory/src/service/index.ts",
    imported: "../../../../../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "libs/inventory/package.json",
      "../../package.json",
      "../../../payments/package.json",
      "../../../payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/**"],
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/inventory/src/service",
    ruleNames: [],
  },
  {
    case: "npm honors dot components in workspace exclusions",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "libs/orders/package.json",
      "../payments/package.json",
      "../payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*", "!libs/./archive"],
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: [],
  },
  {
    case: "npm applies platform case handling to workspace exclusions",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "libs/orders/package.json",
      "../payments/package.json",
      "../payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*", "!libs/ARCHIVE"],
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames:
      process.platform === "darwin" || process.platform === "win32"
        ? []
        : ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an npm workspace exclusion with overlapping inclusion globs",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts", "../main/package.json"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*", "!libs/archive", "{libs,apps}/*"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a private workspace marker without its own collection in a configured archive",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "package.json",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    nestedWorkspace: "packages: []\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an unmatched workspace declaration inside a Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    nestedWorkspace: "packages:\n  - unrelated/*\n",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an npm wildcard excluding an explicitly named hidden archive",
    checkout: "libs/.archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/.archive", "!libs/**"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    noIgnore: true,
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a declared npm library under a root manifest with a UTF-8 BOM",
    checkout: ".",
    source: "libs/orders/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: ["libs/orders/package.json", "libs/orders/libs/theme/src/index.ts"],
    enclosingGit: true,
    workspacePatterns: ["libs/*"],
    workspaceBom: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/libs",
    ruleNames: [],
  },
  {
    case: "an unmatched declaration above private source in a manifestless Git library",
    checkout: ".",
    source: "libs/orders/src/service/libs/private/src/index.ts",
    imported: "./datasource/repository",
    files: ["libs/orders/src/service/libs/private/src/datasource/repository.ts"],
    enclosingGit: true,
    nestedWorkspace: "packages:\n  - unrelated/*\n",
    nestedWorkspaceRoot: "libs/orders/src/service",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an npm declaration exceeding the matching work budget",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingWorkspaces: [
      "libs/archive",
      ...Array.from({ length: 257 }, (_, index) => `!excluded/pkg-${index}`),
      ...Array.from({ length: 257 }, (_, index) => `included/pkg-${index}`),
    ],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an npm exclusion with a trailing slash and a later literal inclusion",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts", "../main/package.json"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*", "!libs/archive/", "libs/archive"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a named source archive beside an unrelated unmanifested source directory",
    checkout: "libs/shop",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/payment",
    files: ["package.json", "libs/payments/src/payment.ts", "../neighbor/src/index.ts"],
    policyPackage: "libs/orders",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an npm workspace pattern exceeding the brace expansion budget",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/archive", "unused/{1..257}"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a pnpm declaration exceeding the supported pattern count",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: `packages:\n  - libs/archive\n${Array.from({ length: 4096 }, (_, index) => `  - '!unused/pkg-${index}'`).join("\n")}\n`,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "npm preserves an adjacent overlapping exclusion after reinclusion",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts", "../main/package.json"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/*", "!libs/arch*", "!libs/archive", "libs/archive"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a layer-first library with a private collection in a Git checkout",
    checkout: ".",
    source: "libs/orders/service/libs/format/src/index.ts",
    imported: "../../../../datasource/src/repository",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/datasource/package.json",
      "libs/orders/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a nested declaration selecting non-library source within a Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedWorkspace: "packages:\n  - src/service\n",
    nestedWorkspaceRoot: "libs/orders",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a root-only pnpm export with a custom policy under an outer libs directory",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "src/datasource/repository.ts"],
    localWorkspace: "packages: []\n",
    policyPackage: ".",
    policyFilename: "custom-policy.json",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "a layer-first Git library omitted by the enclosing workspace patterns",
    checkout: ".",
    source: "libs/orders/service/libs/format/src/index.ts",
    imported: "../../../../../payments/datasource/src/db",
    files: [
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/orders/datasource/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/db.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a declaration selecting a private collection inside a Git library",
    checkout: ".",
    source: "libs/orders/src/service/libs/format/src/index.ts",
    imported: "../../../../../../payments/src/datasource/db",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/libs/format/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/db.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspaceRoot: "libs/orders/src/service",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an unnamed nested pnpm export with a declared source member",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "../../package.json",
      "apps/admin/libs/orders/package.json",
      "src/package.json",
      "src/datasource/repository.ts",
    ],
    enclosingGit: true,
    localWorkspace: "packages:\n  - src\n  - apps/*/libs/*\n",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  ...["project", "libs/project"].map((checkout) => ({
    case: `one manifestless library with custom source folders in ${checkout}`,
    checkout,
    source: "libs/orders/features/service/index.ts",
    imported: "../datasource/repository",
    files: ["libs/orders/features/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/features/service",
    ruleNames: ["no-datasource-import"],
  })),
  {
    case: "a custom library layer under a separately selected shared policy",
    checkout: "project",
    source: "libs/orders/features/service/index.ts",
    imported: "../datasource/repository",
    files: ["libs/orders/features/datasource/repository.ts"],
    disabledNested: true,
    nestedCwd: "../lint",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "flat libraries with non-index entrypoints",
    checkout: "libs/project",
    source: "libs/orders/entry.ts",
    imported: "../payments/payment",
    files: ["libs/payments/payment.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an enclosing workspace glob with too many wildcard spans in one name",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs/a*r*c*hive'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an external policy for a named source project with nested collections",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["package.json", "apps/backoffice/libs/payments/src/datasource/repository.ts"],
    nestedCwd: "../lint",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an enclosing pnpm pattern containing a raw regular expression group",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs/(archive)+'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a declared source member inside a manifestless Git library with peers",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/src/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedWorkspace: "packages:\n  - src\n",
    nestedWorkspaceRoot: "libs/orders",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an external policy for nested collections beside a named app",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "apps/admin/package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
    ],
    nestedCwd: "../lint",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a named source project called src with an external policy",
    checkout: "src",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["package.json", "apps/backoffice/libs/payments/src/datasource/repository.ts"],
    nestedCwd: "../lint",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "different custom source paths with a checkout policy",
    checkout: "libs/worktrees/project",
    source: "libs/orders/features/handlers/service/index.ts",
    imported: "../../../../payments/adapters/datasource/repository",
    files: ["libs/payments/adapters/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/features",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "different custom source paths with a shared policy",
    checkout: "libs/worktrees/project",
    source: "libs/orders/features/handlers/service/index.ts",
    imported: "../../../../payments/adapters/datasource/repository",
    files: ["libs/payments/adapters/datasource/repository.ts"],
    ancestorPolicy: true,
    nestedCwd: "../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "ordinary root source beneath a shared ancestor policy",
    checkout: "libs/worktrees/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "src/datasource/repository.ts",
      "libs/billing/src/index.ts",
      "../../neighbor/src/index.ts",
    ],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "ordinary source in a checkout named service beneath a shared policy",
    checkout: "libs/worktrees/service",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "src/datasource/repository.ts",
      "libs/billing/src/index.ts",
      "../../neighbor/src/index.ts",
    ],
    siblingCheckout: "../domain",
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "ordinary otherlibs in a checkout named libs with its own policy",
    checkout: "libs",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["otherlibs/orders/src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src",
    ruleNames: [],
  },
  ...["worktrees/project", "libs/worktrees/project"].map((checkout) => ({
    case: `ordinary otherlibs under a named policy root at ${checkout}`,
    checkout,
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "otherlibs/orders/src/datasource/repository.ts",
      "../../neighbor/src/index.ts",
    ],
    policyPackage: ".",
    defaultPolicy: true,
    nestedCwd: "otherlibs/orders/src/service",
    ruleNames: [],
  })),
  {
    case: "a named libs checkout keeps ordinary source beside tooling",
    checkout: "libs",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../../../../tooling/src/datasource/repo",
    files: ["package.json", "tooling/src/datasource/repo.ts"],
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src",
    ruleNames: [],
  },
  {
    case: "an inherited checkout policy keeps ordinary source outside a collection named libs",
    checkout: "libs",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/billing/package.json",
      "libs/billing/src/index.ts",
      "otherlibs/orders/src/datasource/repository.ts",
    ],
    policyPackage: ".",
    rootCustomPolicy: true,
    rootPolicyOutsideExport: true,
    nestedCwd: "..",
    ruleNames: [],
  },
  {
    case: "ordinary source in a checkout named src under an outer libs",
    checkout: "libs/worktrees/src",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["src/datasource/repository.ts", "libs/billing/src/index.ts"],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "ordinary source in a checkout named src outside an outer libs",
    checkout: "src",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["src/datasource/repository.ts", "libs/billing/src/index.ts"],
    policyAtExportRoot: true,
    nestedCwd: "..",
    ruleNames: [],
  },
  {
    case: "a second src folder inside a configured library",
    checkout: "project",
    source: "libs/orders/src/src/service/index.ts",
    imported: "../../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a second src folder inside the sole configured library",
    checkout: "project",
    source: "libs/orders/src/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["libs/orders/src/src/datasource/repository.ts"],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    nestedCwd: "libs/orders/src/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an adjacent checkout named src cannot replace an exported collection",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts", "../../neighbor/src/index.ts"],
    siblingCheckout: "../src",
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a prefix named service does not add a datasource layer",
    checkout: "libs/worktrees/service/project",
    source: "libs/orders/src/ui/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts", "../../../peer/src/index.ts"],
    policyAtExportRoot: true,
    nestedCwd: "../../../..",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "ordinary otherlibs beside an app library collection",
    checkout: "libs/worktrees/project",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "otherlibs/orders/src/datasource/repository.ts",
      "apps/admin/libs/billing/src/index.ts",
      "../../peer/src/index.ts",
    ],
    nestedCwd: "../../../lint",
    ruleNames: [],
  },
  {
    case: "a library named libs next to the source domain",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts", "libs/libs/src/index.ts"],
    nestedCwd: "libs",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a library named libs owns the source domain",
    checkout: "libs/worktrees/project",
    source: "libs/libs/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/libs/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a named export with a local policy and ordinary otherlibs",
    checkout: "libs/project",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "otherlibs/orders/src/datasource/repository.ts",
      "libs/billing/src/index.ts",
      "../neighbor/package.json",
      "../neighbor/src/index.ts",
    ],
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src",
    ruleNames: [],
  },
  {
    case: "an implicit shared policy above the invocation directory",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts"],
    defaultPolicy: true,
    useInvocationParentPolicy: true,
    nestedCwd: "../../../lint/scripts",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an inherited project policy recognizes deep direct library layers",
    checkout: "libs/worktrees/project",
    source: "libs/orders/service/handlers/index.ts",
    imported: "../../adapters/datasource/repository",
    additionalImport: "../../../payments/datasource/repository",
    files: ["libs/orders/adapters/datasource/repository.ts"],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    rootCustomPolicy: true,
    rootPolicyOutsideExport: true,
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import", "no-datasource-import"],
  },
  {
    case: "ordinary otherlibs layers beneath a shared ancestor policy",
    checkout: "libs/worktrees/project",
    source: "otherlibs/orders/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "otherlibs/orders/datasource/repository.ts",
      "libs/billing/src/index.ts",
      "../../neighbor/src/index.ts",
    ],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "otherlibs inside the service layer of a configured library",
    checkout: "project",
    source: "libs/orders/src/service/otherlibs/index.ts",
    imported: "../../datasource/repository",
    files: ["libs/orders/src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "sibling app collections beneath a shared ancestor policy",
    checkout: "libs/worktrees/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["apps/backoffice/libs/payments/src/datasource/repository.ts"],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "named app among sibling collections under a shared ancestor policy",
    checkout: "libs/worktrees/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
    ],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "named app scope remains shared when the sibling scan is incomplete",
    checkout: "libs/worktrees/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
      ...Array.from({ length: 513 }, (_, index) => `apps/candidate-${index}/placeholder.txt`),
    ],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a single app and root collection share an exported workspace",
    checkout: "libs/worktrees/project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../../libs/payments/src/datasource/repository",
    files: ["libs/payments/src/datasource/repository.ts"],
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a direct library layer keeps its scope when lint runs beside the export",
    checkout: "libs/worktrees/project",
    source: "libs/orders/service/index.ts",
    imported: "../../../apps/backoffice/libs/payments/datasource/repository",
    files: ["apps/backoffice/libs/payments/datasource/repository.ts"],
    nestedCwd: "../../../lint",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an inherited custom project policy includes template and root libraries",
    checkout: "libs/worktrees/project",
    source: "templates/addon/libs/orders/src/service/index.ts",
    imported: "../../../../../../libs/payments/src/datasource/repository",
    files: ["libs/payments/package.json", "libs/payments/src/datasource/repository.ts"],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    rootCustomPolicy: true,
    rootPolicyOutsideExport: true,
    nestedCwd: "templates/addon",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an inherited policy includes sibling template libraries",
    checkout: "libs/worktrees/project",
    source: "templates/addon/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["templates/backoffice/libs/payments/src/datasource/repository.ts"],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    rootCustomPolicy: true,
    rootPolicyOutsideExport: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "sibling app collections with a checkout-external policy",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["apps/backoffice/libs/payments/src/datasource/repository.ts"],
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an outer workspace glob groups alternatives across directory boundaries",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs/@(archive|worktrees/archive)'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a matched private declaration in a manifestless Git library layer",
    checkout: ".",
    source: "libs/orders/src/service/handlers/index.ts",
    imported: "../../../../payments/src/datasource/repository",
    files: [
      "libs/orders/src/service/handlers/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedWorkspace: "packages:\n  - handlers\n",
    nestedWorkspaceRoot: "libs/orders/src/service",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a named root-only pnpm export under an enclosing Git checkout",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "src/datasource/repository.ts"],
    enclosingGit: true,
    localWorkspace: "packages: []\n",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "an excluded nested pnpm workspace with an actual source member",
    checkout: "libs/archive",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "src/package.json",
      "src/datasource/repository.ts",
      "../peer/package.json",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs/*'\n  - '!libs/archive'\n",
    localWorkspace: "packages:\n  - src\n",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  ...([false, true] as const).map((installedHost) => ({
    case: `an excluded pnpm project owns source with ${installedHost ? "an installed" : "an uninstalled"} host`,
    checkout: "libs/archive",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "src/datasource/repository.ts",
      "../payments/package.json",
      "../payments/src/index.ts",
      ...(installedHost ? ["../../pnpm-lock.yaml"] : []),
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!libs/archive'\n",
    localWorkspace: "packages: []\n",
    pnpmLockMember: "libs/payments",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  })),
  {
    case: "an unrelated installed host leaves the nested workspace in scope",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/payment",
    files: [
      "../../pnpm-lock.yaml",
      "../../packages/main/package.json",
      "package.json",
      "pnpm-lock.yaml",
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/payment.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import"],
  },
  ...([false, true] as const).map((excludesArchive) => ({
    case: excludesArchive
      ? "a host-relative negation excludes the rebased member"
      : "a parent-relative pattern can include a package in the same checkout",
    checkout: "host",
    source: "libs/archive/libs/orders/src/service/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "package.json",
      "libs/archive/package.json",
      "libs/archive/pnpm-lock.yaml",
      "libs/archive/libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    projectGit: true,
    localWorkspace: `packages:\n  - ../host/libs/*\n${excludesArchive ? "  - '!libs/archive'\n" : ""}`,
    nestedWorkspaceRoot: "libs/archive",
    nestedWorkspace: "packages:\n  - libs/*\n",
    policyPackage: "libs/archive",
    nestedCwd: "libs/archive/libs/orders/src/service",
    ruleNames: excludesArchive ? [] : ["no-cross-domain-import", "no-datasource-import"],
  })),
  {
    case: "a literal bang after the pnpm anchor does not negate membership",
    checkout: "!host",
    source: "libs/archive/libs/orders/src/index.ts",
    imported: "../../billing/src/index",
    files: [
      "package.json",
      "libs/archive/package.json",
      "libs/archive/pnpm-lock.yaml",
      "libs/archive/libs/orders/package.json",
      "libs/archive/libs/billing/package.json",
      "libs/archive/libs/billing/src/index.ts",
      "libs/payments/package.json",
    ],
    projectGit: true,
    localWorkspace: "packages:\n  - ../!host/libs/payments\n",
    nestedWorkspaceRoot: "libs/archive",
    nestedWorkspace: "packages:\n  - libs/*\n",
    policyPackage: "libs/archive",
    nestedCwd: "libs/archive/libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a negated pnpm character class retains the actual host member",
    checkout: "host",
    source: "libs/archive/libs/orders/src/service/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "package.json",
      "libs/archive/package.json",
      "libs/archive/pnpm-lock.yaml",
      "libs/archive/libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    projectGit: true,
    localWorkspace: "packages:\n  - 'libs/[!x]rchive'\n  - libs/payments\n",
    nestedWorkspaceRoot: "libs/archive",
    nestedWorkspace: "packages:\n  - libs/*\n",
    policyPackage: "libs/archive",
    nestedCwd: "libs/archive/libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an absolute literal pnpm pattern retains an in-checkout host member",
    checkout: "host",
    source: "libs/archive/libs/orders/src/service/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "package.json",
      "libs/archive/package.json",
      "libs/archive/pnpm-lock.yaml",
      "libs/archive/libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    projectGit: true,
    absoluteWorkspaceMember: "libs/archive",
    nestedWorkspaceRoot: "libs/archive",
    nestedWorkspace: "packages:\n  - libs/*\n",
    policyPackage: "libs/archive",
    nestedCwd: "libs/archive/libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded src directory keeps the host member inside a locked archive",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "libs/orders/package.json",
      "libs/orders/src/package.json",
      "../payments/package.json",
      "../payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/archive/libs/orders\n  - libs/payments\n  - '!libs/archive/libs/orders/src'\n",
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...(["named", "manifestless"] as const).map((archiveKind) => ({
    case: `a ${archiveKind} locked workspace owns its ordinary source`,
    checkout: "libs/archive",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      ...(archiveKind === "named"
        ? ["package.json", "../../packages/main/package.json"]
        : ["../peer/package.json", "../peer/src/index.ts"]),
      "../../pnpm-lock.yaml",
      "pnpm-lock.yaml",
      "packages/api/package.json",
      "otherlibs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      archiveKind === "named" ? "packages:\n  - packages/*\n" : "packages:\n  - libs/*\n",
    localWorkspace: "packages:\n  - packages/*\n",
    pnpmLockMember: "packages/api",
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src/service",
    ruleNames: [],
  })),
  {
    case: "an explicitly excluded locked export beneath library src",
    checkout: "libs/orders/src/demo",
    source: "libs/inventory/src/service/index.ts",
    imported: "../../../billing/src/datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "../../package.json",
      "libs/billing/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/src/demo'\n  - '!libs/orders/src/demo/**'\n",
    localWorkspace: "packages: []\n",
    policyPackage: ".",
    nestedCwd: "libs/inventory/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded locked workspace with no root manifest owns its libraries",
    checkout: "libs/orders/src/demo",
    source: "libs/inventory/src/service/index.ts",
    imported: "../../../billing/src/datasource/repository",
    files: [
      "pnpm-lock.yaml",
      "../../package.json",
      "packages/api/package.json",
      "libs/billing/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/src/demo'\n  - '!libs/orders/src/demo/**'\n",
    localWorkspace: "packages:\n  - packages/*\n",
    policyPackage: ".",
    nestedCwd: "libs/inventory/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded locked project keeps ordinary source outside library rules",
    checkout: "libs/orders/src/demo",
    source: "otherlibs/inventory/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "../../package.json",
      "otherlibs/inventory/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/src/demo'\n  - '!libs/orders/src/demo/**'\n",
    localWorkspace: "packages: []\n",
    policyPackage: ".",
    nestedCwd: "otherlibs/inventory/src/service",
    ruleNames: [],
  },
  ...["package-lock.json", "npm-shrinkwrap.json"].map((lockfile) => ({
    case: `an excluded npm archive owns its libraries with ${lockfile}`,
    checkout: "libs/orders/src/demo",
    source: "libs/inventory/src/service/index.ts",
    imported: "../../../billing/src/datasource/repository",
    files: [
      "package.json",
      lockfile,
      "../../package.json",
      "libs/billing/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/src/demo'\n  - '!libs/orders/src/demo/**'\n",
    policyPackage: ".",
    nestedCwd: "libs/inventory/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  })),
  ...["package-lock.json", "npm-shrinkwrap.json"].map((lockfile) => ({
    case: `an excluded npm archive keeps ordinary source with ${lockfile}`,
    checkout: "libs/orders/src/demo",
    source: "otherlibs/inventory/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      lockfile,
      "../../package.json",
      "otherlibs/inventory/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/src/demo'\n  - '!libs/orders/src/demo/**'\n",
    policyPackage: ".",
    nestedCwd: "otherlibs/inventory/src/service",
    ruleNames: [],
  })),
  {
    case: "an excluded npm workspace owns ordinary source at a conventional layer path",
    checkout: "libs/orders/service",
    source: "otherlibs/inventory/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package-lock.json",
      "../package.json",
      "libs/billing/package.json",
      "otherlibs/inventory/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/service'\n  - '!libs/orders/service/**'\n",
    workspacePackageName: "project",
    workspacePatterns: ["libs/*"],
    policyAtExportRoot: true,
    disabledNested: true,
    noDefaultPolicy: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "a declared pnpm member keeps its scope beside a Git library",
    checkout: "libs/archive",
    source: "otherlibs/inventory/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "pnpm-lock.yaml",
      "otherlibs/inventory/package.json",
      "otherlibs/inventory/src/datasource/repository.ts",
      "../peer/package.json",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    localWorkspace: "packages:\n  - otherlibs/*\n",
    pnpmLockMember: "otherlibs/inventory",
    policyAtExportRoot: true,
    nestedCwd: "../..",
    ruleNames: [],
  },
  {
    case: "a declared pnpm member owns its source before a neighboring workspace install",
    checkout: "libs/archive",
    source: "otherlibs/inventory/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "otherlibs/inventory/package.json",
      "otherlibs/inventory/src/datasource/repository.ts",
      "../peer/package.json",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/peer\n",
    localWorkspace: "packages:\n  - otherlibs/*\n",
    policyAtExportRoot: true,
    nestedCwd: "../..",
    ruleNames: [],
  },
  {
    case: "an unlocked pnpm root package owns its ordinary source",
    checkout: "libs/archive",
    source: "otherlibs/inventory/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "packages/api/package.json",
      "otherlibs/inventory/src/datasource/repository.ts",
      "../peer/package.json",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/peer\n",
    localWorkspace: "packages:\n  - packages/*\n",
    policyPackage: ".",
    nestedCwd: "otherlibs/inventory/src/service",
    ruleNames: [],
  },
  {
    case: "an unlocked pnpm root package owns its root src files",
    checkout: "libs/archive",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      "packages/api/package.json",
      "src/datasource/repository.ts",
      "../peer/package.json",
      "../peer/src/index.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/peer\n",
    localWorkspace: "packages:\n  - packages/*\n",
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "a declared npm archive keeps its libraries beneath Git library src",
    checkout: "libs/orders/src/example",
    source: "libs/a/src/service/index.ts",
    imported: "../../../b/src/datasource/repository",
    files: [
      "../../package.json",
      "package-lock.json",
      "libs/a/package.json",
      "libs/b/package.json",
      "libs/b/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    workspacePackageName: "project",
    workspacePatterns: ["libs/*"],
    policyPackage: ".",
    nestedCwd: "libs/a/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a Git library with one named layer and an unpackaged datasource layer",
    checkout: ".",
    source: "libs/orders/service/src/index.ts",
    imported: "../../datasource/src/repository",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/service/libs/helpers/src/index.ts",
      "libs/orders/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a Git library retains separately locked named sibling layers",
    checkout: ".",
    source: "libs/orders/service/src/index.ts",
    imported: "../../datasource/src/repository",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/service/package-lock.json",
      "libs/orders/datasource/package.json",
      "libs/orders/datasource/package-lock.json",
      "libs/orders/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a shared checkout policy for sibling collections without manifests",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: ["apps/backoffice/libs/payments/src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a pnpm hash-prefixed glob receives the wildcard budget",
    checkout: "#archive",
    source: "libs/orders/src/index.ts",
    imported: "../../../../libs/payments/src/index",
    files: ["package.json", "../libs/payments/src/index.ts"],
    enclosingPnpmWorkspace: "packages:\n  - '#a*r*c*hive'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: [],
  },
  {
    case: "a pnpm glob budget counts raw duplicate brace expansions",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: `packages:\n  - 'libs/{${Array.from({ length: 257 }, () => "archive").join(",")}}'\n`,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "private modules of the sole named domain in a Git checkout",
    checkout: ".",
    source: "libs/orders/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "libs/orders/libs/theme/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/libs/format",
    ruleNames: [],
  },
  {
    case: "a literal leading bang in a pnpm brace alternative",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - '{!archive,unused}'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a custom library below the configured project's src directory",
    checkout: "project",
    source: "src/libs/orders/features/handlers/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "src/libs/orders/features/handlers/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "src/libs/orders",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a bounded positive pnpm extglob with distinct literal alternatives",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs/+(archive|mirror)'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: [],
  },
  {
    case: "an npm declaration with more path components than the matching budget",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingWorkspaces: [
      "libs/archive",
      Array.from({ length: 129 }, () => "segment").join("/"),
      "!**/fixtures/**",
    ],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an inactive nested policy cannot change the explicit checkout scope",
    checkout: "project",
    source: "apps/admin/module/libs/orders/src/service/index.ts",
    imported: "../../../../../../billing/module/libs/payments/src/datasource/repository",
    files: [
      "apps/admin/.oxlintrc.json",
      "apps/billing/module/libs/payments/src/datasource/repository.ts",
    ],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an inactive policy under src cannot override the explicit checkout policy",
    checkout: "project",
    source: "src/feature/module/libs/orders/src/service/index.ts",
    imported: "../../../../../../../apps/billing/libs/payments/src/datasource/repository",
    files: [
      "src/feature/.oxlintrc.json",
      "apps/billing/libs/payments/src/datasource/repository.ts",
    ],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    nestedCwd: "src/feature",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an external policy keeps the workspace stable when nested policies are disabled",
    checkout: "project",
    source: "src/feature/module/libs/orders/src/service/index.ts",
    imported: "../../../../../../../apps/billing/libs/payments/src/datasource/repository",
    files: [
      "package.json",
      "src/feature/.oxlintrc.json",
      "apps/billing/libs/payments/src/datasource/repository.ts",
    ],
    disabledNested: true,
    nestedCwd: "src/feature",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an explicit checkout policy applies across undeclared nested apps",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../billing/libs/payments/src/datasource/repository",
    files: ["apps/admin/package.json", "apps/billing/libs/payments/src/datasource/repository.ts"],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an npm workspace comparison budget includes the length of an inclusion",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingWorkspaces: ["libs/archive", "placeholder".repeat(400), "!unused/*"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an inactive policy cannot narrow the explicit scope of a named app",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../billing/libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/admin/.oxlintrc.json",
      "apps/billing/libs/payments/src/datasource/repository.ts",
    ],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    noDefaultPolicy: true,
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a configured sole library with a deeply nested service layer",
    checkout: "project",
    source: "libs/orders/features/handlers/service/index.ts",
    imported: "../datasource/repository",
    files: ["libs/orders/features/handlers/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/features",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an explicit policy inside a custom library layer retains the library boundary",
    checkout: "project",
    source: "libs/orders/features/handlers/service/entry.ts",
    imported: "../../../datasource/repository",
    files: ["libs/orders/datasource/repository.ts"],
    policyPackage: "libs/orders/features",
    policyFilename: "nested-policy.json",
    rootDefaultPolicy: true,
    rootOwnPolicy: true,
    nestedCwd: "libs/orders/features",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "local otherlibs under a configured service layer retains datasource restrictions",
    checkout: "project",
    source: "libs/orders/src/service/otherlibs/index.ts",
    imported: "./datasource/repository",
    files: ["libs/orders/src/service/otherlibs/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service/otherlibs",
    diagnosticLine: 1,
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a pnpm workspace glob cannot hide separators in a character class",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs/[a/]rchive'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a pnpm character range cannot match a path separator",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - 'libs[.-0]archive'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a pnpm pattern with an invalid path character cannot claim ownership",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: 'packages:\n  - "libs/arch\\0ive"\n',
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a YAML merge source cannot interrupt workspace resolution",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "%YAML 1.1\n---\npackages:\n  - libs/archive\nvalue: &value literal\nsettings:\n  <<: *value\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  ...["project", "libs/project"].map((checkout) => ({
    case: `ordinary source in a named archive with nested app libraries at ${checkout}`,
    checkout,
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "apps/admin/libs/orders/src/index.ts", "src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  })),
  ...["apps", "templates"].map((group) => ({
    case: `ordinary source in a named ${group} archive under a different Git root`,
    checkout: "libs/archive",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "package.json",
      `${group}/admin/libs/orders/src/index.ts`,
      "src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "src/service",
    ruleNames: [],
  })),
  {
    case: "a named nested app inherits the archive's root policy",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../backoffice/libs/payments/src/datasource/repository",
    files: [
      "apps/admin/package.json",
      "apps/backoffice/libs/payments/src/datasource/repository.ts",
    ],
    policyPackage: ".",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a named app inherits an explicitly selected custom root policy",
    checkout: "project",
    source: "apps/admin/libs/orders/src/service/index.ts",
    imported: "../../../../../billing/libs/payments/src/datasource/repository",
    files: ["apps/admin/package.json", "apps/billing/libs/payments/src/datasource/repository.ts"],
    policyPackage: ".",
    policyFilename: "project-policy.json",
    nestedCwd: "apps/admin",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...["project", "libs/project"].map((checkout) => ({
    case: `otherlibs in a standalone npm archive at ${checkout}`,
    checkout,
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "package-lock.json", "otherlibs/orders/src/datasource/repository.ts"],
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src",
    ruleNames: [],
  })),
  {
    case: "ordinary source in a Git library with a private app collection",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/datasource/repository.ts",
      "libs/orders/apps/private/libs/theme/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "ordinary otherlibs in an explicitly excluded locked archive",
    checkout: "libs/archive",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["package.json", "package-lock.json", "otherlibs/orders/src/datasource/repository.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n  - '!**/archive'\n",
    policyPackage: ".",
    nestedCwd: "otherlibs/orders/src",
    ruleNames: [],
  },
  {
    case: "ordinary source in an unnamed root-only pnpm archive",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["pnpm-lock.yaml", "src/datasource/repository.ts"],
    workspacePatterns: [],
    localWorkspace: "linkWorkspacePackages: true\n",
    nestedCwd: "src/service",
    ruleNames: [],
  },
  {
    case: "a locked pnpm workspace without a root package manifest",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["pnpm-lock.yaml", "apps/admin/package.json", "src/datasource/repository.ts"],
    localWorkspace: "packages:\n  - apps/*\n",
    policyAtExportRoot: true,
    nestedCwd: "../..",
    ruleNames: [],
  },
  {
    case: "a locked manifestless pnpm project inside Git owns its own libraries",
    checkout: "libs/worktrees/project",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../billing/src/datasource/repository",
    files: [
      "pnpm-lock.yaml",
      "packages/api/package.json",
      "libs/billing/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    localWorkspace: "packages:\n  - packages/*\n",
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a declared pnpm workspace before installing dependencies",
    checkout: "libs/project",
    source: "src/service/index.ts",
    imported: "../datasource/repository",
    files: ["packages/api/package.json", "src/datasource/repository.ts"],
    localWorkspace: "packages:\n  - packages/*\n",
    policyAtExportRoot: true,
    nestedCwd: "../..",
    ruleNames: [],
  },
  {
    case: "a root-only pnpm export before installing dependencies",
    checkout: "libs/worktrees/project",
    source: "otherlibs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: ["otherlibs/orders/src/datasource/repository.ts", "../../peer/src/index.ts"],
    workspacePatterns: [],
    localWorkspace: "packages: []\n",
    policyAtExportRoot: true,
    nestedCwd: "../../..",
    ruleNames: [],
  },
  {
    case: "an ignored policy in a real Git library cannot claim an app collection",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/src/datasource/repository.ts",
      "libs/orders/apps/private/libs/theme/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "project-policy.json",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "equivalent Git and external policies keep private app modules in their domain",
    checkout: ".",
    source: "libs/orders/apps/private/libs/format/src/index.ts",
    imported: "../../theme/src/index",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/index.ts",
      "libs/orders/apps/private/libs/theme/src/index.ts",
    ],
    enclosingGit: true,
    rootCustomPolicy: true,
    disabledNested: true,
    noDefaultPolicy: true,
    nestedCwd: ".",
    ruleNames: [],
  },
  {
    case: "an excluded private app collection does not own the Git library source",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n  - '!libs/orders'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an unrelated declaration at the root of an established Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/payments/package.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    nestedWorkspace: "packages:\n  - unrelated/*\n",
    nestedWorkspaceRoot: "libs/orders",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded layer remains part of its included library",
    checkout: ".",
    source: "libs/orders/service/libs/format/src/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!**/service/**'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded private workspace remains in its included library layer",
    checkout: ".",
    source: "libs/orders/service/libs/check/src/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/orders/service/libs/check/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!**/service/**'\n",
    nestedWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspaceRoot: "libs/orders/service",
    policyPackage: ".",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...(["domain", "service"] as const).map((includedPackage) => ({
    case: `a lock in layer-first src keeps the included ${includedPackage} package`,
    checkout: ".",
    source: "libs/orders/service/src/index.ts",
    imported: "../../../payments/datasource/src/repository",
    files: [
      includedPackage === "service"
        ? "libs/orders/service/package.json"
        : "libs/orders/package.json",
      "libs/orders/domain/src/index.ts",
      "libs/orders/service/src/package.json",
      "libs/orders/service/src/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/datasource/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      includedPackage === "service"
        ? "packages:\n  - libs/*/*\n  - '!**/service/src/**'\n"
        : "packages:\n  - libs/*\n  - '!**/service/**'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/service/src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  })),
  {
    case: "a locked service under a domain named libs stays in the included domain",
    checkout: ".",
    source: "libs/libs/service/src/index.ts",
    imported: "../../../payments/datasource/src/repository",
    files: [
      "libs/libs/package.json",
      "libs/libs/service/package.json",
      "libs/libs/service/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!libs/libs/service'\n",
    policyPackage: ".",
    nestedCwd: "libs/libs/service/src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an explicitly scoped layer policy retains the included library",
    checkout: ".",
    source: "libs/orders/service/libs/format/src/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/orders/service/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!**/service/**'\n",
    policyPackage: "libs/orders/service",
    policyFilename: "layer-policy.json",
    disabledNested: true,
    noDefaultPolicy: true,
    rootCustomPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a lock below a src-first service keeps the included package",
    checkout: ".",
    source: "libs/orders/src/service/src/index.ts",
    imported: "../../../../payments/src/datasource/src/repository",
    files: [
      "libs/orders/src/service/package.json",
      "libs/orders/src/service/src/package.json",
      "libs/orders/src/service/src/package-lock.json",
      "libs/payments/src/datasource/package.json",
      "libs/payments/src/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*/src/*\n  - '!**/service/src/**'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service/src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an independently excluded workspace retains its own included layer",
    checkout: "libs/orders/service",
    source: "libs/inventory/src/service/index.ts",
    imported: "../../../billing/src/datasource/repository",
    files: [
      "../package.json",
      "package.json",
      "pnpm-lock.yaml",
      "libs/inventory/package.json",
      "libs/inventory/src/service/package.json",
      "libs/inventory/src/service/package-lock.json",
      "libs/billing/package.json",
      "libs/billing/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - '!libs/orders/service'\n  - '!libs/orders/service/**'\n",
    localWorkspace: "packages:\n  - libs/*\n",
    policyPackage: ".",
    nestedCwd: "libs/inventory/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an excluded service stays with the included domain",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/src/service/package.json",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - '!libs/orders/src/service'\n",
    nestedWorkspaceRoot: "libs/orders",
    nestedWorkspace: "packages:\n  - src/service\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a private exclusion leaves the included locked layer in its library",
    checkout: ".",
    source: "libs/orders/service/src/index.ts",
    imported: "../../../payments/datasource/src/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/service/package.json",
      "libs/orders/service/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspaceRoot: "libs/orders",
    nestedWorkspace: "packages:\n  - unrelated/*\n  - '!service'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/service/src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...(["included", "excluded"] as const).map((hostMembership) => ({
    case: `a host-${hostMembership} service follows host membership`,
    checkout: "libs/orders/service",
    source: "src/index.ts",
    imported: "../../../payments/datasource/src/repository",
    files: [
      "../package.json",
      "package.json",
      "pnpm-lock.yaml",
      "../../payments/package.json",
      "../../payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      hostMembership === "included"
        ? "packages:\n  - libs/*\n  - libs/*/*\n"
        : "packages:\n  - libs/*\n  - '!libs/orders/service'\n  - '!libs/orders/service/**'\n",
    nestedWorkspaceRoot: "..",
    nestedWorkspace:
      hostMembership === "included"
        ? "packages:\n  - unrelated/*\n  - '!service'\n"
        : "packages:\n  - service\n",
    localWorkspace: "packages: []\n",
    policyPackage: ".",
    nestedCwd: "src",
    ruleNames:
      hostMembership === "included" ? ["no-cross-domain-import", "no-datasource-import"] : [],
  })),
  {
    case: "a direct host member remains owned below an excluded workspace root",
    checkout: "libs/orders/service",
    source: "src/index.ts",
    imported: "../../../payments/datasource/src/repository",
    files: [
      "../package.json",
      "package.json",
      "pnpm-lock.yaml",
      "src/package.json",
      "../../payments/package.json",
      "../../payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "packages:\n  - libs/*\n  - libs/orders/service/src\n  - '!libs/orders/service'\n",
    localWorkspace: "packages:\n  - src\n",
    policyPackage: ".",
    nestedCwd: "src",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "a direct host member remains owned below a lock-only project",
    checkout: "libs/archive",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "package.json",
      "package-lock.json",
      "libs/orders/package.json",
      "../payments/package.json",
      "../payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/*\n  - libs/archive/libs/*\n  - '!libs/archive'\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...(["slash", "trailing comma", "hash", "open comment"] as const).map((jsonPolicySyntax) => ({
    case: `JSON policy with ${jsonPolicySyntax} keeps Git archive ownership`,
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: jsonPolicySyntax === "hash" ? "archive#policy.json" : "archive-policy.json",
    jsonPolicySyntax,
    rootDefaultPolicy: true,
    explicitRootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  })),
  {
    case: "a linked default Git policy inherits the named archive policy",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.json",
    rootDefaultPolicy: "linked",
    explicitRootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    diagnosticLine: 1,
    ruleNames: ["no-cross-domain-import"],
  },
  ...(
    [
      "direct preset",
      "empty attributes",
      "preset alias",
      "undefined inline extends",
      "namespace property",
      "namespace key",
      "local side-effect import",
    ] as const
  ).map((archivePolicy) => ({
    case: `${archivePolicy} preserves Git archive ownership`,
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
      ...(archivePolicy === "local side-effect import" ? ["setup.mts"] : []),
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    rootDefaultPolicy: true,
    archivePolicy,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  })),
  {
    case: "a parenthesized CommonJS const export preserves archive ownership",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.cjs",
    commonJsPreset: true,
    rootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an erased namespace and local type export preserve a static default re-export",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    reexportsDefaultPolicy: true,
    rootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  ...(
    ["assignment", "alias", "typed assignment", "chained assignment", "type re-export"] as const
  ).map((importedDefaultPolicy) => ({
    case: `${importedDefaultPolicy} of an imported default keeps archive ownership`,
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    importedDefaultPolicy,
    rootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  })),
  {
    case: "a TypeScript local export alias keeps inherited archive scope",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    namedDefaultPolicy: true,
    rootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  ...(["adjacent", "root"] as const).map((linkedPolicyImport) => ({
    case: `a ${linkedPolicyImport} preset link uses the loaded module owner and format`,
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    linkedPolicyImport,
    rootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  })),
  {
    case: "TypeScript policy imports resolve encoded filenames",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive policy.mts",
    encodedPolicyImport: true,
    rootDefaultPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "a TypeScript policy spreads an inherited archive policy",
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    rootDefaultPolicy: true,
    spreadsInheritedPolicies: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  },
  ...(["literal", "constant"] as const).map((spreadsInheritedPolicies) => ({
    case: `a TypeScript ${spreadsInheritedPolicies} spread declares inherited archive ownership`,
    checkout: ".",
    source: "libs/archive/apps/admin/libs/orders/src/index.ts",
    imported: "../../../../backoffice/libs/payments/src/index",
    files: [
      "libs/archive/package.json",
      "libs/archive/src/index.ts",
      "libs/archive/apps/backoffice/libs/payments/src/index.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/archive",
    policyFilename: "archive-policy.mts",
    rootDefaultPolicy: true,
    spreadsInheritedPolicies,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-cross-domain-import"],
  })),
  ...(["extends", "re-export"] as const).map((mutatesInheritedPolicy) => ({
    case: `a modified preset via ${mutatesInheritedPolicy} discards its inherited policy`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "private-policy.mts",
    rootDefaultPolicy: true,
    mutatesInheritedPolicy,
    explicitRootDefaultPolicy: mutatesInheritedPolicy === "extends",
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  })),
  {
    case: "a replaced TypeScript extends does not claim a private Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "private-policy.mts",
    rootDefaultPolicy: true,
    explicitRootDefaultPolicy: true,
    disabledNested: true,
    overridesInheritedPolicy: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a named TypeScript import does not follow an unrelated default export",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "private-policy.mts",
    rootDefaultPolicy: true,
    explicitRootDefaultPolicy: true,
    disabledNested: true,
    usesNamedPolicyExport: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an equivalent active nested policy retains the Git library scope",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    rootDefaultPolicy: true,
    rootOwnPolicy: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "invalid inactive default policy with an explicit policy",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    noDefaultPolicy: true,
    inactivePolicyExtends: "invalid\0path",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an invalid TypeScript import path cannot abort lint",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/invalid-policy.mts\0",
    nestedCwd: undefined,
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a TypeScript JSON module cannot inherit path strings",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/json-preset.json",
    usesInvalidJsonModule: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an invalid CommonJS preset cannot claim inactive ownership",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/unloadable-policy.cjs",
    incompatibleCommonJsPolicy: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a surviving ESM export marker prevents a CommonJS preset from claiming ownership",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/module-marker.cts",
    commonJsWithModuleMarker: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "TypeScript-only syntax in a JavaScript preset cannot claim ownership",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/invalid-syntax.cjs",
    invalidJavaScriptSyntax: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  ...["enum Example { Value };", "namespace Example { export const value = 1; }"].map(
    (nonErasablePolicy) => ({
      case: `non-erasable ${nonErasablePolicy.split(" ", 1)[0]} in an inactive TypeScript preset cannot claim ownership`,
      checkout: ".",
      source: "libs/orders/src/service/index.ts",
      imported: "../datasource/repository",
      files: [
        "libs/orders/package.json",
        "libs/orders/apps/private/libs/theme/src/index.ts",
        "libs/orders/src/datasource/repository.ts",
      ],
      enclosingGit: true,
      policyPackage: "libs/orders",
      policyFilename: "library-policy.mts",
      inactivePolicyExtends: "./libs/orders/library-policy.mts",
      nonErasablePolicy,
      nestedCwd: "libs/orders/src/service",
      ruleNames: ["no-datasource-import"],
    }),
  ),
  {
    case: "an eager forward policy reference cannot claim ownership",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/library-policy.mts",
    forwardEagerPolicyReference: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a preset honors the CommonJS mode of its containing package",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/unloadable-policy.js",
    incompatibleCommonJsPolicy: true,
    commonJsPackage: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  ...(["wrapper", "dependency"] as const).map((unloadableOwnershipPreset) => ({
    case: `an unloadable ${unloadableOwnershipPreset} cannot establish policy ownership`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends:
      unloadableOwnershipPreset === "wrapper"
        ? "./libs/orders/library-policy.mts"
        : "./node_modules/owner.mts",
    unloadableOwnershipPreset,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  })),
  ...(["side effect", "named import", "named re-export"] as const).map((invalidPresetLink) => ({
    case: `a missing ${invalidPresetLink} cannot claim inactive ownership`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/library-policy.mts",
    invalidPresetLink,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  })),
  {
    case: "duplicate default exports cannot claim inactive ownership",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/duplicate-default.mjs",
    duplicateDefaultPolicy: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a legacy JSON import assertion cannot claim inactive ownership",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/legacy-policy.mjs",
    legacyJsonImport: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an incomplete TypeScript extends list cannot claim a Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.mts",
    inactivePolicyExtends: "./libs/orders/library-policy.mts",
    invalidInheritedPolicyEntries: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an invalid JSON extends array cannot claim the Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.json",
    inactivePolicyExtends: "./libs/orders/.oxlintrc.json",
    invalidInheritedPolicyEntries: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an incomplete inactive extends graph cannot claim a Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.json",
    inactivePolicyExtends: ["./libs/orders/.oxlintrc.json", "./missing-policy.json"],
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "a JSON ancestry link resolves before a parent component",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
      "policy-files/libs/orders/.oxlintrc.json",
    ],
    enclosingGit: true,
    policyPackage: ".",
    rootDefaultPolicy: true,
    rootOwnPolicy: true,
    explicitRootDefaultPolicy: true,
    inheritsThroughParentLink: true,
    disabledNested: true,
    nestedCwd: ".",
    ruleNames: ["no-datasource-import"],
  },
  ...(["JSON5-only", "invalid UTF-8", "BOM"] as const).map((invalidJsonPolicy) => ({
    case: `${invalidJsonPolicy} ancestry does not claim a Git library`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.json",
    inactivePolicyExtends: "./libs/orders/.oxlintrc.json",
    invalidJsonPolicy,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  })),
  {
    case: "inactive default policy cannot promote a Git library",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    noDefaultPolicy: true,
    inactivePolicyExtends: "./libs/orders/.oxlintrc.json",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "an external default ignores the checkout's inactive policy",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/.oxlintrc.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    projectGit: true,
    defaultPolicy: true,
    disabledNested: true,
    noDefaultPolicy: true,
    inactivePolicyExtends: "./libs/orders/.oxlintrc.json",
    nestedCwd: "../lint",
    ruleNames: ["no-datasource-import"],
  },
  ...["json", "txt"].map((extension) => ({
    case: `invalid inherited ${extension} does not claim the Git library`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      `libs/orders/invalid-policy.${extension}`,
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.json",
    inactivePolicyExtends: `./libs/orders/invalid-policy.${extension}`,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  })),
  {
    case: "inactive default policy does not inherit ownership outside Git",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    projectGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.json",
    inactiveOutsidePolicy: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "inactive policy cannot inherit through a directory link outside Git",
    checkout: "project",
    source: "libs/orders/src/service/index.ts",
    imported: "../datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/apps/private/libs/theme/src/index.ts",
      "libs/orders/src/datasource/repository.ts",
    ],
    projectGit: true,
    policyPackage: "libs/orders",
    policyFilename: "library-policy.json",
    inactiveOutsidePolicy: "directory-link",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-datasource-import"],
  },
  {
    case: "invalid ancillary YAML cannot interrupt workspace resolution",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "%YAML 1.1\n---\npackages:\n  - libs/archive\nsettings: !!omap\n  - &key duplicate: one\n  - *key : two\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "ancillary YAML mappings do not add lint warnings",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - libs/archive\nsettings:\n  ? [one, two]\n  : true\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: [],
  },
  {
    case: "duplicate workspace metadata includes alias keys",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace:
      "fieldName: &packageField packages\npackages: [unused/*]\n*packageField : [libs/archive]\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "duplicate workspace metadata does not claim an export",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\npackages:\n  - libs/archive\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "invalid peer workspace metadata does not split a Git library collection",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/package-lock.json",
      "libs/payments/pnpm-workspace.yaml",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "workspaces in a YAML package manifest are not an npm workspace marker",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/package-lock.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    yamlPackageWorkspaces: "libs/payments/package.yaml",
    policyPackage: ".",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  ...[".oxlintrc.json/notes.txt", ".oxlintrc.json"].map((policyPath) => ({
    case: `an inactive peer policy path (${policyPath}) does not hide the library`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/libs/format/src/index.ts",
      `libs/payments/${policyPath}`,
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    noDefaultPolicy: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  })),
  ...["an indexed", "a custom-source"].map((layout) => ({
    case: `an inactive default cannot hide ${layout} peer library`,
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/adapters/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/package-lock.json",
      "libs/payments/package.json",
      ...(layout === "an indexed" ? ["libs/payments/index.ts"] : []),
      "libs/payments/libs/format/src/index.ts",
      "libs/payments/.oxlintrc.json",
      "libs/payments/adapters/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "project-policy.json",
    disabledNested: true,
    noDefaultPolicy: true,
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  })),
  {
    case: "a file named libs is not a separate library collection",
    checkout: ".",
    source: "libs/orders/src/service/index.ts",
    imported: "../../../payments/src/datasource/repository",
    files: [
      "libs/orders/package.json",
      "libs/orders/package-lock.json",
      "libs/payments/package.json",
      "libs/payments/libs",
      "libs/payments/.oxlintrc.json",
      "libs/payments/src/datasource/repository.ts",
    ],
    enclosingGit: true,
    policyPackage: ".",
    policyFilename: "project-policy.json",
    nestedCwd: "libs/orders/src/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an exhausted peer scan does not prove an archive is independent",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: [
      "package.json",
      "libs/payments/src/index.ts",
      ...Array.from({ length: 513 }, (_, index) => `../candidate-${index}/placeholder.txt`),
    ],
    enclosingGit: true,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: [],
  },
  {
    case: "a private workspace in the only named layer under a Git library",
    checkout: ".",
    source: "libs/orders/service/libs/check/src/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/service/libs/check/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspaceRoot: "libs/orders/service",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "incomplete peers do not split a private workspace from a Git library",
    checkout: ".",
    source: "libs/orders/service/libs/check/src/index.ts",
    imported: "../../../../../payments/datasource/src/repository",
    files: [
      "libs/orders/service/package.json",
      "libs/orders/service/libs/check/package.json",
      "libs/payments/package.json",
      "libs/payments/datasource/src/repository.ts",
      ...Array.from({ length: 513 }, (_, index) => `libs/candidate-${index}/placeholder.txt`),
    ],
    enclosingGit: true,
    enclosingPnpmWorkspace: "packages:\n  - packages/*\n",
    nestedWorkspace: "packages:\n  - libs/*\n",
    nestedWorkspaceRoot: "libs/orders/service",
    nestedCwd: "libs/orders/service",
    ruleNames: ["no-cross-domain-import", "no-datasource-import"],
  },
  {
    case: "an enclosing pnpm declaration with more mapping entries than the metadata budget",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: `packages:\n  - libs/archive\nsettings:\n${Array.from(
      { length: 4096 },
      (_, index) => `  field-${index}: true\n`,
    ).join("")}`,
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: ["no-cross-domain-import"],
  },
  {
    case: "an enclosing pnpm declaration uses a YAML alias for its patterns",
    checkout: "libs/archive",
    source: "libs/orders/src/index.ts",
    imported: "../../payments/src/index",
    files: ["package.json", "libs/payments/src/index.ts"],
    enclosingGit: true,
    enclosingPnpmWorkspace: "memberPatterns: &members\n  - 'libs/*'\npackages: *members\n",
    policyPackage: ".",
    nestedCwd: "libs/orders/src",
    ruleNames: [],
  },
])("keeps ownership from another invocation directory for $case", (testCase) => {
  const fixture = {
    importedDefaultPolicy: undefined,
    archivePolicy: undefined,
    invalidJsonPolicy: undefined,
    invalidPresetLink: undefined,
    jsonPolicySyntax: undefined,
    linkedPolicyImport: undefined,
    mutatesInheritedPolicy: undefined,
    nonErasablePolicy: undefined,
    spreadsInheritedPolicies: undefined as boolean | "literal" | "constant" | undefined,
    unloadableOwnershipPreset: undefined,
    ...testCase,
  };
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "croco-library-boundaries-"));
  try {
    const workspace = join(directory, fixture.checkout);
    const source = join(workspace, fixture.source);
    if (fixture.enclosingGit) {
      mkdirSync(join(directory, ".git"));
    }
    if (fixture.enclosingNpmProject) {
      writeFileSync(join(directory, "package.json"), '{"name":"host","private":true}\n');
      writeFileSync(join(directory, "package-lock.json"), '{"name":"host","lockfileVersion":3}\n');
    }
    if (fixture.enclosingWorkspaces) {
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({ private: true, workspaces: fixture.enclosingWorkspaces }),
      );
    }
    if (fixture.enclosingPnpmWorkspace) {
      writeFileSync(join(directory, "pnpm-workspace.yaml"), fixture.enclosingPnpmWorkspace);
    }
    if (fixture.enclosingPnpmLink) {
      const metadata = join(directory, "metadata", "workspace.yaml");
      mkdirSync(dirname(metadata), { recursive: true });
      writeFileSync(metadata, "packages:\n  - libs/archive\n");
      symlinkSync(metadata, join(directory, "pnpm-workspace.yaml"));
    }
    if (fixture.siblingCheckout) {
      mkdirSync(join(workspace, fixture.siblingCheckout, ".git"), { recursive: true });
    }
    const imports = [fixture.imported, fixture.additionalImport]
      .flat()
      .filter((value) => value !== undefined)
      .map((value) => `export * from '${value}';\n`)
      .join("");
    for (const name of [...fixture.files, fixture.source]) {
      const file = join(workspace, name);
      mkdirSync(dirname(file), { recursive: true });
      const contents =
        name === "package.json" || name.endsWith("/package.json")
          ? JSON.stringify({
              name: name === "package.json" ? "project" : dirname(name).split("/").at(-1),
              private: true,
            })
          : /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u.test(name)
            ? '{"name":"project","lockfileVersion":3,"packages":{"":{"name":"project"}}}\n'
            : name.endsWith("/pnpm-workspace.yaml")
              ? "packages: [\n"
              : name === "pnpm-lock.yaml" || name.endsWith("/pnpm-lock.yaml")
                ? `lockfileVersion: '9.0'\nimporters:\n  .: {}\n${fixture.pnpmLockMember ? `  ${fixture.pnpmLockMember}: {}\n` : ""}`
                : name === "package.yaml" || name.endsWith("/package.yaml")
                  ? `name: ${name === "package.yaml" ? "project" : dirname(name).split("/").at(-1)}\n`
                  : name === "package.json5"
                    ? "{ name: 'project', }\n"
                    : name.endsWith("/.oxlintrc.json")
                      ? "{}\n"
                      : "export {};\n";
      writeFileSync(file, name === fixture.source ? imports : contents);
    }
    if (fixture.projectGit) {
      mkdirSync(join(workspace, ".git"));
    }
    if (fixture.yamlPackageWorkspaces) {
      writeFileSync(
        join(workspace, fixture.yamlPackageWorkspaces),
        "name: payments\nworkspaces:\n  - packages/*\n",
      );
    }
    if (fixture.nestedWorkspace) {
      const nestedRoot = fixture.nestedWorkspaceRoot
        ? join(workspace, fixture.nestedWorkspaceRoot)
        : dirname(source);
      writeFileSync(join(nestedRoot, "pnpm-workspace.yaml"), fixture.nestedWorkspace);
    }
    if (fixture.localWorkspace) {
      writeFileSync(join(workspace, "pnpm-workspace.yaml"), fixture.localWorkspace);
    }
    if (fixture.absoluteWorkspaceMember) {
      writeFileSync(
        join(workspace, "pnpm-workspace.yaml"),
        JSON.stringify({ packages: [resolve(workspace, fixture.absoluteWorkspaceMember)] }),
      );
    }
    if (fixture.linkedLibraries) {
      const outsideLibraries = join(directory, "external-libraries");
      const outsideLibrary = join(outsideLibraries, "helper", "src");
      mkdirSync(outsideLibrary, { recursive: true });
      writeFileSync(join(outsideLibrary, "index.ts"), "export {};\n");
      symlinkSync(outsideLibraries, join(workspace, fixture.linkedLibraries), "dir");
    }
    if (fixture.workspacePatterns) {
      writeFileSync(
        join(workspace, "package.json"),
        (fixture.workspaceBom ? "\uFEFF" : "") +
          JSON.stringify({
            name: fixture.workspacePackageName,
            private: true,
            workspaces: fixture.workspacePatterns,
          }),
      );
    }

    const config = fixture.policyAtExportRoot
      ? join(directory, "shared-lint-policy.json")
      : fixture.ancestorPolicy
        ? join(dirname(workspace), "policy.json")
        : fixture.policyPackage
          ? join(workspace, fixture.policyPackage, fixture.policyFilename ?? ".oxlintrc.json")
          : join(directory, "lint", fixture.defaultPolicy ? ".oxlintrc.json" : "policy.json");
    mkdirSync(dirname(config), { recursive: true });
    const policy = JSON.stringify({
      categories: { correctness: "off" },
      jsPlugins: [{ name: "@croco/oxlint-rules", specifier: pluginPath }],
      rules: {
        "@croco/oxlint-rules/no-cross-domain-import": "error",
        "@croco/oxlint-rules/no-datasource-import": "error",
      },
    });
    const usesTypeScriptPolicy = /\.m?ts$/u.test(config) || fixture.commonJsPreset;
    const rootDefaultConfig = join(
      workspace,
      usesTypeScriptPolicy ? "oxlint.config.ts" : ".oxlintrc.json",
    );
    writeFileSync(
      config,
      fixture.commonJsPreset
        ? `const policy = (${policy});\nconst preset = (policy);\nmodule.exports = (preset);\n`
        : usesTypeScriptPolicy
          ? `export default ${policy};\n`
          : policy,
    );
    if (fixture.linkedDefaultPolicy) {
      symlinkSync(config, rootDefaultConfig, "file");
    }
    if (fixture.inactiveDefaultOwnPolicy) {
      writeFileSync(rootDefaultConfig, policy);
    }
    if (fixture.inactivePolicyExtends) {
      const parents = [fixture.inactivePolicyExtends].flat();
      const parent = JSON.stringify(parents[0]);
      const extraParents = fixture.invalidInheritedPolicyEntries ? ", null" : "";
      const attributes = fixture.usesInvalidJsonModule ? ' with { type: "json" }' : "";
      if (fixture.unloadableOwnershipPreset) {
        const dependencies = join(workspace, "node_modules");
        mkdirSync(dependencies);
        if (fixture.unloadableOwnershipPreset === "dependency") {
          writeFileSync(
            resolve(workspace, parents[0]),
            'export { default } from "../libs/orders/library-policy.mts";\n',
          );
        } else {
          symlinkSync(dirname(dirname(oxlintPath)), join(dependencies, "oxlint"), "dir");
        }
      }
      if (fixture.incompatibleCommonJsPolicy) {
        writeFileSync(resolve(workspace, parents[0]), "export default {};\n");
      }
      if (fixture.commonJsWithModuleMarker) {
        writeFileSync(
          resolve(workspace, parents[0]),
          "type Marker = string;\nexport { type Marker };\nmodule.exports = {};\n",
        );
      }
      if (fixture.invalidJavaScriptSyntax) {
        writeFileSync(resolve(workspace, parents[0]), "module.exports = {} as object;\n");
      }
      if (fixture.commonJsPackage) {
        writeFileSync(
          join(workspace, "libs/orders/package.json"),
          '{"name":"orders","type":"commonjs"}\n',
        );
      }
      if (fixture.duplicateDefaultPolicy) {
        writeFileSync(resolve(workspace, parents[0]), "export default {};\nexport default {};\n");
      }
      if (fixture.legacyJsonImport) {
        const legacyPolicy = resolve(workspace, parents[0]);
        writeFileSync(join(dirname(legacyPolicy), "legacy-config.json"), "{}\n");
        writeFileSync(
          legacyPolicy,
          'import preset from "./legacy-config.json" assert { type: "json" };\nexport default { extends: [preset] };\n',
        );
      }
      if (fixture.usesInvalidJsonModule) {
        writeFileSync(
          resolve(workspace, parents[0]),
          JSON.stringify({ extends: ["./.oxlintrc.json"] }),
        );
      }
      const sideEffect =
        fixture.invalidPresetLink === "side effect" ? 'import "./missing.mts";\n' : "";
      const named = fixture.invalidPresetLink === "named import" ? ", { missing }" : "";
      const inheritedConfig =
        fixture.invalidPresetLink === "named re-export"
          ? `export { default, missing } from ${parent};\n`
          : usesTypeScriptPolicy
            ? `${sideEffect}import inheritedPolicy${named} from ${parent}${attributes};\n${
                fixture.nonErasablePolicy ? `${fixture.nonErasablePolicy}\n` : ""
              }${
                fixture.forwardEagerPolicyReference
                  ? "export default { extends: parents };\nconst parents = [inheritedPolicy];\n"
                  : fixture.unloadableOwnershipPreset === "wrapper"
                    ? 'import { defineConfig } from "oxlint" with { type: "json" };\nexport default defineConfig({ extends: [inheritedPolicy] });\n'
                    : `export default { extends: [inheritedPolicy${extraParents}] };\n`
              }`
            : fixture.invalidJsonPolicy === "JSON5-only"
              ? `{ extends: [${parent}] }`
              : JSON.stringify({
                  extends: fixture.invalidInheritedPolicyEntries ? [...parents, null] : parents,
                });
      writeFileSync(
        rootDefaultConfig,
        fixture.invalidJsonPolicy === "invalid UTF-8"
          ? Buffer.concat([Buffer.from([0x2f, 0x2f, 0xff, 0x0a]), Buffer.from(inheritedConfig)])
          : fixture.invalidJsonPolicy === "BOM"
            ? `\uFEFF${inheritedConfig}`
            : inheritedConfig,
      );
    }
    if (fixture.inactiveOutsidePolicy) {
      writeFileSync(join(dirname(workspace), "preset.json"), JSON.stringify({ extends: [config] }));
      const preset =
        fixture.inactiveOutsidePolicy === "directory-link"
          ? "./linked-policies/preset.json"
          : "../preset.json";
      if (fixture.inactiveOutsidePolicy === "directory-link") {
        symlinkSync(dirname(workspace), join(workspace, "linked-policies"), "dir");
      }
      writeFileSync(rootDefaultConfig, JSON.stringify({ extends: [preset] }));
    }
    if (
      fixture.ancestorPolicy ||
      fixture.rootDefaultPolicy ||
      (fixture.disabledNested && !fixture.noDefaultPolicy)
    ) {
      if (
        usesTypeScriptPolicy &&
        (fixture.usesNamedPolicyExport || fixture.mutatesInheritedPolicy)
      ) {
        writeFileSync(
          join(workspace, "preset.mts"),
          `import privatePolicy from ${JSON.stringify(config)};\n${
            fixture.usesNamedPolicyExport
              ? "export const checkoutPolicy = { ...privatePolicy, extends: [] };\n"
              : ""
          }export default { ...${policy}, extends: [privatePolicy] };\n`,
        );
        writeFileSync(
          rootDefaultConfig,
          fixture.mutatesInheritedPolicy
            ? `import preset from "./preset.mts";\npreset.extends = [];\n${
                fixture.mutatesInheritedPolicy === "re-export"
                  ? 'export { default } from "./preset.mts";'
                  : `export default { ...${policy}, extends: [preset] };`
              }\n`
            : 'import { checkoutPolicy } from "./preset.mts";\nexport default { extends: [checkoutPolicy] };\n',
        );
      } else if (usesTypeScriptPolicy) {
        const policyImport = fixture.linkedPolicyImport
          ? join(
              fixture.linkedPolicyImport === "root" ? workspace : dirname(config),
              "linked-preset",
            )
          : config;
        if (fixture.linkedPolicyImport) {
          symlinkSync(config, policyImport, "file");
        }
        const usesNamespace =
          fixture.archivePolicy === "namespace property" ||
          fixture.archivePolicy === "namespace key";
        const rootPolicy = usesNamespace
          ? fixture.archivePolicy === "namespace property"
            ? "export default { extends: [inheritedPolicy.default] };\n"
            : 'export default { extends: [inheritedPolicy["default"]] };\n'
          : fixture.overridesInheritedPolicy
            ? "const checkoutPolicy = { ...inheritedPolicy, extends: [] };\nexport default { extends: [inheritedPolicy], ...checkoutPolicy };\n"
            : fixture.archivePolicy === "preset alias"
              ? "const selected = inheritedPolicy;\nexport default { extends: [selected] };\n"
              : fixture.archivePolicy === "undefined inline extends"
                ? "export default { extends: [inheritedPolicy, { extends: undefined }] };\n"
                : fixture.spreadsInheritedPolicies === "literal"
                  ? 'export default { ...{ ["extends"]: [inheritedPolicy] } };\n'
                  : fixture.spreadsInheritedPolicies === "constant"
                    ? 'const base = { ["extends"]: [inheritedPolicy] };\nexport default { ...base };\n'
                    : fixture.spreadsInheritedPolicies
                      ? "const parents = [inheritedPolicy];\nexport default { extends: [...parents], ...{ settings: { inheritedPolicy: true } } };\n"
                      : fixture.namedDefaultPolicy
                        ? "export { config as default };\nconst config = { extends: [inheritedPolicy] };\n"
                        : fixture.importedDefaultPolicy === "assignment"
                          ? "export default inheritedPolicy;\n"
                          : fixture.importedDefaultPolicy === "alias"
                            ? "export { inheritedPolicy as default };\n"
                            : fixture.importedDefaultPolicy === "typed assignment"
                              ? "export default inheritedPolicy satisfies typeof inheritedPolicy;\n"
                              : fixture.importedDefaultPolicy === "type re-export"
                                ? "export type { inheritedPolicy };\nexport default inheritedPolicy;\n"
                                : fixture.importedDefaultPolicy === "chained assignment"
                                  ? "const policy = { extends: [inheritedPolicy] };\nconst exported = policy;\nexport default exported;\n"
                                  : "export default ({ extends: [inheritedPolicy] } satisfies { extends: object[] });\n";
        const specifier = JSON.stringify(
          fixture.encodedPolicyImport ? encodeURI(policyImport) : policyImport,
        );
        const prelude =
          fixture.archivePolicy === "local side-effect import" ? 'import "./setup.mts";\n' : "";
        writeFileSync(
          rootDefaultConfig,
          fixture.reexportsDefaultPolicy
            ? `declare const policyIdentity: string;\nnamespace Types.Inner { export type Marker = string; }\ntype Marker = string;\nexport { type Marker };\nexport { default, default as original } from ${specifier};\n`
            : `${prelude}import ${usesNamespace ? "* as " : ""}inheritedPolicy from ${specifier}${fixture.archivePolicy === "empty attributes" ? " with {}" : ""};\n${rootPolicy}`,
        );
      } else {
        const linkedRoot =
          fixture.rootDefaultPolicy === "linked"
            ? join(workspace, "inherited-root-policy.json")
            : undefined;
        const extendsPolicy = JSON.stringify({ extends: [config] });
        const rootPolicy =
          fixture.jsonPolicySyntax === "trailing comma"
            ? `{"extends":[${JSON.stringify(config)},],}`
            : fixture.jsonPolicySyntax === "hash"
              ? `# This "comment contains an unmatched quote and a /* marker.\n${extendsPolicy}`
              : fixture.jsonPolicySyntax === "open comment"
                ? `${extendsPolicy}\n/* comment at EOF`
                : `// Inherit the source policy.\n${extendsPolicy}`;
        writeFileSync(linkedRoot ?? rootDefaultConfig, fixture.rootOwnPolicy ? policy : rootPolicy);
        if (linkedRoot) {
          symlinkSync(linkedRoot, rootDefaultConfig, "file");
        }
      }
    }
    if (fixture.inheritsThroughParentLink) {
      const nestedPolicyDirectory = join(workspace, "policy-files", "nested");
      mkdirSync(nestedPolicyDirectory);
      symlinkSync(nestedPolicyDirectory, join(workspace, "policy-link"), "dir");
      writeFileSync(
        rootDefaultConfig,
        JSON.stringify({
          ...(JSON.parse(policy) as object),
          extends: ["./policy-link/../libs/orders/.oxlintrc.json"],
        }),
      );
    }
    const rootConfig = join(
      fixture.rootPolicyOutsideExport ? directory : workspace,
      usesTypeScriptPolicy ? "root-policy.mts" : "root-policy.json",
    );
    if (fixture.rootCustomPolicy) {
      writeFileSync(
        rootConfig,
        usesTypeScriptPolicy
          ? `import inherited from ${JSON.stringify(config)};\nconst parents = [inherited];\nconst policy = { extends: parents };\nexport default policy;\n`
          : JSON.stringify({ extends: [config] }),
      );
    }

    const workingDirectories =
      fixture.nestedCwd === undefined
        ? [workspace]
        : [workspace, join(workspace, fixture.nestedCwd)];
    if (fixture.useInvocationParentPolicy) {
      mkdirSync(workingDirectories[1], { recursive: true });
    }
    for (const [index, cwd] of workingDirectories.entries()) {
      // Oxlint's JSON formatter renders relative display paths with forward slashes.
      const displaySource = resolve(cwd, relative(cwd, source).replaceAll("\\", "/"));
      const expected = fixture.ruleNames.map((ruleName) => [
        `@croco/oxlint-rules(${ruleName})`,
        displaySource,
      ]);
      const useDefaultPolicy =
        fixture.linkedDefaultPolicy ||
        (fixture.defaultPolicy &&
          (cwd === dirname(config) || (fixture.useInvocationParentPolicy && index === 1))) ||
        (fixture.rootDefaultPolicy && index === 0);
      const selectedConfig = fixture.explicitRootDefaultPolicy
        ? rootDefaultConfig
        : fixture.rootCustomPolicy && (index === 0 || fixture.rootCustomPolicyEveryRun)
          ? rootConfig
          : config;
      const configArgs = useDefaultPolicy ? [] : ["-c", selectedConfig];
      if (fixture.ancestorPolicy || fixture.disabledNested) {
        configArgs.push("--disable-nested-config");
      }
      if (fixture.noIgnore) {
        configArgs.push("--no-ignore");
      }
      const result = spawnSync(
        process.execPath,
        [oxlintPath, "-f", "json", ...configArgs, source],
        { cwd, encoding: "utf8", timeout: OXLINT_TIMEOUT_MS },
      );
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      const { diagnostics } = JSON.parse(result.stdout) as {
        diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
      };
      const reports = diagnostics.map(({ code, filename }) => [code, resolve(cwd, filename)]);
      expect(reports.sort(), cwd).toEqual(expected);
      if (fixture.diagnosticLine !== undefined) {
        expect(
          diagnostics.map(({ labels }) => labels[0]?.span.line),
          cwd,
        ).toEqual([fixture.diagnosticLine]);
      }
      expect(result.status).toBe(expected.length ? 1 : 0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("refreshes workspace ownership when a same-size manifest changes", () => {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "croco-library-boundaries-"));
  try {
    const archive = join(workspace, "libs/archive");
    const source = join(archive, "libs/orders/src/index.ts");
    const target = join(archive, "libs/payments/src/index.ts");
    mkdirSync(join(workspace, ".git"));
    for (const file of [source, target]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "export {};\n");
    }
    writeFileSync(join(archive, "package.json"), '{"name":"archive"}\n');
    const manifest = join(workspace, "package.json");
    writeFileSync(manifest, '{"name":"host","workspaces":["libs/*"]}\n');
    expect(findWorkspaceRoot(source, workspace)).toBe(workspace);
    writeFileSync(manifest, '{"name":"host","workspaces":["apps/*"]}\n');
    expect(findWorkspaceRoot(source, workspace)).toBe(archive);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

type BoundaryCase = [
  checkout: string,
  invocation: "root" | "inside" | "outside" | "policy",
  configName: string,
  inlineConfig?: string,
  additionalConfig?: string,
  disableNestedConfig?: boolean,
  hasGit?: boolean,
  layout?: string,
];

it.each<BoundaryCase>([
  ["project", "root", ".oxlintrc.json"],
  ["libs/worktrees/service/project", "root", ".oxlintrc.json"],
  ["libs/worktrees/service/project", "inside", ".oxlintrc.json"],
  ["libs/worktrees/service/project", "outside", ".oxlintrc.json"],
  ["project", "inside", "custom-lint-policy.json"],
  ["project", "inside", "custom-lint-policy.json", "-c"],
  ["libs/worktrees/service/project", "inside", "custom-lint-policy.json", "-c="],
  ["libs/worktrees/service/project", "outside", "custom-lint-policy.json", "--config="],
  ["project", "root", ".oxlintrc.json", undefined, "templates/addon/libs/orders/.oxlintrc.json"],
  [
    "libs/worktrees/service/project",
    "inside",
    ".oxlintrc.json",
    "-c=",
    "templates/addon/libs/orders/nested-lint-policy.json",
  ],
  [
    "libs/worktrees/service/project",
    "root",
    ".oxlintrc.json",
    undefined,
    "templates/addon/libs/orders/.oxlintrc.json",
    true,
  ],
  ["project", "root", ".oxlintrc.json", undefined, "templates/addon/libs/.oxlintrc.json"],
  ["libs/worktrees/service/project", "inside", ".oxlintrc.json", "-c=", "shared"],
  ["project", "inside", "templates/addon/libs/.oxlintrc.json", "-c="],
  ["project", "root", "templates/addon/libs/.oxlintrc.json", undefined, undefined, false, false],
  [
    "libs/worktrees/service/project",
    "inside",
    "templates/addon/libs/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
  ],
  [
    "libs/worktrees/service/project",
    "inside",
    "templates/addon/libs/orders/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
  ],
  [
    "libs/worktrees/service/project",
    "policy",
    "templates/addon/libs/orders/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "inner-libs",
  ],
  [
    "libs/worktrees/service/project",
    "outside",
    ".oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "non-library",
  ],
  ["libs/project", "outside", ".oxlintrc.json", "-c=", undefined, false, false, "pnpm-workspace"],
  ["libs/project", "outside", ".oxlintrc.json", "-c=", undefined, false, false],
  [
    "libs/worktrees/service/project",
    "inside",
    "templates/addon/libs/orders/src/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
  ],
  [
    "project",
    "inside",
    "templates/addon/libs/orders/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "layer-first",
  ],
  ["libs/tool", "outside", ".oxlintrc.json", "-c=", "shared", false, false],
  ["libs", "root", ".oxlintrc.json", undefined, undefined, false, false, "root-named-libs"],
  [
    "project",
    "inside",
    "templates/addon/libs/orders/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "layer-first-inner",
  ],
  ["libs/tool", "outside", ".oxlintrc.json", "-c=", "shared", false, false, "parent-default"],
  [
    "libs/archives/src/domain/project",
    "inside",
    "templates/addon/libs/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
  ],
  [
    "libs/archives/src/domain/project",
    "inside",
    "root-policy.json",
    "--config=",
    "templates/addon/libs/orders/.oxlintrc.json",
    false,
    false,
    "root-with-nested-policy",
  ],
  [
    "libs/worktrees/service/project",
    "inside",
    "templates/addon/libs/orders/src/libs/.oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "private-policy",
  ],
  [
    "project",
    "root",
    ".oxlintrc.json",
    undefined,
    "apps/admin/.oxlintrc.json",
    true,
    true,
    "nested-app",
  ],
  [
    "project",
    "root",
    ".oxlintrc.json",
    undefined,
    "apps/admin/.oxlintrc.json",
    false,
    false,
    "nested-app",
  ],
  [
    "project",
    "inside",
    ".oxlintrc.json",
    "--config=",
    "apps/admin/.oxlintrc.json",
    true,
    false,
    "nested-app-explicit",
  ],
  [
    "project",
    "inside",
    ".oxlintrc.json",
    "-c=",
    "apps/admin/.oxlintrc.json",
    false,
    true,
    "nested-app-explicit",
  ],
  [
    "project",
    "policy",
    "templates/addon/libs/oxlint.config.ts",
    undefined,
    undefined,
    false,
    false,
    "native-policy",
  ],
  [
    "project",
    "inside",
    "templates/addon/libs/.oxlintrc.json",
    undefined,
    undefined,
    true,
    false,
    "native-policy",
  ],
  [
    "project",
    "root",
    "templates/addon/libs/.oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "direct-layer",
  ],
  [
    "project",
    "root",
    "templates/addon/libs/orders/src/libs/ui/src/.oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "private-deep-policy",
  ],
  [
    "project",
    "root",
    "templates/addon/libs/orders/.oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "direct-layer",
  ],
  [
    "project",
    "root",
    "templates/addon/libs/orders/ui/.oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "direct-layer-policy",
  ],
  [
    "project",
    "root",
    ".oxlintrc.json",
    undefined,
    "apps/admin/.oxlintrc.json",
    false,
    true,
    "nested-app",
  ],
  [
    "project",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-only-policy",
  ],
  [
    "libs/worktrees/project",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-only-policy",
  ],
  [
    "libs/worktrees/project",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-direct-layer",
  ],
  [
    "libs/worktrees/project",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-deep-layer",
  ],
  [
    "libs/worktrees/src",
    "outside",
    ".oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "external-direct-collection",
  ],
  [
    "libs/worktrees/project",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-non-library",
  ],
  [
    "libs/worktrees/project",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-otherlibs",
  ],
  [
    "libs/worktrees/src",
    "outside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-otherlibs",
  ],
  [
    "project",
    "root",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-sibling-policy",
  ],
  [
    "libs/worktrees/project",
    "inside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-sibling-policy",
  ],
  [
    "project",
    "root",
    ".oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "private-inherited-policy",
  ],
  [
    "libs/project",
    "outside",
    ".oxlintrc.json",
    "-c=",
    undefined,
    false,
    false,
    "private-root-policy",
  ],
  [
    "libs/project",
    "root",
    ".oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "private-root-policy",
  ],
  [
    "libs/worktrees/project",
    "outside",
    ".oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "external-deep-default",
  ],
  [
    "libs/worktrees/project",
    "inside",
    "shared-lint-policy.json",
    "-c=",
    undefined,
    false,
    false,
    "external-deep-sibling",
  ],
  [
    "libs/worktrees/project",
    "outside",
    ".oxlintrc.json",
    undefined,
    undefined,
    false,
    false,
    "external-default-non-library",
  ],
  ["libs/project", "root", ".oxlintrc.json", undefined, undefined, false, false, "top-level-src"],
  ["project", "root", ".oxlintrc.json", undefined, undefined, false, false, "top-level-src"],
])(
  "checks %s from %s with %s (case %#)",
  (
    checkout,
    invocation,
    configName,
    inlineConfig,
    additionalConfig,
    disableNestedConfig,
    hasGit = true,
    layout,
  ) => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "croco-library-boundaries-"));
    const workspace = join(directory, checkout);
    const configRoot =
      layout === "external-sibling-policy" || layout === "external-deep-sibling"
        ? join(directory, "lint")
        : layout?.startsWith("external-")
          ? directory
          : workspace;
    const config = join(configRoot, configName);
    const isNestedApp = layout === "nested-app" || layout === "nested-app-explicit";
    const isPrivatePolicy = layout?.startsWith("private-");
    const isDeepDirectLayer = layout?.startsWith("external-deep-");
    const isDirectLayer =
      layout === "direct-layer" ||
      layout === "direct-layer-policy" ||
      layout === "external-direct-layer" ||
      isDeepDirectLayer;
    const orders = isNestedApp
      ? "apps/admin/libs/orders"
      : layout === "external-direct-collection" || layout === "private-root-policy"
        ? "libs/orders"
        : "templates/addon/libs/orders";
    const hasInnerLibs =
      additionalConfig || layout === "inner-libs" || layout === "layer-first-inner";
    const isNonLibrary =
      layout === "non-library" ||
      layout === "root-named-libs" ||
      layout === "external-non-library" ||
      layout === "external-default-non-library" ||
      layout === "external-otherlibs" ||
      layout === "top-level-src";
    const isLayerFirst = layout === "layer-first" || layout === "layer-first-inner";
    const appSource =
      layout === "root-named-libs" ||
      layout === "external-non-library" ||
      layout === "external-default-non-library"
        ? "apps/api/src"
        : layout === "external-otherlibs"
          ? "otherlibs/orders/src"
          : layout === "top-level-src"
            ? "src"
            : "apps";
    const source = isNonLibrary
      ? appSource
      : isDirectLayer
        ? orders
        : hasInnerLibs
          ? `${orders}/src/libs`
          : `${orders}/src`;
    const parent = hasInnerLibs || isDeepDirectLayer ? "../" : "";
    const layerSubdirectory = isDeepDirectLayer ? "/features" : "";
    const layerSource = hasInnerLibs ? "src/libs" : "src";
    const ui = isPrivatePolicy
      ? `${orders}/src/libs/ui/src/entry.ts`
      : isLayerFirst
        ? `${orders}/ui/${layerSource}/entry.ts`
        : `${source}/ui${layerSubdirectory}/entry.ts`;
    const service = isPrivatePolicy
      ? `${orders}/src/libs/service/src/entry.ts`
      : isLayerFirst
        ? `${orders}/service/${layerSource}/entry.ts`
        : `${source}/service${layerSubdirectory}/entry.ts`;
    const paymentImport = isPrivatePolicy
      ? "../../../../../payments/src/payment"
      : isNestedApp
        ? `${parent}../../../../../../libs/payments/src/payment`
        : isDirectLayer
          ? `${parent}../../payments/src/payment`
          : `${parent}../../../payments/src/payment`;
    const datasourceImport =
      layout === "root-named-libs"
        ? "../../../../libs/orders/src/datasource/repository"
        : isPrivatePolicy
          ? "../../../../src/datasource/repository"
          : isLayerFirst
            ? `${parent}../../datasource/src/repository`
            : `${parent}../datasource/repository`;
    try {
      mkdirSync(dirname(join(workspace, ui)), { recursive: true });
      mkdirSync(dirname(join(workspace, service)), { recursive: true });
      mkdirSync(configRoot, { recursive: true });
      if (hasGit) {
        mkdirSync(join(workspace, ".git"));
      }
      if (layout === "pnpm-workspace") {
        writeFileSync(join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
      }
      const targets = [[service, datasourceImport]];
      if (!isNonLibrary) {
        targets.push([ui, paymentImport]);
      }
      for (const [source, target] of targets) {
        const modulePath = resolve(workspace, dirname(source), `${target}.ts`);
        mkdirSync(dirname(modulePath), { recursive: true });
        writeFileSync(modulePath, "export {};\n");
      }
      const policy = JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: [{ name: "@croco/oxlint-rules", specifier: pluginPath }],
        rules: {
          "@croco/oxlint-rules/no-cross-domain-import": "error",
          "@croco/oxlint-rules/no-datasource-import": "error",
        },
      });
      writeFileSync(config, configName.endsWith(".ts") ? `export default ${policy};\n` : policy);
      if (layout === "private-deep-policy" || layout === "direct-layer-policy") {
        writeFileSync(join(workspace, dirname(service), ".oxlintrc.json"), policy);
      }
      writeFileSync(
        join(workspace, ui),
        `import '${paymentImport}';\nimport '${datasourceImport}';\n`,
      );
      writeFileSync(join(workspace, service), `export * from '${datasourceImport}';\n`);

      const extraConfig =
        additionalConfig === "shared"
          ? join(
              directory,
              layout === "parent-default" ? ".oxlintrc.json" : "shared-lint-policy.json",
            )
          : additionalConfig
            ? join(workspace, additionalConfig)
            : config;
      if (additionalConfig) {
        writeFileSync(extraConfig, JSON.stringify({ extends: [config] }));
      }
      const selectsRootPolicy =
        layout === "root-with-nested-policy" || layout === "nested-app-explicit";
      const selectedConfig = selectsRootPolicy ? config : extraConfig;

      const workingDirectories = {
        root: workspace,
        inside: dirname(join(workspace, ui)),
        outside: directory,
        policy: dirname(selectedConfig),
      };
      const cwd = workingDirectories[invocation];
      const configArgs = inlineConfig
        ? [`${inlineConfig}${selectedConfig}`]
        : ["-c", selectedConfig];
      const useSharedDefault =
        layout === "external-deep-default" || layout === "external-default-non-library";
      const args =
        invocation === "root" && layout !== "external-sibling-policy"
          ? [ui, service]
          : layout === "native-policy" || useSharedDefault
            ? [join(workspace, ui), join(workspace, service)]
            : [...configArgs, "-A=correctness", join(workspace, ui), join(workspace, service)];
      const flags = disableNestedConfig ? ["--disable-nested-config"] : [];
      const result = spawnSync(process.execPath, [oxlintPath, "-f", "json", ...flags, ...args], {
        cwd,
        encoding: "utf8",
        timeout: OXLINT_TIMEOUT_MS,
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      const output = JSON.parse(result.stdout) as {
        diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
      };
      const expected = isNonLibrary
        ? []
        : [
            ["@croco/oxlint-rules(no-cross-domain-import)", join(workspace, ui), 1],
            ["@croco/oxlint-rules(no-datasource-import)", join(workspace, service), 1],
          ];
      expect(
        output.diagnostics.map(({ code, filename, labels }) => [
          code,
          resolve(cwd, filename),
          labels[0]?.span.line,
        ]),
      ).toEqual(expect.arrayContaining(expected));
      expect(output.diagnostics).toHaveLength(expected.length);
      expect(result.status).toBe(isNonLibrary ? 0 : 1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
