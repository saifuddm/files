import { describe, expect, it } from "vitest";
import { parseShellCommand } from "../src/shell/parse.ts";

const HOME = "/Users/me";
const CWD = "/repo";
const parse = (command: string, cwd: string | null = CWD) => parseShellCommand(command, cwd, HOME);
const ranges = (command: string) =>
  parse(command).reads.map((r) => [r.path, r.startLine, r.endLine, r.fromEnd, r.whole, r.exact, r.rangeShared]);

describe("parseShellCommand", () => {
  it("reads whole files with cat, nl, less", () => {
    expect(ranges("cat AGENTS.md")).toEqual([["/repo/AGENTS.md", null, null, null, true, true, false]]);
    expect(ranges("nl -ba src/a.ts")).toEqual([["/repo/src/a.ts", null, null, null, true, true, false]]);
    expect(ranges("less -N /etc/hosts")).toEqual([["/etc/hosts", null, null, null, true, true, false]]);
  });

  it("marks several files as shared", () => {
    expect(ranges("cat a.md b.md")).toEqual([
      ["/repo/a.md", null, null, null, true, true, true],
      ["/repo/b.md", null, null, null, true, true, true],
    ]);
    expect(parse("cat a.md; echo done").reads[0]!.rangeShared).toBe(true);
  });

  it("parses sed -n ranges, several ranges, and $", () => {
    expect(ranges("sed -n '120,180p' ~/.agents/skills/x/SKILL.md")).toEqual([
      ["/Users/me/.agents/skills/x/SKILL.md", 120, 180, null, false, true, false],
    ]);
    expect(ranges("sed -n '1,5p;10,20p' f")).toEqual([
      ["/repo/f", 1, 5, null, false, true, true],
      ["/repo/f", 10, 20, null, false, true, true],
    ]);
    expect(ranges("sed -n '40,$p' f")).toEqual([["/repo/f", 40, null, null, false, true, false]]);
    expect(ranges("sed -n -e '7p' f")).toEqual([["/repo/f", 7, 7, null, false, true, false]]);
  });

  it("parses nl -ba f | sed -n and cat -n f | sed -n", () => {
    expect(ranges("nl -ba packages/x.sql | sed -n '20,75p'")).toEqual([["/repo/packages/x.sql", 20, 75, null, false, true, false]]);
    expect(ranges("cat -n x | sed -n '3,4p'")).toEqual([["/repo/x", 3, 4, null, false, true, false]]);
  });

  it("parses head and tail", () => {
    expect(ranges("head -n 40 a")).toEqual([["/repo/a", 1, 40, null, false, true, false]]);
    expect(ranges("head -20 a")).toEqual([["/repo/a", 1, 20, null, false, true, false]]);
    expect(ranges("head a")).toEqual([["/repo/a", 1, 10, null, false, true, false]]);
    expect(ranges("tail -n 15 a")).toEqual([["/repo/a", null, null, 15, false, true, false]]);
    expect(ranges("tail -n +30 a")).toEqual([["/repo/a", 30, null, null, false, true, false]]);
  });

  it("follows cd and resolves against the new cwd", () => {
    expect(ranges("cd /other && cat x")).toEqual([["/other/x", null, null, null, true, true, false]]);
    const p = parse("cd docs && sed -n '1,2p' a.md");
    expect(p.parsed).toBe(true);
    expect(p.reads[0]!.path).toBe("/repo/docs/a.md");
  });

  it("ignores redirects and stderr noise", () => {
    expect(ranges("cat a.md 2>/dev/null")).toEqual([["/repo/a.md", null, null, null, true, true, false]]);
    expect(parse("cat a.md 2>&1").parsed).toBe(true);
  });

  it("treats stdout sent elsewhere as output the result does not show", () => {
    expect(ranges("cat a.md > /tmp/out")).toEqual([["/repo/a.md", null, null, null, true, true, true]]);
    expect(ranges("sed -n '2,4p' a.md >> log")).toEqual([["/repo/a.md", 2, 4, null, false, true, true]]);
    expect(ranges("cat a.md >&2")).toEqual([["/repo/a.md", null, null, null, true, true, true]]);
    expect(ranges("cat a.md &> /dev/null")).toEqual([["/repo/a.md", null, null, null, true, true, true]]);
    expect(ranges("cat a.md 2>&1")).toEqual([["/repo/a.md", null, null, null, true, true, false]]);
  });

  it("needs a literal file and a real sed for reader | sed ranges", () => {
    expect(ranges("cat $f | sed -n 2p")).toEqual([]);
    expect(parse("cat $f | sed -n 2p").parsed).toBe(false);
    // grep is not sed, so `3p` is a pattern: the read is a range-less touch.
    expect(ranges("cat a | grep -n 3p")).toEqual([["/repo/a", null, null, null, false, false, false]]);
  });

  it("does not give per-file ranges when sed reads several files as one stream", () => {
    expect(ranges("sed -n '1,5p' a b")).toEqual([
      ["/repo/a", null, null, null, false, false, true],
      ["/repo/b", null, null, null, false, false, true],
    ]);
  });

  it("never takes a sed -i script for a file", () => {
    const paths = (command: string) => parse(command).reads.map((r) => [r.path, r.exact]);
    // BSD sed's backup suffix: empty or a dot suffix, then the script, then the file.
    expect(paths("sed -i '' 's/old-id/new-id/g' src/db.ts")).toEqual([["/repo/src/db.ts", false]]);
    expect(paths("sed -i .bak -E 's#a#b#' src/db.ts")).toEqual([["/repo/src/db.ts", false]]);
    expect(paths("sed -i '' -e 's/a/b/' -e 's/c/d/' src/db.ts")).toEqual([["/repo/src/db.ts", false]]);
    // GNU (`-i script file`) or BSD (`-i suffix script`): either word could be the script, so neither is a file.
    expect(paths("sed -i 's/a/b/' src/db.ts")).toEqual([]);
    expect(parse("sed -i 's/a/b/' src/db.ts").parsed).toBe(false);
  });

  it("turns variables, globs, braces, and extra stages into range-less touches", () => {
    const variable = parse('sed -n "1,20p" "$dir/SKILL.md"');
    expect(variable.parsed).toBe(false);
    expect(variable.reads).toEqual([]);

    const braces = parse("cat .agents/skills/{a,b}/SKILL.md");
    expect(braces.parsed).toBe(false);

    const piped = parse("cat a.md | head -n 5");
    expect(piped.parsed).toBe(false);
    expect(piped.reads.map((r) => [r.path, r.exact, r.startLine])).toEqual([["/repo/a.md", false, null]]);

    const regexAddress = parse("sed -n '/## Direction/,/## /p' a.md");
    expect(regexAddress.parsed).toBe(false);
    expect(regexAddress.reads.map((r) => [r.path, r.exact])).toEqual([["/repo/a.md", false]]);

    expect(parse("cat <<EOF\nhi\nEOF").parsed).toBe(false);
  });

  it("parses rg and grep as searches, not reads", () => {
    const rg = parse("rg -n -i 'foo|bar' docs apps --glob '!**/node_modules/**'");
    expect(rg.reads).toEqual([]);
    expect(rg.searches.map((s) => [s.path, s.pattern])).toEqual([
      ["/repo/docs", "foo|bar"],
      ["/repo/apps", "foo|bar"],
    ]);
    expect(parse("grep -rn TODO").searches.map((s) => s.path)).toEqual(["/repo"]);
    expect(parse("rg -e x -e y src").searches.map((s) => [s.path, s.pattern])).toEqual([["/repo/src", "x"]]);
  });

  it("marks unknown commands unparsed and known silent ones parsed", () => {
    expect(parse("pnpm test").parsed).toBe(false);
    expect(parse("echo hi && pwd").parsed).toBe(true);
  });

  it("cannot resolve relative paths without a cwd", () => {
    const p = parse("cat a.md", null);
    expect(p.reads).toEqual([]);
    expect(p.parsed).toBe(false);
  });

  it("handles multi-line scripts", () => {
    const p = parse("sed -n '1,230p' docs/A.md\nprintf '\\n--- x ---\\n'\nsed -n '260,350p' src/index.ts");
    expect(p.reads.map((r) => [r.path, r.startLine, r.endLine, r.rangeShared])).toEqual([
      ["/repo/docs/A.md", 1, 230, true],
      ["/repo/src/index.ts", 260, 350, true],
    ]);
    expect(p.parsed).toBe(true);
  });
});
