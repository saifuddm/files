# Tripup architecture

Tripup is a local Mac app that reads the session logs of coding agents (Claude Code, Codex, Antigravity), finds the files agents trip over, writes a fix with the agent subscription you already pay for, and then watches later sessions to see whether the fix worked. A trip-up can be about any file in a repository: code, tests, docs, config, instructions, or skills. The main signal is you correcting an agent: Tripup works out which file the agent read that led it wrong, and that file is the trip-up. It works per project, or across all projects for global skills and instructions.

This document is the single source of truth for the design. Every later phase builds against it; when code and this document disagree, fix one of them in the same change.

## Goals and non-goals

Goals:

- Read every Claude Code, Codex, and Antigravity session on this Mac, incrementally. Reading and the deterministic detectors never send anything off the machine; classifying corrections sends a session's correction messages and short excerpts of blamable files to the `detect` provider, only after the user acknowledges that project's prompt (or with a verified local model).
- Group sessions by project, with worktrees mapped back to their main repository, and treat global skills as their own scope.
- Record which repository files agents read, search, and edit, for every file, without hashing whole repositories.
- Find trip-ups with deterministic detectors that fire on evidence in the tool results; use a model only where text must be understood (user corrections, and which file read before a correction misled the agent).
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
  desktop/     Electron main + preload; runs the core in a utilityProcess, opens the window
