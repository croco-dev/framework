// Release gates count only files that both Changesets readers accept: changesets/action decides between
// versioning and publishing with @changesets/read 0.6.7 (skips dotfiles and README.md in any case), and
// `changeset version` uses @changesets/read 1.0.1 (also skips AGENTS.md, CLAUDE.md, GEMINI.md). A file
// either reader skips neither stops a publish nor versions the package it names.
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
