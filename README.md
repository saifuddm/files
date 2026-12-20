# Tripup

Tripup is a local Mac app that reads the session logs of coding agents (Claude Code, Codex, Antigravity), finds the places where agents keep tripping over your instructions and skills, proposes a fix with the agent subscription you already pay for, and then watches later sessions to see whether the fix worked.

Everything runs on your Mac. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

## Layout

```text
packages/
  contracts/   zod schemas and types shared by every package
  core/        ingest worker, sources, catalog, projects, detectors, fixes, HTTP API, SQLite
apps/
  cli/         the `tripup` command and `tripup mcp`
```

## Development

Requires Node 24+ and pnpm.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @tripup/core ingest:real   # ingest this Mac's logs into a temp data dir and print counts
pnpm --filter @tripup/core eval:live      # live eval of fixes and detection with claude and codex on temp copies (~40 provider calls)
node apps/cli/src/main.ts --help           # run the CLI from source
pnpm --filter @tripup/cli build          # bundle it to apps/cli/dist/tripup.mjs (+ ingest-worker.mjs)
```

The data dir defaults to `~/Library/Application Support/Tripup`; set `TRIPUP_DATA_DIR` to use another one.
