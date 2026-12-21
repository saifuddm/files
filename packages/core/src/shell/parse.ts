import { isAbsolute, join, resolve } from "node:path";

/**
 * The one shell-command parser (docs/ARCHITECTURE.md, Shell commands). It turns a command string run
 * in `cwd` into file reads and searches. Only fully understood forms give exact ranges; anything
 * else gives range-less touches for its literal path operands and marks the command unparsed.
 */

export interface ShellRead {
  kind: "read";
  path: string;
  startLine: number | null;
  endLine: number | null;
  fromEnd: number | null;
  whole: boolean;
  exact: boolean;
  /** The command's output is not this read's alone (several reads, or other commands print too). */
  rangeShared: boolean;
  redirected: boolean;
  via: string;
}

export interface ShellSearch {
  kind: "search";
  path: string;
  pattern: string | null;
  via: string;
}

export interface ShellParse {
  /** Every segment was understood (a known reader, search, cd, or a command that reads no files). */
  parsed: boolean;
  reads: ShellRead[];
  searches: ShellSearch[];
}

interface Word {
  text: string;
  /** No variables, substitutions, globs, or brace expansion: `text` is exactly what the program sees. */
  literal: boolean;
}

type Token = Word | { op: string };

const isOp = (token: Token): token is { op: string } => "op" in token;

/** Commands that print or read no files, so they never hide a read. */
const NO_FILE_COMMANDS = new Set(["echo", "printf", "pwd", "true", "false", "set", "export", "date", "sleep", "which", ":"]);

