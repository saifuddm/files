# Tripup architecture

Tripup is a local Mac app that reads the session logs of coding agents (Claude Code, Codex, Antigravity), finds the places where agents keep tripping over your instructions, writes a fix with the agent subscription you already pay for, and then watches later sessions to see whether the fix worked. It works per project, or across all projects for global skills.

This replaces the earlier file-summary pipeline (watcher, BullMQ, Postgres, Ollama summaries). The ideas carry over: a watcher feeds a durable job queue, workers process each job with recorded status and failure reasons, and results live in a database. The infrastructure changes so the app runs on one Mac with no Docker: SQLite replaces Postgres and Redis.

## Goals and non-goals

Goals:

- Read every Claude Code, Codex, and Antigravity session on this Mac, incrementally, without uploading anything.
- Group sessions by project, with worktrees mapped back to their main repository, and treat global skills as their own scope.
- Find trip-ups with deterministic detectors first; use a model only where text must be understood (user corrections).
- Generate a fix with the user's choice of provider: the signed-in `claude` or `codex` CLI, Ollama, or an OpenAI-compatible endpoint with an API key.
- Apply, revert, and follow up on fixes, and suggest a stronger fix when one fails.
- Expose everything to agents: a `tripup` CLI where every command takes `--json`, and `tripup mcp` (stdio).

Non-goals for v1: cloud sync, teams, Windows or Linux packaging, code signing and notarization, auto-update, Antigravity as a fix provider (it is a log source only; its ACP integration can come later).

## Stack

Follows T3 Code's layout (Electron shell, Node server, React web UI, shared contracts package) and Hex's agent surface (one binary-like CLI with `--json` everywhere and an `mcp` command).

- pnpm workspaces, TypeScript (strict), Node 24+ runtime (Electron 45 bundles Node 24).
- `node:sqlite` (built into Node, no native module to rebuild for Electron), WAL mode.
- `zod` for contracts at every boundary: log parsing output, API, CLI JSON, provider output.
- React 19 + Vite + Tailwind for the UI.
- Electron for the Mac app. The main process starts the core in a `utilityProcess` and loads the UI.
- `@modelcontextprotocol/sdk` for the MCP server.
- Vitest for tests. esbuild for bundling the core, CLI, and Electron main.

T3 Code uses Effect throughout. Tripup does not: the core is small, and plain async TypeScript with zod keeps it readable. Revisit if the job system grows.

## Layout

```text
packages/
  contracts/   zod schemas and types shared by core, CLI, web, desktop
  core/        everything that runs headless: sources, ingest, catalog, detectors, fixes, follow-up, providers, jobs, db, HTTP API
apps/
  cli/         `tripup` command; runs core in-process against the same DB; `tripup mcp`
  web/         React UI, talks to the core HTTP API
  desktop/     Electron main + preload; starts core, opens the window, menu bar
```

The old `apps/watcher`, `apps/worker`, `apps/web` placeholder, `packages/db`, `packages/shared`, `docker-compose.yml`, and `drizzle.config.ts` are removed. Git history keeps them.

## Data flow

```text
log dirs ──watch──▶ jobs(ingest:file) ──▶ adapters parse new bytes ──▶ sessions, events
skill/doc dirs ──watch──▶ jobs(catalog:file) ──▶ documents, sections (versioned by hash)
new events ──▶ jobs(detect:session) ──▶ deterministic detectors ──▶ findings ──▶ tripups (clustered)
correction candidates ──▶ jobs(classify:correction) ──▶ provider("detect") ──▶ findings
user opens trip-up ──▶ jobs(fix:generate) ──▶ provider("fix") ──▶ fix proposal (validated)
apply ──▶ write file with backup ──▶ followup row with baseline
new sessions in scope ──▶ jobs(followup:evaluate) ──▶ verdict, escalation suggestion
```

## Sources

Each adapter turns raw logs into normalized events. Adapters are pure functions over bytes or rows, so they are tested with fixtures copied from real logs (scrubbed).

- **Claude Code**: `~/.claude/projects/**/*.jsonl`. Records carry `sessionId`, `cwd`, `timestamp`. Assistant `tool_use` blocks: `Read` (`file_path`, `offset`, `limit`), `Skill` (`skill`), `Bash` (`command`), `Edit`/`Write`. User records with text content are user messages; user records with `tool_result` carry errors (`is_error`). Subagent transcripts are included and marked.
- **Codex**: `~/.codex/sessions/YYYY/MM/DD/*.jsonl`. `session_meta.payload.cwd`; `function_call`/`custom_tool_call` with `exec` arguments (shell commands); user `message` items; `function_call_output` for errors.
- **Antigravity**: `~/.gemini/antigravity/conversations/*.db` and `~/.gemini/antigravity-cli/conversations/*.db` (SQLite, opened read-only). `steps.step_type = 132` payloads hold the tool name and a JSON argument object (`view_file` with `AbsolutePath`, `StartLine`, `EndLine`; `read_file` with `Path`; `run_command` with `CommandLine`). Project comes from `conversation_summaries.workspace_uris`.

