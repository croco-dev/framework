import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { buildCommentBody, run } from "../post-benchmark-comment.mjs";

const ZERO_WIDTH_SPACE = "\u200b";
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const SHA = "1234567890abcdef";

function decodeReferences(markdown: string): string {
  return markdown.replaceAll(/&#(\d+);/g, (_reference, code: string) =>
    String.fromCharCode(Number(code)),
  );
}

function visibleText(markdown: string): string {
  return decodeReferences(markdown).replaceAll(ZERO_WIDTH_SPACE, "");
}

function benchmarkRowCells(body: string, benchmarkIndex = 0): string[] {
  const rows = body.split("\n").filter((line) => line.startsWith("| ") && line.includes("ms |"));
  const row = rows[benchmarkIndex];
  if (row === undefined) throw new Error(`Missing benchmark row ${benchmarkIndex}`);
  return row
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

function gateFailureItems(body: string): string[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
}

function expectPlainText(markdown: string, original: string): void {
  expect(markdown.replaceAll(/&#\d+;/g, "")).not.toMatch(ASCII_PUNCTUATION);
  expect(visibleText(markdown)).toBe(original);
}

describe("post-benchmark-comment.mjs", () => {
  it("includes gate failures and an explicit empty-report row", () => {
    const body = buildCommentBody(
      {
        allPassed: false,
        gateFailures: ["No benchmark reports were collected."],
        reports: [],
      },
      SHA,
    );

    expect(body).toContain("### Gate failures");
    expect(gateFailureItems(body).map(visibleText)).toEqual([
      "No benchmark reports were collected.",
    ]);
    expect(body).toContain(
      "| _No benchmark rows collected_ | - | - | - | - | ❌ | Check workflow logs. |",
    );
  });

  it("marks either threshold or baseline skip as a warning and includes the reason", () => {
    const body = buildCommentBody(
      {
        allPassed: false,
        reports: [
          {
            name: "Example benchmark",
            p75: 1,
            threshold: 2,
            baselineStatus: "skip",
            thresholdStatus: "pass",
            baselineSkipReason: "No baseline defined in benchmarks/baseline.json.",
          },
        ],
      },
      SHA,
    );

    expect(benchmarkRowCells(body).map(visibleText)).toEqual([
      "Example benchmark",
      "1.0ms",
      "2.0ms",
      "-",
      "-",
      "⚠️",
      "No baseline defined in benchmarks/baseline.json.",
    ]);
  });

  it("keeps ordinary benchmark names readable", () => {
    const names = [
      "container.resolve",
      "router match (static)",
      "cold-start: create app",
      "p75 [warm] #2",
    ];
    const body = buildCommentBody(
      { allPassed: true, reports: names.map((name) => ({ name, p75: 1 })) },
      SHA,
    );

    expect(
      names.map((_name, index) => visibleText(benchmarkRowCells(body, index)[0] ?? "")),
    ).toEqual(names);
  });

  it("renders link, image, code, emphasis, HTML and autolink syntax from benchmark artifacts as plain text", () => {
    const name = "[container.resolve](https://example.com/a) ![x](https://example.com/p.png)";
    const thresholdSkipReason =
      "see https://example.com/b, HTTP://EXAMPLE.COM, WWW.example.com and `details` *now* __here__ ~~old~~ <img src=x>";
    const baselineSkipReason = String.raw`\[escaped\](https://example.com) &#64;encoded &amp; &#8203;`;
    const gateFailures = [
      "[Re-run required](https://example.com/oauth)",
      "# heading > quote 1. item | cell",
    ];
    const body = buildCommentBody(
      {
        allPassed: false,
        gateFailures,
        reports: [
          { name, p75: 1, thresholdStatus: "skip", thresholdSkipReason, baselineSkipReason },
        ],
      },
      SHA,
    );

    const cells = benchmarkRowCells(body);
    expect(cells).toHaveLength(7);
    expectPlainText(cells[0] ?? "", name);
    const notes = (cells[6] ?? "").split("<br>");
    expect(notes).toHaveLength(2);
    expectPlainText(notes[0] ?? "", thresholdSkipReason);
    expectPlainText(notes[1] ?? "", baselineSkipReason);
    const failures = gateFailureItems(body);
    expect(failures).toHaveLength(gateFailures.length);
    failures.forEach((failure, index) => expectPlainText(failure, gateFailures[index] ?? ""));
  });

  it("breaks GitHub mention, email and issue reference sigils from benchmark artifacts", () => {
    const name = "Ping @maintainers about #1";
    const gateFailure = "see croco-dev/framework#2, GH-3, gh-4, @org/team and user@example.com";
    const body = buildCommentBody(
      {
        allPassed: false,
        gateFailures: [gateFailure],
        reports: [{ name, p75: 1, thresholdStatus: "fail" }],
      },
      SHA,
    );

    const artifactText = [benchmarkRowCells(body)[0] ?? "", ...gateFailureItems(body)];
    for (const text of artifactText) {
      expect(decodeReferences(text)).not.toMatch(/[#@](?!\u200b)|gh-(?!\u200b)/i);
    }
    expect(artifactText.map(visibleText)).toEqual([name, gateFailure]);
  });

  it("keeps every line ending inside a single table row or list item", () => {
    const body = buildCommentBody(
      {
        allPassed: false,
        gateFailures: ["first\r# second\r\n> third\n- fourth\u2028fifth"],
        reports: [
          { name: "row\rbreak", p75: 1, thresholdStatus: "skip", thresholdSkipReason: "a\r\n\tb" },
        ],
      },
      SHA,
    );

    expect(gateFailureItems(body).map(visibleText)).toEqual([
      "first # second > third - fourth fifth",
    ]);
    const cells = benchmarkRowCells(body);
    expect(visibleText(cells[0] ?? "")).toBe("row break");
    expect(visibleText(cells[6] ?? "")).toBe("a b");
  });

  it("revalidates the live pull request revision before any comment write", async () => {
    const fixtureDir = mkdtempSync(resolve(tmpdir(), "benchmark-comment-"));
    const resultPath = resolve(fixtureDir, "benchmark-result.json");
    writeFileSync(resultPath, JSON.stringify({ allPassed: true, reports: [] }));
    const paginate = vi.fn();
    const updateComment = vi.fn();
    const createComment = vi.fn();
    const github = {
      paginate,
      rest: {
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              state: "open",
              base: { ref: "trunk", repo: { full_name: "croco/framework" } },
              head: { sha: "b".repeat(40) },
            },
          }),
        },
        issues: { listComments: vi.fn(), updateComment, createComment },
      },
    };

    try {
      await expect(
        run({
          github,
          owner: "croco",
          repo: "framework",
          issueNumber: 123,
          sha: "a".repeat(40),
          resultPath,
        }),
      ).rejects.toThrow("stale or ineligible pull request revision");
      expect(paginate).not.toHaveBeenCalled();
      expect(updateComment).not.toHaveBeenCalled();
      expect(createComment).not.toHaveBeenCalled();
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it("ignores a user-authored marker and creates the trusted workflow comment", async () => {
    const fixtureDir = mkdtempSync(resolve(tmpdir(), "benchmark-comment-"));
    const resultPath = resolve(fixtureDir, "benchmark-result.json");
    const sha = "a".repeat(40);
    writeFileSync(resultPath, JSON.stringify({ allPassed: true, reports: [] }));
    const updateComment = vi.fn();
    const createComment = vi.fn();
    const github = {
      paginate: vi.fn().mockResolvedValue([
        {
          id: 1,
          body: "<!-- benchmark-results -->",
          user: { login: "contributor", type: "User" },
        },
      ]),
      rest: {
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              state: "open",
              base: { ref: "trunk", repo: { full_name: "croco/framework" } },
              head: { sha },
            },
          }),
        },
        issues: { listComments: vi.fn(), updateComment, createComment },
      },
    };

    try {
      await run({
        github,
        owner: "croco",
        repo: "framework",
        issueNumber: 123,
        sha,
        resultPath,
      });
      expect(updateComment).not.toHaveBeenCalled();
      expect(createComment).toHaveBeenCalledWith(
        expect.objectContaining({ owner: "croco", repo: "framework", issue_number: 123 }),
      );
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it("updates only the GitHub Actions bot marker across paginated comments", async () => {
    const fixtureDir = mkdtempSync(resolve(tmpdir(), "benchmark-comment-"));
    const resultPath = resolve(fixtureDir, "benchmark-result.json");
    const sha = "a".repeat(40);
    writeFileSync(resultPath, JSON.stringify({ allPassed: true, reports: [] }));
    const updateComment = vi.fn();
    const createComment = vi.fn();
    const listComments = vi.fn();
    const github = {
      paginate: vi.fn().mockResolvedValue([
        {
          id: 1,
          body: "<!-- benchmark-results -->",
          user: { login: "contributor", type: "User" },
        },
        {
          id: 2,
          body: "<!-- benchmark-results -->",
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ]),
      rest: {
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              state: "open",
              base: { ref: "trunk", repo: { full_name: "croco/framework" } },
              head: { sha },
            },
          }),
        },
        issues: { listComments, updateComment, createComment },
      },
    };

    try {
      await run({
        github,
        owner: "croco",
        repo: "framework",
        issueNumber: 123,
        sha,
        resultPath,
      });
      expect(github.paginate).toHaveBeenCalledWith(
        listComments,
        expect.objectContaining({ per_page: 100 }),
      );
      expect(updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 2 }));
      expect(createComment).not.toHaveBeenCalled();
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });
});
