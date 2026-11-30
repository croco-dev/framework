import { parseArgs } from "node:util";
import type { ParseArgsOptionsConfig } from "node:util";

export function parseContractCommandArgs<T extends ParseArgsOptionsConfig>(
  args: readonly string[],
  options: T,
) {
  try {
    const { values, positionals, tokens } = parseArgs({
      args: normalizeSeparatePathValues(args, options),
      options,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });

    const paths = new Map<string, string>();
    for (const token of tokens) {
      if (token.kind !== "option" || token.value === undefined) continue;
      if (token.value === "") {
        return {
          kind: "invalid",
          message: `Option ${token.rawName} requires a nonempty value.`,
        } as const;
      }
      if (!paths.has(token.name)) paths.set(token.name, token.value);
    }

    return { kind: "parsed", values, positionals, paths } as const;
  } catch (error) {
    return {
      kind: "invalid",
      message: error instanceof Error ? error.message : String(error),
    } as const;
  }
}

function normalizeSeparatePathValues(
  args: readonly string[],
  options: ParseArgsOptionsConfig,
): string[] {
  const normalized = [...args];
  for (let index = 0; index < normalized.length; index += 1) {
    const flag = normalized[index];
    if (flag === "--") break;
    if (!flag?.startsWith("--") || options[flag.slice(2)]?.type !== "string") continue;

    const value = normalized[index + 1];
    if (value?.startsWith("-") && !value.startsWith("--")) {
      normalized.splice(index, 2, `${flag}=${value}`);
    }
  }
  return normalized;
}
