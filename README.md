# Tripup

Tripup is a local Mac app that reads the session logs of coding agents (Claude Code, Codex, Antigravity), finds the files agents keep tripping over, writes a fix with the agent subscription you already pay for, and then watches later sessions to see whether the fix worked.

A trip-up can be about any file in a repository: code, tests, docs, config, instructions, or skills. The main signal is you correcting an agent: Tripup works out which file the agent read that led it wrong. It works per project, or across all projects for global skills and instructions.

Everything runs on your Mac. Reading logs and the deterministic detectors never send anything off the machine. Classifying corrections and generating fixes go to the provider you choose (the signed-in `claude` or `codex` CLI, or Ollama), and the app shows you the exact prompt before the first send for each project. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

## What it does

- **Ingests sessions** incrementally from every supported agent, groups them by project (worktrees map back to their main repository), and treats global skills and instructions as their own scope.
- **Finds trip-ups** with detectors that fire on evidence in tool results: reads past the end of a file, missing skill files, re-read loops, unused skills, files a correction blames, and the same correction repeated across sessions.
- **Proposes fixes** along a ladder (file edit, doc edit, skill edit, skill description, and stronger rungs such as hooks, lint rules, or architecture changes shown as text). Applying and reverting are checked against file hashes, backed up, and journaled.
- **Follows up** on each applied fix by comparing later sessions with the baseline, marks it working, failing, or still watching, and offers the next rung when a fix fails.
- **Exposes everything to agents** through a `tripup` CLI where every command takes `--json`, and an MCP server (`tripup mcp`).

## The app

The desktop app is an Electron window around a React UI. It has a toolbar with a scope picker (all projects, global skills, or one project) and a sidebar with five screens:

- **Trip-ups**: the list and detail of each trip-up, with what the agent had, where it happens, what happened, and the suggested fix as a diff you can apply.
- **Follow-up**: applied fixes with before and after session squares, plus keep, revert, and escalate.
- **Files**: every file agents read or edited in a project, filterable by kind, with how many corrections blamed each one.
- **Skills and docs**: reads and touches per document and section, by agent.
- **Settings**: provider and model per role, effort, follow-up window, sources, and the prompts waiting for your review.

Press ⌘K to open the command bar and jump to a screen, a trip-up, or a scope. Trip, the mascot, shows what Tripup is doing: reading sessions, looking for trip-ups, writing a fix, celebrating, or tripped over an error. All motion stops when Reduce Motion is on.

## Layout

```text
packages/
  contracts/   zod schemas, types, and the typed API client shared by every package
  core/        ingest worker, sources, catalog, projects, detectors, fixes, follow-up, providers, SQLite, HTTP API
apps/
  cli/         the `tripup` command and `tripup mcp`
  web/         React 19 UI: Vite, Tailwind, Radix UI, cmdk, TanStack Query, anime.js
  desktop/     Electron main and preload; runs the core in a utility process and opens the window
```

The core is one process that owns the database and all background work. The app, the CLI, and the MCP server all talk to it over a local HTTP API bound to `127.0.0.1` with a per-launch token.

## Development

Requires Node 24+ and pnpm. The desktop app targets Apple silicon Macs and is not code signed.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm dev                                    # the desktop app with the web UI served by Vite
pnpm --filter @tripup/desktop package       # build Tripup.app into apps/desktop/out/
node apps/cli/src/main.ts --help            # run the CLI from source
pnpm --filter @tripup/cli build             # bundle it to apps/cli/dist/tripup.mjs (+ ingest-worker.mjs)
pnpm --filter @tripup/core ingest:real      # ingest this Mac's logs into a temp data dir and print counts
pnpm --filter @tripup/core tripups:real     # scan into a temp data dir and print the trip-ups found
pnpm --filter @tripup/core eval:live        # live eval of fixes and detection with claude and codex on temp copies
```

`TRIPUP_LIVE_PROVIDERS=1 pnpm test` adds real `claude` and `codex` calls to the test run.

The data dir defaults to `~/Library/Application Support/Tripup`; set `TRIPUP_DATA_DIR` to use another one.
