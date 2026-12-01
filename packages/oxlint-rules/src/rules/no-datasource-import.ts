import path from "node:path";
import type { Rule } from "eslint";
import type { ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration } from "estree";
import { findWorkspaceRoot, getLibPathParts, isDatasourcePath } from "./libraryPath.ts";

const RESTRICTED_LAYERS = ["domain", "service", "application"] as const;

type RestrictedLayer = (typeof RESTRICTED_LAYERS)[number];

const getRestrictedLayer = (pathRest: string): RestrictedLayer | null => {
  const segments = pathRest.split("/");
  for (const layer of RESTRICTED_LAYERS) {
    if (segments.includes(layer)) {
      return layer;
    }
  }

  return null;
};

const rule: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow importing datasource from domain/service/application layers",
    },
    messages: {
      noDatasourceImport: "Datasource layer cannot be imported from {{layer}} layer.",
    },
    schema: [],
  },
  create(context) {
    const sourcePath = path.resolve(context.cwd, context.filename);
    const sourceDirectory = path.dirname(sourcePath);
    let workspaceRoot: string | undefined;
    const checkSource = (
      node: ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration,
    ): void => {
      const sourceValue = node.source?.value;
      if (typeof sourceValue !== "string" || !sourceValue.startsWith(".")) {
        return;
      }

      workspaceRoot ??= findWorkspaceRoot(sourcePath, context.cwd);
      const sourceParts = getLibPathParts(workspaceRoot, sourcePath);
      const currentLayer = sourceParts && getRestrictedLayer(sourceParts[1]);
      if (!currentLayer) {
        return;
      }

      const targetParts = getLibPathParts(
        workspaceRoot,
        path.resolve(sourceDirectory, sourceValue),
      );
      if (!targetParts || !isDatasourcePath(targetParts[1])) {
        return;
      }

      context.report({
        node,
        messageId: "noDatasourceImport",
        data: {
          layer: currentLayer,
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
