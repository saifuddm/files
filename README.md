# Tripup

Tripup is a local Mac app that reads the session logs of coding agents (Claude Code, Codex, Antigravity), finds the places where agents keep tripping over your instructions and skills, proposes a fix with the agent subscription you already pay for, and then watches later sessions to see whether the fix worked.

Everything runs on your Mac. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

## Layout

```text
packages/
  contracts/   zod schemas and types shared by every package
  core/        ingest worker, sources, catalog, projects, SQLite
```

The CLI, MCP server, web UI, and Electron shell are added in later phases.

## Development

Requires Node 24+ and pnpm.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @tripup/core ingest:real   # ingest this Mac's logs into a temp data dir and print counts
```

The data dir defaults to `~/Library/Application Support/Tripup`; set `TRIPUP_DATA_DIR` to use another one.
