# Tripup architecture

Tripup is a local Mac app that reads the session logs of coding agents (Claude Code, Codex, Antigravity), finds the places where agents keep tripping over your instructions, writes a fix with the agent subscription you already pay for, and then watches later sessions to see whether the fix worked. It works per project, or across all projects for global skills.

This document is the single source of truth for the design. Every later phase builds against it; when code and this document disagree, fix one of them in the same change.

## Goals and non-goals

Goals:

- Read every Claude Code, Codex, and Antigravity session on this Mac, incrementally. Reading and detection never send anything off the machine.
- Group sessions by project, with worktrees mapped back to their main repository, and treat global skills as their own scope.
- Find trip-ups with deterministic detectors that fire on evidence in the tool results; use a model only where text must be understood (user corrections).
- Generate a fix with the user's choice of provider: the signed-in `claude` or `codex` CLI, or Ollama.
- Apply, revert, and follow up on fixes, and suggest a stronger fix when one fails.
- Expose everything to agents: a `tripup` CLI where every command takes `--json`, and `tripup mcp` (stdio).

Privacy: generating a fix (and classifying user corrections with a non-local provider) sends evidence excerpts and document content to the chosen provider. The app shows the exact prompt before the first send per project and says which provider receives it.

Non-goals for v1: cloud sync, teams, Windows or Linux packaging, code signing and notarization, auto-update, an OpenAI-compatible provider and Keychain storage, applying hooks and lint rules (shown as text only), the `agent_skew` detector (a column in Skills and docs instead), Antigravity as a fix provider.

## Stack

Follows T3 Code's layout (Electron shell, Node server, React web UI, shared contracts package) and Hex's agent surface (one CLI with `--json` everywhere and an `mcp` command).

- pnpm workspaces, TypeScript (strict, erasable syntax only so Node runs the sources directly), Node 24 runtime. Electron 45.8.2 bundles Node 24.24 and SQLite 3.54; all core code must run on Node 24.
- `node:sqlite` (built into Node, no native module to rebuild for Electron), WAL mode.
- `node:zlib` zstd decompression for archived Codex logs.
- `zod` for contracts at every boundary: log parsing output, API, CLI JSON, provider output.
- React 19 + Vite + Tailwind for the UI.
- Electron for the Mac app. The main process starts the core in a `utilityProcess` and loads the UI.
- `@modelcontextprotocol/sdk` for the MCP server.
- Vitest for tests. esbuild for bundling the core, its ingest worker (a separate entry), the CLI, and Electron main.

No Effect: plain async TypeScript with zod.

## Layout

```text
packages/
  contracts/   zod schemas and types shared by core, CLI, web, desktop
  core/        everything headless: sources, ingest worker, catalog, projects, detectors, fixes, follow-up, providers, db, HTTP API
apps/
  cli/         `tripup` command and `tripup mcp`; talks to the running core over HTTP
  web/         React UI, talks to the core HTTP API
  desktop/     Electron main + preload; starts core, opens the window, menu bar
```

Data dir: `~/Library/Application Support/Tripup/`, overridable with `TRIPUP_DATA_DIR` (tests and development use temp dirs). It holds `tripup.db` (+ WAL), `core.lock`, `core.pid`, `core.json`, `backups/` (fix apply backups), and `provider-run/`, the fixed working directory for provider CLI calls.

## Process model

One core process owns every write, the watcher, and all background work.