export function parseShellCommand(command: string, cwd: string | null, home: string): ShellParse {
  const out: ShellParse = { parsed: true, reads: [], searches: [] };
  const tokens = tokenize(command, home);
  if (!tokens) return { parsed: false, reads: [], searches: [] };
  // Subshells scope `cd`; rather than model that, treat the command as not fully understood.
  if (tokens.some((token) => isOp(token) && (token.op === "(" || token.op === ")"))) out.parsed = false;

  let currentCwd = cwd;
  let printingSegments = 0;
  for (const pipeline of splitPipelines(tokens)) {
    const stages = pipeline.stages.map(stripPrefixes).filter((stage) => stage.length > 0);
    if (stages.length === 0) continue;
    const first = stages[0]!;
    const name = first[0]!.literal ? first[0]!.text : null;

    if (name === "cd" && stages.length === 1) {
      const target = first[1];
      if (first.length === 2 && target!.literal) currentCwd = resolvePath(target!.text, currentCwd);
      else if (first.length === 1) currentCwd = home;
      else {
        currentCwd = null;
        out.parsed = false;
      }
      continue;
    }
    printingSegments++;
    if (name === null) {
      out.parsed = false;
      continue;
    }

    if (name === "rg" || name === "grep") {
      const search = parseSearch(name, first);
      if (!search) {
        out.parsed = false;
        continue;
      }
      for (const operand of search.paths.length > 0 ? search.paths : [{ text: ".", literal: true }]) {
        const path = operand.literal ? resolvePath(operand.text, currentCwd) : null;
        if (path) out.searches.push({ kind: "search", path, pattern: search.pattern, via: `shell:${name}` });
        else out.parsed = false;
      }
      if (stages.length > 1 && !stages.slice(1).every(isFilterStage)) out.parsed = false;
      continue;
    }

    const reads = parseReaderPipeline(stages);
    if (reads) {
      for (const read of reads.reads) {
        const path = resolvePath(read.operand.text, currentCwd);
        if (!path) {
          out.parsed = false;
          continue;
        }
        out.reads.push({
          ...read.range,
          kind: "read",
          path,
          exact: read.exact,
          rangeShared: pipeline.stdoutRedirected,
          redirected: pipeline.stdoutRedirected,
          via: `shell:${read.via}`,
        });
      }
      if (!reads.exact) out.parsed = false;
      continue;
    }

    if (stages.length === 1 && NO_FILE_COMMANDS.has(name)) continue;
    out.parsed = false;
  }

  const shared = out.reads.length > 1 || printingSegments > 1;
  if (shared) for (const read of out.reads) read.rangeShared = true;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Tokenizer

function tokenize(input: string, home: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  let text = "";
  let literal = true;
  let inWord = false;
  let quotedAny = false;

  const pushWord = () => {
    if (inWord) {
      if (literal && !quotedAny && /\{[^}]*(,|\.\.)[^}]*\}/.test(text)) literal = false;
      tokens.push({ text, literal });
    }
    text = "";
    literal = true;
    inWord = false;
    quotedAny = false;
  };

  while (i < input.length) {
    const c = input[i]!;
    if (c === "\\" && input[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === " " || c === "\t") {
      pushWord();
      i++;
      continue;
    }
    if (c === "#" && !inWord) {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (c === "\n" || c === ";" || c === "(" || c === ")") {
      pushWord();
      tokens.push({ op: c === "\n" ? ";" : c });
      i++;
      continue;
    }
    if (c === "&" || c === "|") {
      pushWord();
      const two = input.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        tokens.push({ op: two });
        i += 2;
      } else if (two === "&>") {
        tokens.push({ op: "redirect_out" });
        i += 2;
        if (input[i] === ">") i++;
      } else {
        tokens.push({ op: c === "|" ? "|" : ";" });
        i++;
      }
      continue;
    }
    if (c === ">" || c === "<") {
      if (input.slice(i, i + 2) === "<<") return null; // heredoc or here-string: not parsed
      // `2>`: the fd digits belong to the operator, not to a word.
      let fd: string | null = null;
      if (inWord && /^\d+$/.test(text) && !quotedAny) {
        fd = text;
        text = "";
        inWord = false;
      }
      pushWord();
      // Output that leaves stdout (`> f`, `>> f`, `1> f`, `>&2`) is not what the tool result shows.
      const stdout = c === ">" && (fd === null || fd === "1");
      i++;
      if (input[i] === ">" || input[i] === "|") i++;
      if (input[i] === "&") {
        i++;
        let target = "";
        while (i < input.length && /[\d-]/.test(input[i]!)) target += input[i++];
        if (stdout && target !== "1") tokens.push({ op: "stdout_moved" });
        continue;
      }
      tokens.push({ op: stdout ? "redirect_out" : "redirect" });
      continue;
    }
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      if (end < 0) return null;
      text += input.slice(i + 1, end);
      inWord = true;
      quotedAny = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      quotedAny = true;
      while (i < input.length && input[i] !== '"') {
        const d = input[i]!;
        if (d === "\\" && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1]!)) {
          text += input[i + 1];
          i += 2;
          continue;
        }
        if (d === "$" || d === "`") literal = false;
        text += d;
        i++;
      }
      if (i >= input.length) return null;
      i++;
      continue;
    }
    if (c === "$") {
      literal = false;
      inWord = true;
      const next = input[i + 1];
      if (next === "(" || next === "{") {
        const end = matchingClose(input, i + 1);
        if (end < 0) return null;
        text += input.slice(i, end + 1);
        i = end + 1;
      } else {
        text += c;
        i++;
      }
      continue;
    }
    if (c === "`") {
      const end = input.indexOf("`", i + 1);
      if (end < 0) return null;
      literal = false;
      inWord = true;
      text += input.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (c === "\\") {
      text += input[i + 1] ?? "";
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "*" || c === "?" || c === "[") literal = false;
    if (c === "~" && !inWord && (input[i + 1] === "/" || i + 1 === input.length || /[\s;|&)]/.test(input[i + 1]!))) {
      text += home;
      inWord = true;
      i++;
      continue;
    }
    text += c;
    inWord = true;
    i++;
  }
  pushWord();
  return tokens;
}