Shell commands are parsed by one shared module into read events: `cat`, `nl`, `less`, `head -n N`, `tail -n N`, `sed -n 'a,bp'`, `rg`/`grep` (a search, not a read). A command touching several files yields one event per file, each flagged `rangeShared` when the range came from a command that names more than one file.

Normalized event kinds: `read` (path, startLine, endLine, whole, via), `search` (path), `skill_load` (skill name), `exec` (command, exitCode when known), `edit` (path), `tool_error` (tool, message), `user_message` (text), `assistant_end`.

Incremental ingest: per source file we store size, mtime, and the byte offset already consumed (JSONL) or the max step index (Antigravity). A truncated or rotated file (size below offset, or changed inode) is re-read from the start, and its session's events are replaced in one transaction.

## Projects and scopes

A session's project is the git repository its `cwd` belongs to:

1. If the path exists, run `git rev-parse --git-common-dir` and take its parent. This maps worktrees to the main repo.
2. If the path is gone (deleted worktree), apply known worktree conventions: `~/.t3/worktrees/<name>/…`, `<repo>-<branch>` siblings recorded earlier, `.claude/worktrees`. Otherwise use the nearest ancestor that is a known project.
3. Results are cached per cwd.

Scopes: `global` (documents under user-level skill and instruction dirs: `~/.agents/skills`, `~/.claude/skills`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex/skills`, `~/.gemini/config/skills`, plugin caches) and one scope per project (its `AGENTS.md`, `CLAUDE.md`, `.claude/skills`, `.agents/skills`, docs referenced by those). A trip-up belongs to the scope of the document it is about, or to the project of its sessions when no document is involved. A global trip-up shows a per-project breakdown.

## Catalog

Documents are versioned: each content hash is a row with line count and section list (Markdown headings with line ranges). Events are joined to the version that was current at the event's timestamp (the latest version observed before it; documents first seen after a session are matched to their first version). This is what makes "read past the end" and "file no longer exists" correct.

## Detectors

Deterministic, each a function `(session, events, catalog) → Finding[]`, each with an eligibility predicate used again by follow-up:

| Detector | Fires when | Eligible session |
|---|---|---|
| `read_past_end` | a ranged read of a catalog document starts after its line count at that time | session read the document |
| `missing_file` | a read of a path under a skill or doc folder failed (tool error, or the file never existed in the catalog) | session loaded the skill |
| `reread_loop` | the same document range is read 3+ times in one session | session read the document |
| `unused_skill` | an installed skill had zero touches in the window (default 30 days) while 20+ sessions ran in its scope | n/a (scope-level) |
| `agent_skew` | a skill's touch share differs by 10x+ between agents with 15+ sessions each | n/a (scope-level) |
| `repeated_correction` | 2+ user corrections in a scope classify to the same rule | session in the scope that performed the action the rule governs |

`repeated_correction` uses the model. A cheap prefilter picks candidate user messages (short, follows agent actions, matches correction cues such as "no", "don't", "you didn't", "instead", "wrong", "stop", "use X not Y"). The `detect` provider classifies each candidate into `{isCorrection, rule, appliesTo: {tool, pattern}}` with a JSON schema. Rules are clustered by normalized text plus embedding-free token overlap; clusters with 2+ sessions become trip-ups. If a loaded document already states the rule, the trip-up says "rule loaded, then broken".

Findings are clustered into trip-ups by `(detector, scope, subject)`. A trip-up stores counts, first and last seen, agents, and evidence (up to 10 event references with excerpts).

## Fixes

A fix proposal is produced by the `fix` provider from: the trip-up, evidence excerpts, the current content of the target document(s), and the fix ladder (doc edit, skill edit, lint rule, hook, architecture). The output schema is:

```ts
{ kind: "doc_edit" | "skill_edit" | "skill_description" | "hook" | "lint_rule" | "remove_reference",
  summary: string, rationale: string,
  changes: Array<{ path: string; newContent: string }> }  // full file content, not a diff
```

Full content avoids fragile patch application. The core computes and stores a unified diff for display. Validation: every path must be inside the trip-up's scope roots (project root, or a global skill dir) or a known hook/settings path; hooks are written as scripts plus a settings entry; JSON settings are parsed and merged, never overwritten blindly.

Apply: write each file atomically (temp file + rename) after storing the previous content; refuse when the file changed since the proposal was generated (hash check). Revert restores stored content under the same check. Nothing is committed to git; the user commits.

## Follow-up

On apply we record the baseline: eligible and tripped session counts over the trip-up's window before the fix. After apply, each new eligible session in scope is evaluated by the same detector. Verdict after `N` eligible sessions (default 10, configurable): `working` when the trip rate falls by at least half and below 20%, `failing` otherwise; `watching` before that. A failing fix offers the next rung of the ladder and pre-fills generation with "the previous fix (kind) did not work".

## Providers

One interface: `status()` (installed, signed in, version), `models()`, `generate({ prompt, schema, model, effort })` → validated JSON. All runs keep themselves out of the agent's history, because Tripup reads that history.

- **Claude Code**: `claude auth status --json`; generate with `claude -p --output-format json --json-schema <schema> --model <m> --tools "" --no-session-persistence --disable-slash-commands --setting-sources ""`, prompt on stdin, run in an empty temp dir.
- **Codex**: `codex login status`; generate with `codex exec --ephemeral -s read-only --skip-git-repo-check --model <m> --output-schema <file> --output-last-message <file> -` with hooks and MCP servers disabled via `--config`, run in an empty temp dir.
- **Ollama**: `GET http://localhost:11434/v1/models`, `POST /v1/chat/completions` with `response_format: json_schema`.
- **OpenAI-compatible**: base URL and key (key stored in the macOS Keychain via `security`), same calls as Ollama.

Two roles, each with its own provider and model: `detect` (default Ollama if running, else none, which disables `repeated_correction`) and `fix` (default the first signed-in CLI). Timeouts, one retry, and the raw output stored on failure.

## Jobs

A `jobs` table is the queue: `id, kind, key, payload, status (queued|running|done|failed), attempts, runAfter, leaseUntil, error`. A unique `(kind, key)` for queued jobs deduplicates bursts (a log file written 200 times in a minute is one ingest job). Workers lease jobs with a transaction, run them with per-kind concurrency (ingest 2, detect 2, classify 1, fix 1), retry with backoff up to 3 attempts, and record the error. Leases expire so a crash never strands a job. The watcher (`fs.watch` recursive on macOS, debounced 2s) only enqueues; a periodic sweep (every 5 min) catches missed events.

Partial failure is normal: a corrupt line is skipped and counted in `source_files.parseErrors`; one bad session never blocks the rest.

## API, app, CLI

- The core serves HTTP on `127.0.0.1` on a random port with a per-launch bearer token (owner-only, like Hex's local API). JSON endpoints mirror the CLI commands, and `/events` is an SSE stream of changes for the UI.
- Electron main starts the core in a `utilityProcess`, receives port and token over IPC, and loads the UI with them. Data dir: `~/Library/Application Support/Tripup/`.
- `tripup` CLI: `status`, `scan`, `scopes`, `tripups [--scope]`, `tripup show <id>`, `fix generate|show|apply|revert <id>`, `followups`, `providers`, `settings get|set`, `mcp`. Every command takes `--json` and returns a versioned object. The CLI opens the same SQLite database directly (WAL allows the app and CLI together; writes take a short busy timeout).
- `tripup mcp`: tools `list_scopes`, `list_tripups`, `get_tripup`, `list_followups`, `skill_usage`, and `propose_fix` (generation only; applying stays a human action in the app or CLI).

## UI

Matches the mockups: toolbar with scope picker (All projects · global skills, then projects) and the fix model; sidebar with Trip-ups, Follow-up, Skills and docs, Settings; Trip-ups list and detail (what the agent had, where it happens per project, what happened, suggested fix diff, apply); Follow-up list and detail (before/after session squares, ladder, keep, revert, escalate); Skills and docs (usage per document and section heatmap); Settings (provider and model per role, effort, follow-up window, sources on or off).

## Testing

- Adapters and the shell parser: fixture tests from real (scrubbed) log lines for all three agents.
- Detectors and follow-up verdicts: table tests on synthetic sessions, including the boundary cases (range ends exactly at the last line, document changed mid-window).
- Jobs: lease expiry, dedup, retry.
- Fix apply and revert: hash conflict refusal, atomic write, path escape rejection.
- Providers: command construction tested; real calls behind an opt-in env var.
- End to end: ingest the real logs on this Mac into a temp DB and assert known findings (the 126-line `linear-autopilot/SKILL.md` past-end reads).
