import path from "node:path";
import type { Rule } from "eslint";
import type { ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration } from "estree";
import { findWorkspaceRoot, getLibPathParts, isDatasourcePath } from "./libraryPath.ts";

const SHARED_DOMAIN = "shared";

const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow cross-domain imports in DDD architecture",
    },
    messages: {
      crossDomainImport:
        'Cross-domain imports are not allowed. Cannot import from "{{targetDomain}}" into "{{sourceDomain}}".',
    },
    schema: [],
  },
  create(context) {
    const sourcePath = path.resolve(context.cwd, context.filename);
    const workspaceRoot = findWorkspaceRoot(sourcePath, context.cwd);
    const sourceParts = getLibPathParts(workspaceRoot, sourcePath);
    if (!sourceParts) {
      return {};
    }

    const [sourceDomain, sourceRest] = sourceParts;
    const sourceIsDatasource = isDatasourcePath(sourceRest);
    const sourceDirectory = path.dirname(sourcePath);
    const checkSource = (
      node: ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration,
    ): void => {
      const sourceValue = node.source?.value;
      if (typeof sourceValue !== "string" || !sourceValue.startsWith(".")) {
        return;
      }

      const targetParts = getLibPathParts(
        workspaceRoot,
        path.resolve(sourceDirectory, sourceValue),
      );

      if (!targetParts) {
        return;
      }

      const [targetDomain, targetRest] = targetParts;
      const targetIsDatasource = isDatasourcePath(targetRest);

      if (sourceDomain === targetDomain || targetDomain === SHARED_DOMAIN) {
        return;
      }

      if (sourceIsDatasource && targetIsDatasource) {
        return;
      }

      context.report({
        node,
        messageId: "crossDomainImport",
        data: {
          sourceDomain,
          targetDomain,
        },
      });
    };

    return {
      ImportDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
    };
  },
};

export default rule;