function matchingClose(input: string, openIndex: number): number {
  const open = input[openIndex]!;
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let i = openIndex; i < input.length; i++) {
    const c = input[i]!;
    if (c === "'" || c === '"') {
      const end = input.indexOf(c, i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}

interface Pipeline {
  stages: Word[][];
  /** Some stage's stdout goes elsewhere (a file, stderr), so the result does not show the reads' output. */
  stdoutRedirected: boolean;
}

/** Pipelines separated by `;`, `&&`, `||`, newlines, and parens; each pipeline is a list of stages split on `|`. */
function splitPipelines(tokens: Token[]): Pipeline[] {
  const pipelines: Pipeline[] = [];
  let current: Pipeline = { stages: [[]], stdoutRedirected: false };
  let skipNext = false;
  for (const token of tokens) {
    if (isOp(token)) {
      if (token.op === "redirect" || token.op === "redirect_out") {
        skipNext = true;
        if (token.op === "redirect_out") current.stdoutRedirected = true;
      } else if (token.op === "stdout_moved") {
        current.stdoutRedirected = true;
      } else if (token.op === "|") {
        current.stages.push([]);
      } else {
        pipelines.push(current);
        current = { stages: [[]], stdoutRedirected: false };
      }
      continue;
    }
    if (skipNext) {
      skipNext = false;
      continue;
    }
    current.stages[current.stages.length - 1]!.push(token);
  }
  pipelines.push(current);
  return pipelines.filter((pipeline) => pipeline.stages.some((stage) => stage.length > 0));
}

/** Drops leading `VAR=value` assignments and `time`/`command` prefixes. */
function stripPrefixes(stage: Word[]): Word[] {
  let i = 0;
  while (i < stage.length) {
    const word = stage[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text) || word.text === "time" || word.text === "command") i++;
    else break;
  }
  return stage.slice(i);
}

function resolvePath(path: string, cwd: string | null): string | null {
  if (isAbsolute(path)) return resolve(path);
  return cwd ? join(cwd, path) : null;
}

// ---------------------------------------------------------------------------------------------
// Readers

interface Range {
  startLine: number | null;
  endLine: number | null;
  fromEnd: number | null;
  whole: boolean;
}

interface ReaderRead {
  operand: Word;
  range: Range;
  exact: boolean;
  via: string;
}

const WHOLE: Range = { startLine: null, endLine: null, fromEnd: null, whole: true };
const NO_RANGE: Range = { startLine: null, endLine: null, fromEnd: null, whole: false };

/** Recognizes reader commands; returns null when the first stage is not a reader at all. */
function parseReaderPipeline(stages: Word[][]): { reads: ReaderRead[]; exact: boolean } | null {
  const first = stages[0]!;
  const name = first[0]!.text;

  // `nl -ba f | sed -n 'a,bp'` and `cat -n f | sed -n 'a,bp'`
  if (stages.length === 2 && (name === "nl" || name === "cat") && stages[1]![0]!.literal && stages[1]![0]!.text === "sed") {
    const reader = parseReader(first);
    const sed = parseSed(stages[1]!, true);
    if (reader && reader.exact && reader.operands.length === 1 && reader.operands[0]!.literal && sed && sed.exact && sed.operands.length === 0) {
      return { reads: sed.ranges.map((range) => ({ operand: reader.operands[0]!, range, exact: true, via: `${name}|sed` })), exact: true };
    }
  }

  const reader = parseReader(first);
  if (!reader) return null;
  const extraStages = stages.length > 1;
  const exact = reader.exact && !extraStages;
  const reads: ReaderRead[] = [];
  for (const operand of reader.operands) {
    if (!operand.literal) continue;
    for (const range of exact ? reader.ranges : [NO_RANGE]) reads.push({ operand, range, exact, via: name });
  }
  const allLiteral = reader.operands.every((operand) => operand.literal);
  return { reads, exact: exact && allLiteral };
}

interface ReaderParse {
  operands: Word[];
  ranges: Range[];
  exact: boolean;
}

function parseReader(stage: Word[]): ReaderParse | null {
  const name = stage[0]!.text;
  const args = stage.slice(1);
  switch (name) {
    case "cat":
      return parseFlagsThenFiles(args, /^-[nbsvetA]+$/, [WHOLE]);
    case "less":
      return parseFlagsThenFiles(args, /^-[NRSXFi]+$/, [WHOLE]);
    case "nl":
      return parseNl(args);
    case "head":
      return parseHeadTail(args, "head");
    case "tail":
      return parseHeadTail(args, "tail");
    case "sed":
      return parseSed(stage, false);
    default:
      return null;
  }
}

function parseFlagsThenFiles(args: Word[], allowedFlag: RegExp, ranges: Range[]): ReaderParse {
  const operands: Word[] = [];
  let exact = true;
  for (const arg of args) {
    if (arg.literal && arg.text.startsWith("-") && arg.text !== "-") {
      if (!allowedFlag.test(arg.text)) exact = false;
    } else if (arg.text === "-") {
      exact = false;
    } else {
      operands.push(arg);
    }
  }
  return { operands, ranges, exact: exact && operands.length > 0 };
}

function parseNl(args: Word[]): ReaderParse {
  const operands: Word[] = [];
  let exact = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.literal || !arg.text.startsWith("-")) {
      operands.push(arg);
    } else if (/^-(b|n|w|s|v|i)$/.test(arg.text)) {
      i++; // flag with a separate value
    } else if (!/^-(b[atn]|n(ln|rn|rz)|w\d+|v\d+|i\d+)$/.test(arg.text)) {
      exact = false;
    }
  }
  return { operands, ranges: [WHOLE], exact: exact && operands.length > 0 };
}