- On start the core takes `core.lock` in the data dir: a small SQLite file on which the owner holds a write transaction (`BEGIN IMMEDIATE`) for its whole life. The lock is a kernel file lock, so it is released when the owner exits or crashes; there is no stale lock to detect and no window where two processes both own it. The owner writes its pid to `core.pid` (for messages only). A second core fails to start with "another Tripup core is running (pid N)".
- Once its HTTP server listens, the core writes `core.json` (`pid`, `port`, `token`, `startedAt`, `version`; mode 0600, written via temp file + rename) and removes both files on exit.
- Inside the core, ingest, catalog, project resolution, and detection run in one `worker_thread` with its own SQLite connection: the bulk writer. The main thread serves HTTP and owns the watcher; it only writes small rows (settings, fix proposals, applies) in short `BEGIN IMMEDIATE` transactions. Both connections use WAL and `busy_timeout = 5000`, so the main thread never waits on a long ingest transaction for more than one file's chunk.
- The CLI and `tripup mcp` read `core.json`, check that the pid is alive, and call the HTTP API. With no core running, read commands open the database read-only; `scan` and `fix generate` start an in-process core (taking the lock) for the command's duration.
- The Electron app starts the core in a `utilityProcess` and receives port and token over IPC.

There is no jobs table for ingest, catalog, or detection. Pending work is derived: a source file whose size, mtime, inode, or parser version differs from what `source_files` recorded, a session whose project is unresolved, a session whose findings were computed by an older detector version. A sweep recomputes all of it. The watcher (`fs.watch` recursive, debounced 2 s) and a periodic sweep (every 5 minutes) only decide when to sweep; requests during a running sweep coalesce into one follow-up sweep. The periodic sweep also covers anything the watcher misses (FSEvents reports nothing for a moment after a watcher starts, and watchers are re-registered after each sweep as projects appear). Fix generation state (`generating | ready | failed` + error) lives on the proposal row.

Partial failure is normal: a corrupt line is skipped and counted in `source_files.parse_errors`; a file that throws records `source_files.error` and the sweep continues with the next file; an unresolved project leaves the session `unassigned` and is retried next sweep.

## Data flow

```text
log dirs ──watch/sweep──▶ worker: adapters parse new complete lines ──▶ sessions, source_files, events
                                    tool results ──▶ joined to their calls by call ID (result_lines, evidence)
                                    new sessions ──▶ project resolution ──▶ session_documents (hashes at the session's root)
skill/doc dirs ──watch/sweep──▶ worker: catalog ──▶ documents, document_versions, sections
sessions idle 30 min or detector version bump ──▶ worker: detectors ──▶ findings (replaced per session+detector)
findings ──query──▶ trip-ups (counts, first/last seen, agents computed, never stored as counters)
correction candidates ──▶ provider("detect"), one call per session ──▶ findings
user opens trip-up ──▶ provider("fix") ──▶ proposal row (validated edits)
apply ──▶ edits written atomically with backup ──▶ follow-up baseline
new eligible sessions ──query──▶ verdict, escalation suggestion
```

## Sources

Adapters turn raw logs into normalized events. They are pure functions over lines or rows plus a small per-file state, tested with fixtures modeled on real line shapes.

Ingest identity rules (all agents):