```

Data dir: `~/Library/Application Support/Tripup/`, overridable with `TRIPUP_DATA_DIR` (tests and development use temp dirs). It holds `tripup.db` (+ WAL), `core.lock`, `core.pid`, `core.json`, `backups/` (fix apply backups), `provider-run/`, the fixed working directory for provider CLI calls, and `electron/`, the desktop app's Chromium profile (Electron's `userData`), kept apart from the core's files.

## Process model

One core process owns every write, the watcher, and all background work.

- On start the core takes `core.lock` in the data dir: a small SQLite file on which the owner holds a write transaction (`BEGIN IMMEDIATE`) for its whole life. The lock is a kernel file lock, so it is released when the owner exits or crashes; there is no stale lock to detect and no window where two processes both own it. The owner writes its pid to `core.pid` (for messages only). A second core fails to start with "another Tripup core is running (pid N)".
- Once its HTTP server listens, a core that runs until stopped (the app's, `tripup serve`) publishes `core.json` (`pid`, `port`, `token`, `startedAt`, `version`, `dataDir`; mode 0600, written via temp file + rename) and removes it on exit (only if it still holds this core's token). A command-scoped core (the CLI's in-process core, `publish: false`) never writes it: it closes when its command ends, so nothing else may rely on it.
- `startCore(paths, options)` (`packages/core/src/core.ts`) is the one entry: lock, migrate, ingest worker, fix service (which reconciles any fix journal entry left pending), HTTP server, `core.json`; `close()` undoes it in reverse. Nothing outlives the database: closing cancels running fix generations (their provider process groups are killed) and records them `failed` before the database closes, and sends the ingest worker a `cancel` that it handles at once (not queued behind the sweep), stopping the sweep between files and killing any classification call; a worker that has not stopped 10 s later is terminated. `connectToCore(dataDir)` (`packages/core/src/client.ts`) reads `core.json`, checks the pid, and returns `createApiClient(...)` from `@tripup/contracts`, a typed client for every endpoint plus the SSE stream that runs wherever `fetch` does (CLI, Electron, browser).
- Inside the core, ingest, catalog, project resolution, and detection run in one `worker_thread` with its own SQLite connection: the bulk writer. The main thread serves HTTP and owns the watcher; it only writes small rows (settings, fix proposals, applies) in short `BEGIN IMMEDIATE` transactions. Both connections use WAL and `busy_timeout = 5000`, so the main thread never waits on a long ingest transaction for more than one file's chunk.
- The CLI and `tripup mcp` read `core.json`, check that the pid is alive, and call the HTTP API. With no core running, a command starts a core in its own process (taking the lock) for the command's duration, with no initial sweep, watcher, or timer, and says so in human output: reads see the data as of the last scan, `scan` sweeps, `fix generate --wait` keeps it until the proposal settles. `fix generate` without `--wait` needs a published core (exit 3), since generation outlives the command. `tripup mcp` does the same per tool call, one in-process core at a time. While another command's core holds the lock, a command (and `tripup serve`) waits for it, up to 30 s, then fails with `conflict`.
- `acquireCore` and `holdCore` (`packages/core/src/holder.ts`) are the shared way to get a core when another process may own the lock: attach to the published core if it answers, otherwise start one, and while an unpublished (command-scoped) core holds the lock, look again every 250 ms. `holdCore` is for long-lived processes: after attaching it watches the owner (its pid, and that `core.json` still names it) and, when the owner stops, attaches to the next published core or takes the lock itself.
- Bundles emit the ingest worker as its own file and pass it to `startCore` as `workerUrl` (the default, `./worker.ts` next to the ingest service, is right only when Node runs the sources). The CLI bundle is `apps/cli/dist/tripup.mjs` with `ingest-worker.mjs` beside it.
- The Electron app runs `holdCore` in a `utilityProcess` and receives port and token over IPC: it owns the core, or attaches to a published one (`tripup serve`) and takes over when that one stops, or waits while a CLI command's in-process core holds the lock. See App (desktop).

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
- Tool results join to their calls by call ID: when a result is ingested, every stored event with that call ID gets `result_lines`, `result_evidence`, `result_error`, `exit_code`, and the sessions owning those events are marked for detection again (a result can arrive sweeps after its call without moving the session's last event time).
- A session left with no events (its only file re-read from the start with nothing in it) loses its findings at once, since a session without events is never detected again.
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
- `FileChange` items → `edit` (in fallback mode, `apply_patch` custom tool calls instead). `compacted` records → `compaction` (the matching `ContextCompaction` item is not counted twice). `task_complete` → `assistant_end`. A JavaScript `exec` script that fails ("Script failed") → `tool_error`, in every file; command items record their exit code on the `exec` event. A literal counts only when it is the whole property value (`"git -C " + dir` is not); a `workdir` that is present but not a literal (including shorthand `{ cmd, workdir }` and spread `{ ...opts }` properties) leaves the cwd unknown, so relative paths stay unresolved.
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
| `read` | `path` (realpath; for a missing file, its nearest existing ancestor's realpath plus the rest, so `/tmp/x` and paths under symlinked skill dirs match the catalog), `startLine`, `endLine` (null = to end), `fromEnd`, `whole`, `exact`, `rangeShared`, `via` (`Read`, `shell:sed`, `view_file`, …); result columns `resultLines`, `evidence` |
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

Matching a session's paths to project documents uses the session's working tree (`sessionRoot` in `projects/resolve.ts`): the root from step 1 when the cwd exists; for a session whose cwd is gone (a deleted worktree, steps 2–4), a root inferred from the cwd: `~/.t3/worktrees/<Repo>/<id>` or `<repo>/.claude/worktrees/<id>` when the cwd has that layout, the cwd itself when siblings agreed (each sibling is a worktree root), or the main tree when the cwd is inside it. Paths under that root match project documents by their relative path, for touches, usage, and every detector. Such sessions have no `session_documents` capture (the worktree cannot be read), so the version they saw is unknown: their reads count toward a document's sections only while the document has never changed.

Scopes: `global` (documents under user-level skill and instruction dirs) and one scope per project. A trip-up belongs to the scope of the document it is about, or to the project of its sessions when no document is involved. A global trip-up shows a per-project breakdown.

## Catalog

Discovered documents:

- Global: `~/.agents/skills/**`, `~/.claude/skills/**` (symlinks followed; documents deduplicated by realpath, so most land in `~/.agents/skills`), `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex/skills/**`, `~/.gemini/config/skills/**`. Read-only: `~/.claude/plugins/cache/**/skills/**`, `~/.codex/plugins/cache/**/skills/**`, `~/.claude/skills/synced/**`.
- Project: `AGENTS.md`, `CLAUDE.md`, `.claude/skills/**`, `.agents/skills/**` at the project root.
- Blamed files: any other project file a `misled_by_file` fix was generated for, kind `repo_file`, so its versions, session captures, and follow-up work like any document's. The catalog never walks a whole repository, and a blame alone adds nothing (a false blame costs no catalog rows): a file joins on the sweep after its first fix is generated, and stays while it exists. It must be blamable (see below).

Every regular file under a skill dir is a document (skill `SKILL.md` and its references); dot-directories, `node_modules`, and binary files (images, fonts, archives) are skipped, and files over 1 MB are recorded without content. Markdown files get sections. A SKILL.md's front matter sets `documents.user_only` when it has `disable-model-invocation: true` (a top-level key; read with each new content).

Versions: each content hash is a `document_versions` row with line count, byte size, and `first_observed_at` (when Tripup first saw that content). Every change of a document's content, its removal, and a change to content too large to read (both a null hash: no known content) is a `document_observations(document, observed_at, hash)` row stamped with the time the file was read, so content that returns to an earlier version (A → B → A) is answered correctly. Tripup knows a version only from its own observation: an event before the first observation has no known version. Catalog and capture work read and hash files outside any transaction and then write in one short SQL-only transaction; a file that exists but cannot be read is retried next sweep rather than recorded as absent. A main-checkout session's capture (which takes the catalog's current hashes) waits while any of the project's catalog rows is behind its file on disk (size or mtime differ, as after a failed read), so it never records the old hash.

Session documents: when a session's root exists at ingest, the worker hashes the project's documents at that root (the worktree the session ran in, not the main checkout) and stores `session_documents(session, document, hash)` (null hash = absent there, including documents gone from the main checkout). A session whose cwd changes (the main transcript replaces a subagent's) drops its capture and is captured again. Project-document events join through this table. Global documents join by timestamp: the latest observation at or before the event, else unknown.

## Detectors

Each detector is a versioned function `(session, events, catalog) → Finding[]` with an eligibility predicate that follow-up reuses. The catalog attributes findings to documents; it never makes them fire. Findings carry the detector version and are replaced per `(session, detector)` in one transaction; a version bump re-detects. Sessions are detected once idle 30 minutes (no new events) and again if new events arrive.

A **touch** of a document is a tool call that involved it: a read, search, or edit of its path, a `skill_load` or `<command-name>` slash command naming its skill (for SKILL.md), or a read, search, or exec whose path or command text names a path under its skill's real directory (for the skill's SKILL.md). One touch per (tool call, document): a shell command is an exec event plus a read or search event per file it parsed, all with the call's id, and counts once, stored as its read event if it has one (else another direct event, else the exec), so a command that reads a document twice is one read; events without a call id are one touch each. Touches are stored in `document_touches` (replaced with the session's findings) and feed `unused_skill`, follow-up eligibility, and the Skills and docs view (reads and touches per document and section, by agent; agent skew is a column there). A touch is `direct` when the event is about the document itself: a read, search, or edit of its path, or a load of its skill (for SKILL.md). A read of another path in the skill (a missing file, say) or a command naming the skill's directory touches the skill's SKILL.md but is not a read of it. Reads in Skills and docs, the section heatmap, and "rule loaded" claims count only direct reads. Rule claims count only reads of the version on disk now (`session_documents` for project documents, the observation at or before the event for global ones); a read before Tripup's first observation has no known version and is not counted there. The section heatmap places exact reads of the version on disk now, and exact reads of an unknown version when every observation of the document is its current content (no change observed since Tripup first saw it; counted as `assumed`); every other read is accounted for in `readMapping` as not mapped, because the file changed since (`changedSince`) or the read's line range is unknown (`rangeUnknown`), and the UI says so above the sections, so a document's read total never silently disagrees with its sections. Documents are labeled `~/<relPath>` when global and by their path relative to the project root when in a project (`documentLabel` in contracts), in the app and in `tripup usage`.

**File touches** cover every file, not only catalog documents. Each read or edit event whose path lies under the session's root (the same root as above), or under the project's main checkout for a worktree session that reads it by absolute path, is a `file_touches(session, event, project, rel_path, kind)` row, one per (tool call, path) like document touches (a call that reads and edits a file is an edit), keyed by the path relative to the root so a file read in a worktree and in the main checkout are the same file. Searches are left out (their path is usually a directory), and so are failed or missing reads and anything under `.git`. Nothing is hashed or read from disk for them. They feed the Files view and follow-up eligibility for `misled_by_file`. A file's kind (`fileKind` in contracts) comes from its path: `skill` (under a `skills/` directory), `instructions` (AGENTS.md, CLAUDE.md, GEMINI.md), `test` (`test`/`tests`/`__tests__`/`spec`/`e2e` directories, `*.test.*`, `*.spec.*`, `*_test.*`, `test_*`), `docs` (Markdown, `.mdx`, `.rst`, `.txt`, `docs/`), `config` (dotfiles, `*.json`, `*.yaml`/`.yml`, `*.toml`, lockfiles, `*.config.[cm]js/ts`, `Dockerfile`, `Makefile`), else `code`.

**Blamable files** (`detect/blamable.ts`): a project file a correction may blame, which is the only kind labeled for the classifier, shown to it, cataloged, or fixed. It is inside the project, tracked by git (one `git ls-files -z` per root per pass, the session's root first, else the main checkout), not binary, not under a generated or vendored directory (`node_modules`, `dist`, `build`, `.next`, `vendor`, …), and not a likely secret (`.env*` including `.env-prod`, `.npmrc`, keys, certificates, credentials). Every reader resolves the file the same way (`resolveProjectFile`): at the first root that is a git working tree and has the file, its realpath must stay inside that root's realpath, and its path there (not the symlink's) must be blamable, tracked, and a regular file of at most 1 MB; the file read is that resolved path, so a symlink or another checkout never stands in for the file checked. This covers loaded instruction files and loaded project skills too. Global documents count when they are not a secret or binary and their catalog path is still their realpath. The fix prompt applies the same rule to every document it shows (`shareablePaths`): a file under a project only when it resolves to itself, a global one only when it is a shareable catalog document.

**Corrections name the file that misled the agent.** Candidate messages are built from the session's events in time order (so a subagent's reads land before the message that follows them). Each carries the files the agent had: the instruction files loaded at session start (the project's root AGENTS.md and CLAUDE.md, and the agent's own global one, marked `loaded`), then the blamable files read since the last compaction (not cleared at each user message), up to 12, newest last, leaving out files the session itself edited earlier. Each file is labeled `f1…fN` with its project-relative path (`~/…` for a global document) and its range (lines a-b, the last N lines, the whole file, or unknown, which shows no lines), and shows up to 15 numbered lines from the file as it is on disk now (session root, else main checkout): windows of 5 lines around the lines that share the most words with the message, within the read's range, else its first lines; whole lines while they fit in 24k characters per prompt (`detect/2`). The classifier answers per correction `source: { fileId, quote, why }`. A blame counts only when its file was listed under that message and its quote (whitespace normalized, 8+ characters) occurs in one of the lines shown for that file there (shown windows are not contiguous, so text across lines could be stitched from different places); otherwise the correction is kept without a source. The correction stores `source_rel` (project files) or `source_document_id` (global documents), `source_quote`, `source_why`, and `source_lines` (the range read, or `loaded`). Corrections also count factual mistakes about the codebase, not only process rules (the cue words include doesn't, isn't, incorrect, outdated, actually, should be); new requirements and product decisions stay out.

| Detector | Fires when | Eligible session |
|---|---|---|
| `read_past_end` | a read of a catalog document has `evidence = past_end`, or `evidence = empty` with `startLine > 1` | session read the document |
| `missing_file` | a read of a path under a skill dir (not itself a catalog document) has `evidence = missing`; one trip-up per skill, the missing paths are its members. The detail says, from the skill's files on disk now, which members the skill links to (a file names them by their path in the skill, or relative to that file's directory; a bare file name in SKILL.md names the file next to it, not one under `references/`: a stale link to edit) and which an agent guessed (nothing names them: the skill needs a list of its files, not a link fix) | session touched the skill |
| `reread_loop` | 3+ exact reads of the same document range in one transcript, with no edit of that file, compaction, or user message between them; reads that failed, and reads whose output is shared (one command reading several files) or redirected, do not count | session read the document |
| `unused_skill` | a user-authored (not read-only) skill installed for the whole window (default 30 days) had zero touches while 20+ sessions ran in its scope. A scope's unused skills roll up into one trip-up (subject `unused-skills`) whose members are the skills' directories (absolute for global skills, project-relative for project skills); each member is fixed on its own. Manual-only skills (SKILL.md front matter `disable-model-invocation: true`; also `yes`/`on`, quoted, or with a trailing comment) stay in the roll-up, marked `userOnly` and listed in `manualOnlyMembers`, and the title counts them ("28 skills unused … (20 manual-only)"). Agents never load them on their own, so no rung of the fix ladder helps (a live eval scored every AGENTS.md pointer for them 2/5): they get no fix (fix prompt and generation answer `bad_request` for them, `fixPerMember` and the CLI's default member skip them), and the app, CLI, and MCP show them as their own group ("Manual-only: you have to invoke these yourself … consider removing them") apart from "Agents can load these, but didn't". A roll-up of only manual-only skills is not applicable, with `noFixReason: "manual_only"` (a read-only document or a plugin or synced roll-up has `"read_only"`; every trip-up summary carries the field, null when fixable), so lists tag it "Manual-only" (CLI FIX column `manual`, `read-only` for the others) and keep it out of the read-only plugin group. Plugins get one rolled-up, non-applicable finding per plugin | n/a (scope-level); follow-up: any touch of the fixed skill after apply |
| `misled_by_file` | a user correction names a source file with a proven quote: one finding per (session, file), subject the file's project-relative path (a global document's path, in the global scope); one correction is enough. Recomputed every pass from the stored corrections. Whether it can be fixed is decided when the trip-up is read: a project file is fixable while it exists in the main checkout as a blamable file (`noFixReason: "not_found"` otherwise: deleted, renamed, or only in a worktree); a global document while it is writable. The detail lists the corrections (`blames`: what the user wrote, the quote, why, the lines read, the rule). | the session read the file (`file_touches`, or a direct, successful read in `document_touches` for a global document) and could have been corrected: it has no typed user message, or its classification is current |
| `repeated_correction` | 2+ sessions in a scope have user corrections that classify to the same rule; corrections that blame a file count too (blame is a model's judgment; a repeated rule is the stronger signal), and the detail lists the files they blamed | every session in the scope (no verdict, recurrence count only) |
Installed means the earlier of the SKILL.md birth time and Tripup's first observation of it. `unused_skill` is recomputed every pass, since its window moves with time.

`repeated_correction` uses the model. Typed user messages are prefiltered by wording (no, don't, instead, stop, we use, …); only those (up to 12 per session, 1,500 characters each) go to the `detect` provider, one call per session, each with up to 8 agent actions before it. Messages are labeled `m1…mN` in the prompt and the reply `{ corrections: [{ messageId, rule, appliesTo: { tool, pattern } }] }` is mapped back to message dedupe keys and stored in `corrections`. At most 20 sessions are classified per pass, newest first, selected by one function (`classificationSessions`) that the prompt preview also uses: the preview shows the next session the classifier would send for the project (or, when all are classified, the newest with candidate messages), with no cap on how far back it looks; a failure is recorded in `session_detections` with the raw output and retried after 6 hours. For a non-local provider nothing is sent for a project until its prompt has been shown and acknowledged (`GET /v1/detect-prompt`, `POST /v1/acks`). Rules are clustered per project, oldest first, each joining the first cluster of the same polarity (a rule starting with don't, do not, never, avoid, stop, not is negated; the stopwords drop those words from the tokens, so "Use npm" and "Don't use npm" would otherwise match) whose founding rule has the same normalized tokens or a token Jaccard overlap of 0.5 or more. Clusters are stored (`correction_clusters`) and tried before new ones, so a cluster keeps its founding rule, the subject, and the trip-up its key, even when an older session is classified after newer ones. Clusters with 2+ sessions become trip-ups. If a loaded document already states the rule, the trip-up says "rule loaded, then broken".

Per-session detection state is `session_detections(session, detector, version, last_event_at, error, raw_output)`: a session is re-detected when a version or its `last_event_at` differs. Per-session findings and touches are written in batches of 100 sessions, one transaction each.

Trip-ups group findings by `(detector, scope, subject)`; the key is a hash of the three. Counts, first and last seen, agents, and the per-project breakdown of global trip-ups are computed by query; evidence is up to 10 events with excerpts (`events.result_excerpt`, the first lines of the tool result); a shell command shows the line that names the event's path (else its last line), with "…" where lines are left out.

## Fixes

The `fix` provider receives the trip-up, evidence excerpts, the current content of the target documents, and the fix ladder (file edit, doc edit, skill edit, skill description, remove reference, hook, lint rule, architecture). For `misled_by_file` the targets are the proposal's own blamed file (resolved with `resolveProjectFile` against the main checkout at generation and again at apply, whether or not the catalog knows it; no other proposal's blamed file and no other `repo_file` is ever a target) and the project's instruction files, and the prompt includes each correction with what the user wrote, the verified quote, its `why`, and the lines the agent read; `file_edit` corrects the file itself (a stale doc paragraph, a misleading comment or name, an outdated example, a wrong test expectation), and a fix that changes behavior is out of scope (the fix prompt says to propose `architecture` text instead). Before the first prompt for a scope goes to a non-local provider, the API shows the exact prompt (`GET /v1/tripups/:key/fix-prompt`) and generation refuses with `ack_required` until `POST /v1/acks` records the acknowledgement for that (role, scope, provider). An acknowledgement binds to what was shown: the core remembers the provider and prompt shape (`fix/3`, `detect/2`, bumped when a prompt template changes what it sends) of the last preview per (role, scope) and refuses an acknowledgement (`conflict`) when the provider changed since, or when the request's `provider` or `shape` (the client passes the preview's) differ. Acknowledgements of an older shape do not count. A non-local provider is any CLI and any Ollama model not verified local (see Providers).

For an `unused_skill` roll-up (`fixPerMember` on the detail), fix-prompt and generation take `member`, one of the trip-up's members: the prompt, the proposal's subject document, and its follow-up are about that skill alone. The proposal stores its `member`, subject `document_id`, and title, since the scope-level finding goes away once the fix works. Output schema (validated form; the provider is asked for one shape with every property required, `edits` plus a nullable `newContent`, since Codex and Ollama structured output allow no unions, and it is normalized to this):

```ts
{
  kind: "file_edit" | "doc_edit" | "skill_edit" | "skill_description" | "remove_reference" | "hook" | "lint_rule",
  summary: string,
  rationale: string,
  changes: Array<
    | { path: string; edits: Array<{ oldText: string; newText: string }> } // existing file
    | { path: string; newContent: string }                                 // new file only
  >
}
```

Validation and apply rules:

- Paths must be absolute. Targets are existing catalog documents in the trip-up's scope, or new files under a user-authored skill dir in that scope, checked after realpath (a new file's nearest existing ancestor is realpath'd). Read-only documents (plugin caches, `~/.claude/skills/synced`) show the finding with no apply. A file may appear once per proposal.
- Each `oldText` must match exactly once in the file's current content, and edits must not overlap.
- v1 applies `file_edit`, `doc_edit`, `skill_edit`, `skill_description`, `remove_reference`. `hook` and `lint_rule` are shown as text only.
- File content is bytes. Hashes are of the bytes on disk (the same as the catalog's). Edits apply only to valid UTF-8 (a file that is not is refused, never decoded lossily) and are re-encoded exactly, BOM included.
- The proposal stores each target's realpath and content hash at generation time (null for new files) and a unified diff per file for display. Apply plans again and refuses when a target now resolves to another path, its bytes changed, or a new file now exists. A failed generation keeps the error and the provider's raw output on the row.
- Apply and revert are journaled: a `fix_journal` row (`pending`, with every file and its backup name) is committed before any file is touched, so a busy or failed database refuses the operation before it starts. Apply then writes each backup exclusively under `backups/` and verifies it against the base hash, then writes each file: right before each write the path must still resolve to itself (no symlink swapped in along it) and its bytes must still hash to the expected base; existing files are replaced atomically (temp file, fsync, rename), new files are created exclusively (a hard link of the temp file, which fails if anything appeared at the path); the bytes on disk are read back and checked. The `applies` row, the proposal's status, and the journal's `done` are committed together last.
- When a write fails part way, the files already written are put back under the same checks, newest first; a file that no longer holds what Tripup wrote (a later edit) is left alone. The error lists every path not restored, and the journal row is marked `failed` with them.
- Revert refuses unless every file still holds what apply wrote and every backup verifies against its base hash; it then restores them (new files are removed) the same way, and a failure part way puts back what it reverted.
- At startup, a `pending` journal row (the core stopped, or the final commit failed) is reconciled against the disk: an apply whose files all hold the applied bytes is recorded; otherwise every file holding the applied bytes is restored from its verified backup (a revert this way is then recorded), and files holding anything else are left and reported as not restored on the proposal's error.
- The CLI's `fix apply` and `fix revert` require TTY confirmation. Nothing is committed to git.

## Follow-up

Computed from findings by query, never from stored counters.

- Baseline: eligible and tripped sessions over the trip-up's window (30 days) before apply. With fewer than 10 eligible baseline sessions there is no verdict, only counts. Baseline trip rate `p0 = tripped / eligible`.
- After apply, a session is eligible when it is eligible for the detector, started after the apply, and had the fix in every file it wrote (`session_documents` for project documents, so a written file the catalog does not know yet means no session had the fix; global documents are shared, so start time suffices). A version has the fix when it is the applied bytes or a later version that still holds every edit's new text and none of the text an edit replaced (`fix_versions`, checked whenever the catalog or a capture observes a version of the file while the apply is active, including versions first seen before it), so commits on top of a fix keep counting. It is evaluated once idle 30 minutes. Eligibility uses the subject document stored on the proposal.
- When sessions run in scope but none had the applied hash, the view says "no session has the fix yet: commit and merge it" instead of watching.
- With `n` eligible sessions after apply and `k` tripped:
  - `working` when `P(X ≤ k | Binomial(n, p0)) < 0.10`;
  - `failing` when `P(X ≥ k | Binomial(n, p0 / 2)) < 0.10`;
  - otherwise `watching`, which ends `inconclusive` after 40 eligible sessions or 30 days.
  - Each tail is summed term by term (the upper tail directly, not as 1 − CDF), and a tail counts as below 0.10 only when it is below by more than 1e-9, so a tail of exactly 0.10 (2/10 baseline, 1 of 1 after) is not significant.
- Scope-level detectors (`unused_skill`): `working` on any touch after apply.
- `misled_by_file`: no verdict (one correction is a small sample, and blame is a model's judgment); the follow-up reports how many eligible sessions that had the fix were corrected again after reading the file, against the baseline counts.
- A failing fix offers the next rung of the ladder and pre-fills generation with "the previous fix (kind) did not work".

## Providers

One interface: `status()` (installed, signed in, version), `models()`, `generate({ prompt, schema, model, effort })` → zod-validated JSON. The JSON Schema comes from zod without its `$schema` key (Claude's `--json-schema` validator rejects draft 2020-12). Every CLI call runs in the fixed `<dataDir>/provider-run` directory, in its own process group so a timeout, or the core stopping (an abort signal), kills everything it started; a cancelled call is not retried. Output is decoded as a UTF-8 stream, so a character split across chunks stays whole. With these flags neither CLI writes a transcript (Claude still creates one empty `~/.claude/projects/<run dir>/memory` folder); should one appear, ingest marks sessions whose cwd is inside the run dir `ignored`.

- **Claude Code**: `claude --version`, `claude auth status --json`; generate with `claude -p --output-format json --json-schema <schema> --model <m> --effort <e> --settings '{"disableAllHooks":true}' --tools "" --no-session-persistence --disable-slash-commands --strict-mcp-config --permission-mode dontAsk`, prompt on stdin, `structured_output` read from the result. Classification calls (`detect`) add `--setting-sources ""` so user settings and instructions cannot steer them. Models are the CLI's aliases (sonnet, opus, fable, haiku); defaults sonnet for `fix`, haiku for `detect`.
- **Codex**: `codex --version`, `codex login status`; generate with `codex exec --config features.{connectors,plugins,apps}=false <every enabled server from codex mcp list --json turned off with --config mcp_servers…enabled=false> --ephemeral --skip-git-repo-check -s read-only --model <m> --config model_reasoning_effort=<e> --config features.codex_hooks=false --config features.hooks=false --output-schema <file> --output-last-message <file> -`. If the MCP list cannot be read the call fails rather than run with servers on. Models come from `~/.codex/models_cache.json`.
- **Ollama**: `GET http://localhost:11434/api/version`, `/api/tags`, `POST /v1/chat/completions` with `response_format: json_schema`. Ollama serves cloud models through the same local API, so a model is local only when `/api/tags` lists it with no `remote_model`/`remote_host`, a tag not ending in `cloud`, and a size of at least 1 MB (`ModelInfo.local`). Only a verified local model is chosen automatically; any other Ollama model is treated like a cloud provider (acknowledgement required).

Two roles, each with its own provider and model: `detect` (default Ollama if running with a verified local model, else none, which disables `repeated_correction`) and `fix` (default the first signed-in CLI). Timeouts 120 s (`detect`) and 300 s (`fix`), one retry on any failure including a reply that does not match the schema, and the last raw output stored on failure. Settings (`detect`, `fix`, `effort`, `followupWindowDays`, `sources`) persist in `settings(key, value)` over these defaults; provider status is cached for a minute.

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
document_observations(document_id → documents, observed_at, hash)   -- hash NULL = removed or unknown (too large)
sections(version_id → document_versions ON DELETE CASCADE, idx, level, title, start_line, end_line,
         PRIMARY KEY(version_id, idx))
session_documents(session_id → sessions, document_id → documents, hash, captured_at,
                  PRIMARY KEY(session_id, document_id))
```

Indexes: `events(session_id, ts)`, `events(call_id)`, `events(kind, path)`, `sessions(project_id)`, `source_files(session_id)`.

Phase-2 tables (migration 3, which also adds `events.result_excerpt`):

```sql
settings(key PRIMARY KEY, value (JSON))
session_detections(session_id → sessions, detector, version, last_event_at, detected_at, error, raw_output,
                   PRIMARY KEY(session_id, detector))
document_touches(session_id → sessions, event_id → events ON DELETE CASCADE, document_id → documents,
                 PRIMARY KEY(event_id, document_id))
findings(id, session_id → sessions (NULL for scope-level), detector, detector_version, tripup_key,
         scope_project_id → projects (NULL = global), subject, title, document_id → documents,
         applicable, event_ids (JSON), first_ts, last_ts, data (JSON: members, rules, …))
file_touches(session_id → sessions, event_id → events ON DELETE CASCADE, project_id → projects, rel_path, kind
             ('read'|'edit'), PRIMARY KEY(event_id, rel_path))   -- every repo file, no hashing
corrections(session_id → sessions, message_key, rule, applies_tool, applies_pattern,
            source_rel (project-relative path that misled the agent), source_document_id → documents (global),
            source_why, source_quote, source_lines ('a-b' | 'loaded'), PRIMARY KEY(session_id, message_key, rule))
fix_versions(apply_id → applies, path, hash, PRIMARY KEY(apply_id, path, hash))   -- versions that still hold a fix
fix_proposals(id, tripup_key, detector, scope_project_id, subject, status ('generating'|'ready'|'failed'|'applied'|'reverted'),
              error, provider, model, kind, summary, rationale, changes (JSON), base_hashes (JSON path → hash),
              diffs (JSON), prompt, raw_output, escalated_from → fix_proposals, created_at, updated_at)
applies(id, proposal_id → fix_proposals, applied_at, reverted_at,
        files (JSON: path, newFile, backup, baseHash, appliedHash))
prompt_acks(role, scope_key, provider, acknowledged_at, PRIMARY KEY(role, scope_key, provider))
```

Migration 4 (phase-2 review):

```sql
fix_journal(id, proposal_id → fix_proposals, action ('apply'|'revert'), apply_id → applies,
            state ('pending'|'done'|'failed'), files (JSON, as applies.files), started_at, finished_at,
            error, unrestored (JSON paths))
fix_proposals + document_id → documents, title, member      -- the fix's own subject, kept after its findings go
document_touches + direct (1 = the event is about this document; 0 = it touched the skill)
correction_clusters(id, project_id → projects, rule, negated)   -- stable cluster subjects
prompt_acks + shape                                             -- the prompt shape acknowledged
```

## API, app, CLI

- The core serves HTTP on `127.0.0.1` on a random port with a per-launch bearer token, taken from the `Authorization: Bearer <token>` header only (compared in constant time), the SSE stream included: browsers read `/v1/events` with fetch streaming (`createApiClient().events`), not `EventSource`. A request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` is refused with `forbidden` (DNS rebinding). Requests without an `Origin` (CLI, Electron main) are allowed; a request with an `Origin` is refused with `forbidden` unless it is one of the app's own (`http://127.0.0.1:5733`, `http://localhost:5733` for the Vite dev server, `tripup://app` for the desktop app; `startCore`'s `allowedOrigins` overrides), and those get CORS for exactly that origin. JSON endpoints mirror the CLI commands; the route table (method, path, query, body, and response schemas) is `API` in `packages/contracts/src/api.ts`, which both the server and `createApiClient` use:

  | Endpoint | |
  |---|---|
  | `GET /v1/status` | version, pid, data dir, sweep state and last stats, counts |
  | `POST /v1/scan` | run a sweep now (coalesces with a running one); returns its stats |
  | `GET /v1/scopes` | global plus projects, with trip-up counts |
  | `GET /v1/tripups?scope=global\|project:<id>` | trip-ups, optionally one scope |
  | `GET /v1/tripups/:key` | detail: explanation, evidence (≤ 10), per-project breakdown, members, rule-loaded-in, `fixPerMember` |
  | `GET /v1/usage?scope=` | Skills and docs: reads and touches per document and section, by agent |
| `GET /v1/files?scope=project:<id>&kind=` | Files: every file agents read or edited in the project (`file_touches`), with counts per agent, sessions, last touch, kind, and corrections blamed on it; blamed first, then by touches, at most 1,000 |
  | `GET /v1/tripups/:key/fix-prompt?escalateFrom=&member=` | the exact fix prompt, provider, model, prompt `shape`, whether it is local, and whether it is acknowledged |
  | `GET /v1/detect-prompt?scope=project:<id>` | the classification prompt the project's next send would be |
  | `GET /v1/detect-status` | the detect provider, whether it is local, and the projects whose detect prompt is not yet acknowledged (classification skips them) |
  | `POST /v1/acks` `{ role, scope, provider?, shape? }` | acknowledge the prompt last shown for a role and scope (refused if the provider or shape changed since) |
  | `POST /v1/tripups/:key/fixes` `{ escalateFrom, member? }` | start generating; returns the `generating` proposal, progress as `fix_updated` events |
  | `GET /v1/fixes?tripup=`, `GET /v1/fixes/:id` | proposals with state, diffs, error, raw output |
  | `POST /v1/fixes/:id/apply`, `POST /v1/fixes/:id/revert` | apply or revert under the hash checks |
  | `GET /v1/followups?scope=`, `GET /v1/followups/:id` | follow-ups by proposal; detail adds the session squares |
  | `GET /v1/providers`, `GET /v1/providers/:id/models` | status (refreshed) and models |
  | `GET /v1/settings`, `PUT /v1/settings` | effective settings; a partial patch |
  | `GET /v1/events` | SSE: `sweep_started`, `sweep_progress`, `sweep_done`, `sweep_failed`, `fix_updated`, `settings_updated` |

- Every CLI and API JSON response is an envelope `{ schemaVersion: 1, ok: true, data } | { schemaVersion: 1, ok: false, error: { code, message } }` (`envelope()` in `packages/contracts/src/api.ts`). Error codes map to HTTP statuses: `bad_request` 400, `unauthorized` 401, `forbidden` 403, `not_found` 404, `conflict` 409 (apply/revert refused, generation already running), `ack_required` 428, `provider_failed` 502, `core_unavailable` 503, `internal` 500.
- `tripup` CLI (`apps/cli`): `status`, `scan`, `scopes`, `tripups [--scope]`, `tripup show <key>`, `files --scope <project> [--kind <kind>]`, `usage [--scope]`, `fix generate <tripup> [--member <skill dir>] [--escalate-from <fix id>] [--wait]`, `fix show|apply|revert <fix id>`, `followups [--scope]`, `followup show <fix id>`, `providers`, `models <provider>`, `settings get [<key>]`, `settings set <key> <value>`, `ack <role> <scope> [--tripup <key>] [--member <skill dir>]`, `serve`, `mcp`. Every command takes `--json` and prints only the envelope; human output goes to stdout, notes (such as an in-process core) to stderr. Exit codes follow Hex: 0 done, 1 refused or failed, 2 usage (and `bad_request`), 3 no core running. `--scope` takes `global`, `project:<id>`, a project id or name, or a path inside a project; trip-up keys accept a unique prefix of 4+ characters. `fix apply`, `fix revert`, and `ack` (after showing the prompt) ask for confirmation and refuse with exit 1 under `--json` or without a TTY, before reaching the core. `ack` sends the provider and prompt shape it showed, so the core refuses it if either changed since. A roll-up of unused skills (`fixPerMember`) is fixed one member at a time: `fix generate` and MCP `propose_fix` take the member, and `ack fix` previews the given member or the roll-up's first one.
- `tripup mcp`: tools `list_scopes`, `list_tripups`, `get_tripup`, `file_usage`, `skill_usage`, `list_followups`, `get_fix`, and `propose_fix` (generation only, waits for the proposal; fails with `ack_required` until a person runs `tripup ack fix <scope>`; applying stays a human action in the app or CLI).

## App (desktop)

`apps/desktop`, Electron 45, Apple silicon only, unsigned (ad hoc signed so the renamed bundle launches).

- One instance (`requestSingleInstanceLock`), one window; closing the window keeps the app and its core running, as Mac apps do; quitting stops the core (a `stop` message, then a kill after 5 s).
- The renderer is served from a privileged custom scheme, origin `tripup://app` (`protocol.handle` reads `dist/renderer/` and refuses paths that escape it), with a strict CSP: scripts and styles from the app only, `connect-src http://127.0.0.1:*` for the core. `tripup://app` is in the core's default Origin allowlist; `pnpm dev` serves the UI from Vite at `http://127.0.0.1:5733` instead (the other allowed origin) and adds what Vite needs to the CSP.
- The renderer is sandboxed with context isolation and no Node. The preload exposes `window.tripup` (`coreState`, `onCoreState`, `restartCore`); the core's port and token reach the renderer only over that IPC, and the main process answers only the app's own frame. Navigation away from the app's origin, new windows, and webviews are refused; outside links open in the default browser; every permission request is denied.
- The core runs in a `utilityProcess` (`core.mjs`, `holdCore`): states `starting`, `ready` (base URL and token), `failed` (with Try again, which restarts the process). A core attached to (`tripup serve`) is watched; when it stops, the state goes back to `starting` until the app owns or attaches to the next core, and the UI reconnects with the new token.
- Data: `TRIPUP_DATA_DIR`, else `~/Library/Application Support/Tripup`; Chromium's storage is `<dataDir>/electron`.
- Build (`scripts/build.ts`): esbuild bundles `main.cjs`, `preload.cjs`, `core.mjs` (with `@tripup/core` inside), and `core-worker.mjs` (the ingest worker, passed to `startCore` as `workerUrl`), plus the web UI's Vite build in `renderer/`. Package (`scripts/package.ts`, `pnpm --filter @tripup/desktop package`): `@electron/packager` into `out/Tripup-darwin-arm64/Tripup.app` with asar off (the ingest worker loads as a plain file) and no `node_modules`.
- Smoke check: `TRIPUP_CAPTURE=<file.png>` (and `TRIPUP_CAPTURE_DELAY_MS`) saves the window once the core is ready, logs the page text, and quits.

## UI

Toolbar with scope picker (All projects and global skills, the default: every scope, the API called without `scope`; Global skills; then one per project) and the fix model; sidebar with Trip-ups, Follow-up, Files, Skills and docs, Settings; Trip-ups list (file trip-ups show the file's kind as a tag; fixable first, then by sessions; in All each row names its scope; read-only plugin and synced-skill roll-ups (`noFixReason: "read_only"`, tagged "Read-only") collapse into one "Plugin skills you never use (read-only)" group at the bottom; a roll-up of only manual-only skills stays in the list among the unfixable rows, tagged "Manual-only") and detail (what the agent had, where it happens per project, what happened, suggested fix diff, apply); Follow-up list and detail (before/after session squares, ladder, keep, revert, escalate, "no session has the fix yet"); Files (needs a project; every file agents read or edited in it, blamed first, filterable by kind: code, test, docs, config, instructions, skill; per file the reads, edits, agents, and how many corrections blamed it, with a link to its trip-up); Skills and docs (usage per document and section heatmap, touch share per agent); Settings (provider and model per role, effort, follow-up window, sources on or off; with a detect provider that sends prompts off the Mac, the projects waiting for their detect prompt to be reviewed, each with its prompt and an acknowledgement bound to the provider and shape shown). Trip-ups says when repeated corrections are not detected in the current scope for that reason and links to Settings.

## Testing

- Adapters and the shell parser: fixture tests modeled on real line shapes for all three agents (Claude subagent transcripts, Codex command items, JavaScript `exec` fallback, `.zst`, Antigravity protobuf payloads).
- Ingest: partial lines, truncation, re-ingest on parser version bump, dedupe across files, vanished files.
- Projects: worktrees, missing paths resolved by ancestors and siblings, remote URLs.
- Detectors and follow-up verdicts: table tests on synthetic sessions, including boundary cases (range ends exactly at the last line, document changed mid-window, fix not yet merged).
- Fix apply and revert: hash conflict refusal, `oldText` not unique, atomic write, rollback, path escape and read-only rejection; bytes (BOM kept, non-UTF-8 refused), a symlink swapped into a target's path, a file created or edited between the preflight and its write, a later edit kept and reported as not restored, a damaged backup, and journal reconciliation after a failed commit or an interrupted apply or revert.
- Providers: command construction tested; real calls behind an opt-in env var.
- Real data: `pnpm --filter @tripup/core ingest:real` ingests this Mac's logs into a temp data dir and prints counts, timings, and where `past_end` evidence lands. `pnpm --filter @tripup/core tripups:real [--keep] [--data-dir d] [--evidence]` starts the core on a temp data dir, scans, and prints the trip-ups by detector and scope through the HTTP API.
- Live providers: `TRIPUP_LIVE_PROVIDERS=1 pnpm test` adds one real `claude` and one real `codex` generation.
- Live eval: `pnpm --filter @tripup/core eval:live` (`packages/core/scripts/eval-live.ts`) copies the projects and skills behind real trip-ups to a temp dir, copies their sessions into a temp HOME with paths rewritten to the copies, and for each trip-up and provider generates fixes through the core API, applies, scores (valid, scoped, resolves, consistency), and reverts them, then has the other provider judge each fix blind; it also checks a tiny timeout and a cancel by closing the core (no orphan CLI processes), and runs `repeated_correction` with each provider over the sessions with the most correction candidates. Results go to `.amp/in/evals/live-<timestamp>.{json,md}`; `--from <json> --labels <json>` merges hand labels of the clusters and corrections, and `--rescore <json>` scores a `--keep` run again without provider calls.
- CLI and MCP: commands against an in-process core and a running one, exit codes, confirmations at a terminal, waiting for another command's core.
- Web UI: screens against a fake client (Testing Library, jsdom). Desktop: the bundle builds and its security helpers hold.
