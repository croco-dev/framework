// Release gates count only files that both Changesets readers accept. changesets/action decides between
// versioning and publishing with @changesets/read 0.6.7, which skips dotfiles and README.md in any case, so
// those files do not stop a publish. `changeset version` uses @changesets/read 1.0.1, which also skips
// AGENTS.md, CLAUDE.md and GEMINI.md, so those files never version the package they name.
// Bumping either pin below must re-check both readers' skip rules against this filter.
export const MIRRORED_CHANGESETS_ACTION_REF = "a45c4d594aa4e2c509dc14a9f2b3b67ba3780d0d";
export const MIRRORED_CHANGESET_VERSION_READER = "@changesets/read@1.0.1";

const IGNORED_CHANGESET_FILE_NAMES: readonly (string | RegExp)[] = [
  /^README\.md$/i,
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
];

export function isChangesetFileName(name: string): boolean {
  return (
    !name.startsWith(".") &&
    name.endsWith(".md") &&
    !IGNORED_CHANGESET_FILE_NAMES.some((pattern) =>
      typeof pattern === "string" ? pattern === name : pattern.test(name),
    )
  );
}
