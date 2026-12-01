import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const pluginPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const oxlintPath = fileURLToPath(
  new URL("../../../../node_modules/oxlint/bin/oxlint", import.meta.url),
);

it.each([
  ["project", "root", ".oxlintrc.json"],
  ["libs/worktrees/service/project", "root", ".oxlintrc.json"],
  ["libs/worktrees/service/project", "inside", ".oxlintrc.json"],
  ["libs/worktrees/service/project", "outside", ".oxlintrc.json"],
  ["project", "inside", "custom-lint-policy.json"],
  ["project", "inside", "custom-lint-policy.json", "-c"],
  ["libs/worktrees/service/project", "inside", "custom-lint-policy.json", "-c="],
  ["libs/worktrees/service/project", "outside", "custom-lint-policy.json", "--config="],
  ["project", "root", ".oxlintrc.json", undefined, ".oxlintrc.json"],
  ["libs/worktrees/service/project", "inside", ".oxlintrc.json", "-c=", "nested-lint-policy.json"],
  ["libs/worktrees/service/project", "root", ".oxlintrc.json", undefined, ".oxlintrc.json", true],
] as const)(
  "checks %s from %s with %s (case %#)",
  (checkout, invocation, configName, inlineConfig, nestedConfigName, disableNestedConfig) => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "croco-library-boundaries-"));
    const workspace = join(directory, checkout);
    const config = join(workspace, configName);
    const orders = "templates/addon/libs/orders";
    const source = nestedConfigName ? `${orders}/src/libs` : `${orders}/src`;
    const parent = nestedConfigName ? "../" : "";
    const ui = `${source}/ui/entry.ts`;
    const service = `${source}/service/entry.ts`;
    try {
      mkdirSync(dirname(join(workspace, ui)), { recursive: true });
      mkdirSync(dirname(join(workspace, service)), { recursive: true });
      writeFileSync(
        config,
        JSON.stringify({
          categories: { correctness: "off" },
          jsPlugins: [{ name: "@croco/oxlint-rules", specifier: pluginPath }],
          rules: {
            "@croco/oxlint-rules/no-cross-domain-import": "error",
            "@croco/oxlint-rules/no-datasource-import": "error",
          },
        }),
      );
      writeFileSync(
        join(workspace, ui),
        `import '${parent}../../../payments/src/payment';\nimport '${parent}../datasource/repository';\n`,
      );
      writeFileSync(
        join(workspace, service),
        `export * from '${parent}../datasource/repository';\n`,
      );

      const selectedConfig = nestedConfigName ? join(workspace, orders, nestedConfigName) : config;
      if (nestedConfigName) {
        writeFileSync(selectedConfig, JSON.stringify({ extends: [config] }));
      }

      const cwd =
        invocation === "root"
          ? workspace
          : invocation === "inside"
            ? dirname(join(workspace, ui))
            : directory;
      const configArgs = inlineConfig
        ? [`${inlineConfig}${selectedConfig}`]
        : ["-c", selectedConfig];
      const args =
        invocation === "root"
          ? [ui, service]
          : [...configArgs, "-A=correctness", join(workspace, ui), join(workspace, service)];
      const flags = disableNestedConfig ? ["--disable-nested-config"] : [];
      const result = spawnSync(process.execPath, [oxlintPath, "-f", "json", ...flags, ...args], {
        cwd,
        encoding: "utf8",
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      const output = JSON.parse(result.stdout) as {
        diagnostics: { code: string; filename: string }[];
      };
      expect(
        output.diagnostics.map(({ code, filename }) => [code, resolve(cwd, filename)]),
      ).toEqual(
        expect.arrayContaining([
          ["@croco/oxlint-rules(no-cross-domain-import)", join(workspace, ui)],
          ["@croco/oxlint-rules(no-datasource-import)", join(workspace, service)],
        ]),
      );
      expect(output.diagnostics).toHaveLength(2);
      expect(result.status).toBe(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