function parseHeadTail(args: Word[], name: "head" | "tail"): ReaderParse {
  const operands: Word[] = [];
  let count: string | null = null;
  let exact = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.literal) {
      operands.push(arg);
      continue;
    }
    if (arg.text === "-n") {
      const value = args[++i];
      if (!value?.literal) exact = false;
      count = value?.text ?? null;
    } else if (/^-n[+]?\d+$/.test(arg.text)) {
      count = arg.text.slice(2);
    } else if (/^--lines=[+]?\d+$/.test(arg.text)) {
      count = arg.text.slice("--lines=".length);
    } else if (/^-\d+$/.test(arg.text)) {
      count = arg.text.slice(1);
    } else if (/^\+\d+$/.test(arg.text) && name === "tail" && count === null && operands.length === 0) {
      count = arg.text;
    } else if (arg.text.startsWith("-")) {
      exact = false;
    } else {
      operands.push(arg);
    }
  }
  const value = count ?? "10";
  if (!/^[+]?\d+$/.test(value)) exact = false;
  const n = Number.parseInt(value.replace("+", ""), 10);
  let range: Range;
  if (name === "head") range = value.startsWith("+") || n < 1 ? NO_RANGE : { startLine: 1, endLine: n, fromEnd: null, whole: false };
  else if (value.startsWith("+")) range = { startLine: Math.max(n, 1), endLine: null, fromEnd: null, whole: n <= 1 };
  else range = n < 1 ? NO_RANGE : { startLine: null, endLine: null, fromEnd: n, whole: false };
  if (range === NO_RANGE) exact = false;
  return { operands, ranges: [range], exact: exact && operands.length > 0 };
}

/**
 * `sed -n` with only `Np`, `N,Mp`, `N,$p`, and `Nq` commands. Without `-n`, or with any other script,
 * the file operands are still returned (as touches) but the parse is not exact.
 *
 * A bare `-i` takes the next word as its backup suffix in BSD sed (macOS: `sed -i '' 's/a/b/' f`) and
 * none in GNU sed (`sed -i 's/a/b/' f`). An empty or dot suffix is BSD's; any other word could be
 * either, so no operand is taken as a file: a script is never shown as a file.
 */