- Events are keyed by `(source file, byte offset of their line, seq)` (`seq` numbers several events from one line). A source file's events are replaced as a whole when it is re-read from the start.
- A session groups transcripts (source files), each marked `main` or `subagent`.
- Events carry the agent's own ID (`dedupe_key`: Claude record `uuid`, Codex `call_id` or item id). An event whose ID was already stored from another file is dropped, because forked and subagent transcripts replay history. A Claude fork copies records under new UUIDs; its records carry `forkedFrom.messageUuid`, the original's UUID, which is used as the key instead.
- The consumed offset advances only to the end of the last complete (newline-terminated) line, so a line being written is read again on the next sweep.
- `source_files.size` and `mtime_ms` are recorded only when a read reaches the end of the file. A read that is interrupted or fails (`source_files.error`) leaves them stale, so the file is read again next sweep (appends resume from the consumed offset).
- A re-read from the start (truncation, new inode, parser version bump, every `.zst` read) holds its output until the end of the file and swaps it in with one transaction, so a failed re-read keeps the previous events.
- A session's `started_at` and `last_event_at` are recomputed from its stored events after each write, so dropped duplicates never stretch them.
- Tool results join to their calls by call ID: when a result is ingested, every stored event with that call ID gets `result_lines`, `result_evidence`, `result_error`, `exit_code`.
- A source file that disappears (Claude's 30-day cleanup, Codex moving files to `archived_sessions`) keeps its events and is marked `gone_at`.
- `source_files.parser_version` records the adapter version that produced the events. Bumping an adapter's version re-ingests its files from the start.
- A truncated or replaced file (size below the consumed offset, or a different inode) is re-read from the start.
- Lines are pre-filtered on a short prefix before `JSON.parse`; records Tripup never uses (Claude `api-request*`, `attachment`, `data-flow-records`; Codex `reasoning`, `token_count`, `world_state`) are skipped without parsing. Lines can be 7 MB.
- Files are ingested newest first (by mtime), so recent sessions are available within seconds of the first launch while the backfill continues.
- Sessions whose first cwd is inside `<dataDir>/provider-run` are Tripup's own provider calls: their session is marked `ignored` and no events are stored.

### Claude Code

`~/.claude/projects/<encoded cwd>/<sessionId>.jsonl` (main) and `~/.claude/projects/<encoded cwd>/<sessionId>/subagents/agent-*.jsonl` (subagent; records carry the parent's `sessionId`). The session's cwd is the first `cwd` of the main transcript (a subagent transcript's cwd is used only until the main transcript is seen).

- Assistant `tool_use` blocks: `Read` (`file_path`, `offset`, `limit`) → `read`; `Grep`/`Glob` → `search`; `Skill` (`skill`) → `skill_load`; `Bash` (`command`) → `exec` plus the shell parser's reads and searches; `Edit`/`Write`/`MultiEdit`/`NotebookEdit` → `edit`. Every content block is its own record with its own `uuid`.
- An assistant record with `stop_reason: "end_turn"` → `assistant_end` (deduplicated per message id).
- User records whose content is `tool_result` blocks are results: `is_error`, the text, and `toolUseResult.file` (`startLine`, `numLines`, `totalLines`) for `Read`.
- `system` `compact_boundary` → `compaction`.
- User records with text become `user_message` only if the user typed them; see [User messages](#user-messages).
- A tool result whose call this worker has not seen in memory (an earlier sweep, a restarted worker) looks up the call's tool in the stored events.

### Codex

`~/.codex/sessions/**/*.jsonl{,.zst}` and `~/.codex/archived_sessions/*.jsonl{,.zst}` (flat). `.zst` files are decompressed as a stream with `node:zlib`; they are never appended to, so a size or mtime change re-reads them from the start.

- The first `session_meta` of a file names the transcript: `payload.id`, `cwd`, `git.repository_url`. A transcript with `parent_thread_id` (`thread_source: "subagent"`) belongs to the parent's session as a `subagent` transcript; otherwise the session is keyed by `payload.id`. `thread_source: "guardian_review"` transcripts are subagent transcripts too. A subagent transcript replays the parent's history up to `subagent_history_start_ordinal`: those records are marked replay (the parent's copy wins) and keep the parent's user-message rules. Claude records with `forkedFrom` are replays in the same way.
- Commands: `event_msg` `item_completed` items of type `CommandExecution` carry the argv (`["/bin/zsh","-lc",cmd]`), `cwd` (a `file://` URL), `exit_code`, and `aggregated_output`. They are the source of `exec` events and the shell parser's reads and searches, with the result applied immediately. Files written by Codex versions that do not log these items (8% of files here) fall back to the `exec` custom tool call: its JavaScript source is scanned for `tools.exec_command({...})` calls whose `cmd` (and `workdir`) are string literals; anything else is an unparsed `exec`. Results come from the matching `custom_tool_call_output` by `call_id`. The decision is per file, because a long-running command's `CommandExecution` item can arrive after the `exec` output: a file is read in fallback mode until its first `CommandExecution` item, and if fallback events were already stored, the file is re-read from the start in command-item mode (the first item usually comes within the first few calls, so the re-read is short). Direct `function_call` `exec_command`/`shell` calls (older format) are handled like literal fallback calls.
- `FileChange` items → `edit` (in fallback mode, `apply_patch` custom tool calls instead). `compacted` records → `compaction` (the matching `ContextCompaction` item is not counted twice). `task_complete` → `assistant_end`. A JavaScript `exec` script that fails ("Script failed") → `tool_error`, in every file; command items record their exit code on the `exec` event. A literal counts only when it is the whole property value (`"git -C " + dir` is not); a `workdir` that is present but not a literal leaves the cwd unknown, so relative paths stay unresolved.
- User text comes from `item_completed` `UserMessage` items, never from `response_item` user messages, which carry injected context (AGENTS.md, environment). A `<skill>` block injected into a `response_item` user message → `skill_load` (`via: "codex_skill"`).
- `function_call` items such as `delegate_task`, `wait`, `send_message` are orchestration and produce no events.

### Antigravity (best effort)

`~/.gemini/antigravity/conversations/*.db` and `~/.gemini/antigravity-cli/conversations/*.db`. Tripup never opens these in place (opening a WAL database creates files in Antigravity's folder): it copies the `.db` (and `-wal` if present) to a temp dir, opens the copy, and deletes it afterwards. A failing file records its error and is skipped.

- `steps.step_type = 132` payloads are protobuf. A small field walker finds the message with a `call_*` ID, a tool name, and a JSON argument string: `view_file` (`AbsolutePath`, `StartLine`, `EndLine`) and `read_file` (`Path`) → `read`; `run_command` (`CommandLine`, `Cwd`) → `exec` plus shell parser output; `grep_search`/`find_by_name` → `search`; `replace_file_content`/`write_to_file` → `edit`. The step's own timestamp message gives `ts`.
- The workspace is the first `file:///` string in `trajectory_metadata_blob`; with none, the session is `unassigned`.
- Results are not readable (encrypted payloads), so Antigravity events never carry evidence.
- Each changed database is re-read whole (they are small); the event key's "offset" is the step `idx`. A database's fingerprint includes its `-wal` file (size and mtime), since commits land there first.

### Shell commands

One shared parser (`packages/core/src/shell/parse.ts`) turns a command string and cwd into reads and searches. It splits on `;`, `&&`, `||`, `|`, newlines, follows `cd <literal>`, and resolves paths against the cwd (`~` expands to home).

Exact forms (ranged reads):

| Command | Read |
|---|---|
| `cat f…`, `nl [-ba] f`, `less f` | whole file |
| `head -n N f`, `head -N f`, `head f` | lines 1..N (10 by default) |
| `tail -n N f` | last N lines (`fromEnd: N`) |
| `tail -n +K f` | lines K..end |
| `sed -n 'a,bp' f`, `sed -n 'ap' f`, `sed -n 'a,bp;c,dp' f` | one read per range |
| `nl -ba f \| sed -n 'a,bp'`, `cat -n f \| sed -n 'a,bp'` | lines a..b |
| `rg …`/`grep …` | a `search` per path operand (cwd when none) |

A command naming several files yields one event per file. `rangeShared` marks a read whose output is not its own: the command produced several reads (several files or several ranges) or ran other commands that print. A command whose stdout goes elsewhere (`> f`, `>> f`, `&> f`, `>&2`) also marks its reads `rangeShared`, since the result does not show their output; `2>…` does not. `reader | sed` ranges need a literal file and an actual `sed`; `sed` with several files is not exact (it numbers them as one stream). A segment with variables, command substitution, globs, brace expansion, heredocs, unknown flags, or extra pipeline stages is not fully parsed: its literal path operands become range-less touches (`exact: false`) and the `exec` event is marked `parsed: false`. Range-based detectors use exact reads only.

### Normalized events

Shapes are defined in `packages/contracts/src/events.ts`. Every event has `kind`, `ts`, `callId` (when it came from a tool call), and `tool` (the agent's tool name).

| Kind | Fields |
|---|---|
| `read` | `path` (realpath where the file exists), `startLine`, `endLine` (null = to end), `fromEnd`, `whole`, `exact`, `rangeShared`, `via` (`Read`, `shell:sed`, `view_file`, …); result columns `resultLines`, `evidence` |
| `search` | `path`, `pattern`, `via` |
| `skill_load` | `name`, `via` (`Skill`, `slash_command`, `codex_skill`) |
| `exec` | `command`, `cwd`, `parsed`; result columns `exitCode`, `resultError` |
| `edit` | `path`, `via` |
| `tool_error` | `tool`, `message` (first 500 chars) |
| `user_message` | `text` |
| `assistant_end` | — |
| `compaction` | — |

Read evidence (`evidence`), derived from the tool result, first match wins:

- `past_end`: the Read tool's "shorter than the provided offset" warning, or a Read result with `numLines = 0` and `startLine > totalLines`.
- `missing`: "No such file or directory" on a line naming the file, or the Read tool's "File does not exist".
- `error`: any other error result (failed command, denied tool call).
- `empty`: an exact read whose output is its own (not `rangeShared`) and whose command succeeded with zero output lines.
- `ok`: anything else with a result. `null` until the result arrives.

`resultLines` is the number of lines the read returned: Read's `numLines` (or its numbered lines), the stdout lines of a Bash command (Claude appends stderr and "Shell cwd was reset" notices to the result text, so stdout is counted from `toolUseResult.stdout`), or the `aggregated_output` lines of a Codex command item. It is null when the output is shared (`rangeShared`) or unknown (the Codex JavaScript fallback, where the script decides what it prints).

### User messages

`user_message` holds only text the user typed. Everything else is dropped structurally and counted per source file by reason (`source_files.filter_counts`):

| Reason | Rule |
|---|---|
| `meta` | Claude `isMeta` records (skill bodies, caveats, coordinator and peer messages) |
| `compaction_summary` | Claude `isCompactSummary` |
| `slash_command` | text starting with `<command-name>`/`<command-message>` (emits `skill_load` unless built-in) |
| `local_command` | `<local-command-*>`, `<bash-input>`, `<bash-stdout>`, `<bash-stderr>` |
| `system` | `<task-notification>`, `[Request interrupted…]`, `promptSource: "system"`, origin kinds other than `human` |
| `t3_injected` | T3 Code envelopes: `[T3 Code: …]`, `Delegated task …`, `You are in a side chat beside the main thread`, `Update on pull request #…`, `Context handoff (…)` |
| `subagent_prompt` | any user text in a subagent transcript |

T3 Code appends quoted assistant text to a typed message as an `<assistant_citations>` JSON block with `[assistant-quote-N]` markers. Both adapters keep the typed text and each citation's `comment` (the user's) and drop the quoted text (the assistant's).

## Projects and scopes

A project is a git repository, identified by the realpath of its main working tree. A session's project comes from its cwd (Claude: first cwd of the main transcript; Codex: `session_meta.cwd`; Antigravity: workspace URI), realpath'd where it exists:

1. The path exists: find the nearest `.git`. A `.git` directory → its parent is the project. A `.git` file (worktree) → follow `gitdir:` and its `commondir` to the common dir; the project is the common dir's parent. This is `git rev-parse --git-common-dir` done with file reads. The directory that held `.git` is the session root.
2. The path is gone: the nearest existing ancestor that resolves through step 1 (a deleted `<repo>/.claude/worktrees/x` resolves to `<repo>`), ignoring the home directory and `/`.
3. Still unknown: the existing siblings under the same parent (`~/.t3/worktrees/<Repo>/<id>` has hundreds) that resolve through step 1; if they all agree, that project.
4. Still unknown: Codex `git.repository_url` matched against known projects' `origin` URLs.
5. Otherwise `unassigned`, retried every sweep. Only step 1 answers (an existing cwd) are cached per cwd for the worker's lifetime; inferred answers (steps 2–4) and failures are recomputed, since they depend on the session's remote and on what exists now.

Scopes: `global` (documents under user-level skill and instruction dirs) and one scope per project. A trip-up belongs to the scope of the document it is about, or to the project of its sessions when no document is involved. A global trip-up shows a per-project breakdown.

## Catalog

Discovered documents:

- Global: `~/.agents/skills/**`, `~/.claude/skills/**` (symlinks followed; documents deduplicated by realpath, so most land in `~/.agents/skills`), `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex/skills/**`, `~/.gemini/config/skills/**`. Read-only: `~/.claude/plugins/cache/**/skills/**`, `~/.codex/plugins/cache/**/skills/**`, `~/.claude/skills/synced/**`.
- Project: `AGENTS.md`, `CLAUDE.md`, `.claude/skills/**`, `.agents/skills/**` at the project root.

Every regular file under a skill dir is a document (skill `SKILL.md` and its references); dot-directories, `node_modules`, and binary files (images, fonts, archives) are skipped, and files over 1 MB are recorded without content. Markdown files get sections.

Versions: each content hash is a `document_versions` row with line count, byte size, and `first_observed_at` (when Tripup first saw that content). Every change of a document's content, and its removal (null hash), is a `document_observations(document, observed_at, hash)` row stamped with the time the file was read, so content that returns to an earlier version (A → B → A) is answered correctly. Tripup knows a version only from its own observation: an event before the first observation has no known version. Catalog and capture work read and hash files outside any transaction and then write in one short SQL-only transaction; a file that exists but cannot be read is retried next sweep rather than recorded as absent.

Session documents: when a session's root exists at ingest, the worker hashes the project's documents at that root (the worktree the session ran in, not the main checkout) and stores `session_documents(session, document, hash)` (null hash = absent there, including documents gone from the main checkout). A session whose cwd changes (the main transcript replaces a subagent's) drops its capture and is captured again. Project-document events join through this table. Global documents join by timestamp: the latest observation at or before the event, else unknown.

## Detectors

Each detector is a versioned function `(session, events, catalog) → Finding[]` with an eligibility predicate that follow-up reuses. The catalog attributes findings to documents; it never makes them fire. Findings carry the detector version and are replaced per `(session, detector)` in one transaction; a version bump re-detects. Sessions are detected once idle 30 minutes (no new events) and again if new events arrive.

A **touch** of a skill: a `skill_load` of it, a `<command-name>` slash command naming it, or a read, search, or exec whose path or command text contains a path under the skill's real directory.

| Detector | Fires when | Eligible session |
|---|---|---|
| `read_past_end` | a read of a catalog document has `evidence = past_end`, or `evidence = empty` with `startLine > 1` | session read the document |
| `missing_file` | a read of a path under a skill or doc folder has `evidence = missing` | session touched the skill |
| `reread_loop` | 3+ exact reads of the same document range in one transcript, with no edit of that file, compaction, or user message between them | session read the document |
| `unused_skill` | a user-authored (not read-only) skill installed for the whole window (default 30 days) had zero touches while 20+ sessions ran in its scope; plugins get one rolled-up, non-applicable finding per plugin | n/a (scope-level); follow-up: any touch after apply |
| `repeated_correction` | 2+ sessions in a scope have user corrections that classify to the same rule | session in the scope that performed the action the rule governs |

`repeated_correction` uses the model. Per session, the `user_message` events with their preceding agent actions go to the `detect` provider in one call, which returns `{ corrections: [{ messageEventId, rule, appliesTo: { tool, pattern } }] }`. Rules are clustered by normalized text plus token overlap; clusters with 2+ sessions become trip-ups. If a loaded document already states the rule, the trip-up says "rule loaded, then broken". Its follow-up reports a recurrence count with no verdict.

Trip-ups group findings by `(detector, scope, subject)`. Counts, first and last seen, and agents are computed by query; evidence is up to 10 event references with excerpts.

## Fixes

The `fix` provider receives the trip-up, evidence excerpts, the current content of the target documents, and the fix ladder (doc edit, skill edit, skill description, remove reference, hook, lint rule, architecture). Output schema:

```ts
{
  kind: "doc_edit" | "skill_edit" | "skill_description" | "remove_reference" | "hook" | "lint_rule",
  summary: string,
  rationale: string,
  changes: Array<
    | { path: string; edits: Array<{ oldText: string; newText: string }> } // existing file
    | { path: string; newContent: string }                                 // new file only
  >
}
```

Validation and apply rules:

- Targets are existing catalog documents, or new files under a user-authored skill dir, checked after realpath. Read-only documents (plugin caches, `~/.claude/skills/synced`) show the finding with no apply.
- Each `oldText` must match exactly once in the file's current content.
- v1 applies `doc_edit`, `skill_edit`, `skill_description`, `remove_reference`. `hook` and `lint_rule` are shown as text only.
- The proposal stores each target's content hash at generation time; apply refuses when a file changed since.
- Apply writes each file atomically (temp file + rename) after storing its previous content under `backups/`. A multi-file apply that fails part way restores the files already written. Revert restores the stored content under the same hash check.
- The CLI's `fix apply` and `fix revert` require TTY confirmation. Nothing is committed to git.

## Follow-up

Computed from findings by query, never from stored counters.

- Baseline: eligible and tripped sessions over the trip-up's window (30 days) before apply. With fewer than 10 eligible baseline sessions there is no verdict, only counts. Baseline trip rate `p0 = tripped / eligible`.
- After apply, a session is eligible when it is eligible for the detector, started after the apply, and had the applied hash (`session_documents` for project documents; global documents are shared, so start time suffices). It is evaluated once idle 30 minutes.
- When sessions run in scope but none had the applied hash, the view says "no session has the fix yet: commit and merge it" instead of watching.
- With `n` eligible sessions after apply and `k` tripped:
  - `working` when `P(X ≤ k | Binomial(n, p0)) < 0.10`;
  - `failing` when `P(X ≥ k | Binomial(n, p0 / 2)) < 0.10`;
  - otherwise `watching`, which ends `inconclusive` after 40 eligible sessions or 30 days.
- Scope-level detectors (`unused_skill`): `working` on any touch after apply.
- A failing fix offers the next rung of the ladder and pre-fills generation with "the previous fix (kind) did not work".

## Providers

One interface: `status()` (installed, signed in, version), `models()`, `generate({ prompt, schema, model, effort })` → zod-validated JSON. Every CLI call runs in the fixed `<dataDir>/provider-run` directory (Claude creates a `~/.claude/projects` entry per cwd; one fixed dir keeps that to one, and ingest ignores sessions there).

- **Claude Code**: `claude auth status --json`; generate with `claude -p --output-format json --json-schema <schema> --model <m> --tools "" --no-session-persistence --disable-slash-commands --strict-mcp-config`, prompt on stdin. Classification calls (`detect`) add `--setting-sources ""` so user hooks and instructions cannot steer them.
- **Codex**: `codex login status`; generate with `codex exec --ephemeral -s read-only --skip-git-repo-check --model <m> --output-schema <file> --output-last-message <file> -` with hooks and MCP servers disabled via `--config`.
- **Ollama**: `GET http://localhost:11434/v1/models`, `POST /v1/chat/completions` with `response_format: json_schema`.

Two roles, each with its own provider and model: `detect` (default Ollama if running, else none, which disables `repeated_correction`) and `fix` (default the first signed-in CLI). Timeouts, one retry, and the raw output stored on failure.

## Database

SQLite at `<dataDir>/tripup.db`, WAL, `foreign_keys = ON`, `busy_timeout = 5000`, migrations tracked with `PRAGMA user_version` (`packages/core/src/db/migrations.ts`). Phase-1 tables:

```sql
projects(id, root UNIQUE, name, remote_url, created_at)
sessions(id, agent, external_id, UNIQUE(agent, external_id), cwd, cwd_from_main,
         root,                       -- worktree root the session ran in, when known
         project_id → projects, project_status ('pending'|'resolved'|'unassigned'|'ignored'),
         project_via ('git'|'ancestor'|'siblings'|'remote'), git_remote,
         started_at, last_event_at, documents_captured_at)
source_files(id, path UNIQUE, agent, role ('main'|'subagent'), session_id → sessions,
             size, mtime_ms, inode, consumed_offset, parser_version, state (JSON adapter state),
             parse_errors, filter_counts (JSON), error, gone_at, ingested_at)
events(id, source_file_id → source_files ON DELETE CASCADE, line_offset, seq, session_id → sessions,
       kind, ts, tool, call_id, dedupe_key UNIQUE, path, start_line, end_line, data (JSON),
       result_lines, result_evidence, result_error, exit_code,
       UNIQUE(source_file_id, line_offset, seq))
documents(id, scope ('global'|'project'), project_id → projects, path UNIQUE (realpath), rel_path,
          kind ('instructions'|'skill_file'), skill_name, skill_dir, read_only,
          size, mtime_ms, current_hash, first_observed_at, gone_at)
document_versions(id, document_id → documents, hash, line_count, byte_size, first_observed_at,
                  UNIQUE(document_id, hash))
document_observations(document_id → documents, observed_at, hash)   -- hash NULL = removed
sections(version_id → document_versions ON DELETE CASCADE, idx, level, title, start_line, end_line,
         PRIMARY KEY(version_id, idx))
session_documents(session_id → sessions, document_id → documents, hash, captured_at,
                  PRIMARY KEY(session_id, document_id))
```

Indexes: `events(session_id, ts)`, `events(call_id)`, `events(kind, path)`, `sessions(project_id)`, `source_files(session_id)`.

Later phases add, in new migrations: `findings(session_id, detector, detector_version, subject, document_id, event_ids, …)` replaced per `(session, detector)`; `fix_proposals(id, tripup_key, status, error, kind, changes, base_hashes, prompt, raw_output, …)`; `applies(id, proposal_id, applied_at, reverted_at, backups, applied_hashes)`; `settings(key, value)`.

## API, app, CLI

- The core serves HTTP on `127.0.0.1` on a random port with a per-launch bearer token. JSON endpoints mirror the CLI commands; `/events` is an SSE stream of changes for the UI.
- Every CLI and API JSON response is an envelope `{ schemaVersion: 1, ok: true, data } | { schemaVersion: 1, ok: false, error: { code, message } }` (`packages/contracts/src/envelope.ts`).
- `tripup` CLI: `status`, `scan`, `scopes`, `tripups [--scope]`, `tripup show <id>`, `fix generate|show|apply|revert <id>`, `followups`, `providers`, `settings get|set`, `mcp`. Every command takes `--json`.
- `tripup mcp`: tools `list_scopes`, `list_tripups`, `get_tripup`, `list_followups`, `skill_usage`, and `propose_fix` (generation only; applying stays a human action in the app or CLI).

## UI

Toolbar with scope picker (All projects · global skills, then projects) and the fix model; sidebar with Trip-ups, Follow-up, Skills and docs, Settings; Trip-ups list and detail (what the agent had, where it happens per project, what happened, suggested fix diff, apply); Follow-up list and detail (before/after session squares, ladder, keep, revert, escalate, "no session has the fix yet"); Skills and docs (usage per document and section heatmap, touch share per agent); Settings (provider and model per role, effort, follow-up window, sources on or off).

## Testing

- Adapters and the shell parser: fixture tests modeled on real line shapes for all three agents (Claude subagent transcripts, Codex command items, JavaScript `exec` fallback, `.zst`, Antigravity protobuf payloads).
- Ingest: partial lines, truncation, re-ingest on parser version bump, dedupe across files, vanished files.
- Projects: worktrees, missing paths resolved by ancestors and siblings, remote URLs.
- Detectors and follow-up verdicts: table tests on synthetic sessions, including boundary cases (range ends exactly at the last line, document changed mid-window, fix not yet merged).
- Fix apply and revert: hash conflict refusal, `oldText` not unique, atomic write, rollback, path escape and read-only rejection.
- Providers: command construction tested; real calls behind an opt-in env var.
- Real data: `pnpm --filter @tripup/core ingest:real` ingests this Mac's logs into a temp data dir and prints counts, timings, and where `past_end` evidence lands.