function parseSed(stage: Word[], allowNoOperands: boolean): ReaderParse | null {
  const args = stage.slice(1);
  const scripts: string[] = [];
  const operands: Word[] = [];
  let quiet = false;
  let exact = true;
  let ambiguous = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.literal) {
      if (scripts.length === 0) scripts.push("?");
      else operands.push(arg);
      exact = false;
      continue;
    }
    if (arg.text === "-i") {
      exact = false;
      const next = args[i + 1];
      if (next?.literal && (next.text === "" || next.text.startsWith("."))) i++;
      else if (next && !(next.literal && next.text.startsWith("-"))) ambiguous = true;
    } else if (arg.text === "-n" || arg.text === "--quiet" || arg.text === "--silent") quiet = true;
    else if (arg.text === "-e") scripts.push(args[++i]?.text ?? "?");
    else if (arg.text === "-ne") {
      quiet = true;
      scripts.push(args[++i]?.text ?? "?");
    } else if (arg.text === "-E" || arg.text === "-r") continue;
    else if (arg.text.startsWith("-")) exact = false;
    else if (scripts.length === 0) scripts.push(arg.text);
    else operands.push(arg);
  }
  if (scripts.length === 0) return null;
  const ranges: Range[] = [];
  for (const command of scripts.flatMap((script) => script.split(/[;\n]/)).map((s) => s.trim()).filter(Boolean)) {
    const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(command);
    if (match) {
      const start = Number.parseInt(match[1]!, 10);
      const end = match[2] === undefined ? start : match[2] === "$" ? null : Number.parseInt(match[2], 10);
      if (start < 1 || (end !== null && end < start)) exact = false;
      else ranges.push({ startLine: start, endLine: end, fromEnd: null, whole: start === 1 && end === null });
    } else if (/^\$p$/.test(command)) {
      ranges.push({ startLine: null, endLine: null, fromEnd: 1, whole: false });
    } else if (!/^\d+q$/.test(command)) {
      exact = false;
    }
  }
  if (!quiet || ranges.length === 0) exact = false;
  if (operands.length === 0 && !allowNoOperands) exact = false;
  // sed numbers the lines of all its files as one stream: the ranges are not per file.
  if (operands.length > 1) exact = false;
  return ambiguous ? { operands: [], ranges, exact: false } : { operands, ranges, exact };
}

// ---------------------------------------------------------------------------------------------
// Searches

const RG_VALUE_FLAGS = new Set([
  "-e", "-f", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "--type-add", "-A", "-B", "-C",
  "--after-context", "--before-context", "--context", "-m", "--max-count", "-M", "--max-columns", "-j",
  "--threads", "--sort", "--sortr", "-E", "--encoding", "-d", "--max-depth", "--color", "--colors",
  "--max-filesize", "--path-separator", "-r", "--replace", "--pre", "--pre-glob",
]);
const GREP_VALUE_FLAGS = new Set(["-e", "-f", "-A", "-B", "-C", "-m", "-d", "-D", "--max-count", "--context"]);

function parseSearch(name: "rg" | "grep", stage: Word[]): { pattern: string | null; paths: Word[] } | null {
  const valueFlags = name === "rg" ? RG_VALUE_FLAGS : GREP_VALUE_FLAGS;
  const positional: Word[] = [];
  let pattern: string | null = null;
  let patternGiven = false;
  let filesMode = false;
  const args = stage.slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.literal && arg.text === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.literal && arg.text.startsWith("-") && arg.text !== "-") {
      if (arg.text === "--files") filesMode = true;
      if (valueFlags.has(arg.text)) {
        const value = args[++i];
        if (arg.text === "-e" || arg.text === "-f") {
          patternGiven = true;
          pattern ??= value?.text ?? null;
        }
      } else if (/^-[ef]./.test(arg.text) || arg.text.startsWith("--regexp=")) {
        patternGiven = true;
      }
      continue;
    }
    positional.push(arg);
  }
  if (!patternGiven && !filesMode) {
    const first = positional.shift();
    if (!first) return null;
    pattern = first.text;
  }
  return { pattern, paths: positional };
}

/** Stages after a search that only filter its output. */
function isFilterStage(stage: Word[]): boolean {
  const name = stage[0]?.text;
  return name !== undefined && ["head", "tail", "wc", "sort", "uniq", "cut", "grep", "rg", "sed", "awk", "tr"].includes(name);
}
