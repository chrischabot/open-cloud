# AGENTS.md

Agent instructions for this repository live in **[CLAUDE.md](CLAUDE.md)**. Read that first.

This file exists so coding agents that don't look for `CLAUDE.md` (Cursor, Aider, Cline, Continue, Codex, etc.) can find the same guidance. The instructions apply equally to any agent.

Quick pointers:

- **What this is:** self-hosted Cloudflare developer platform replica — Workers, KV, D1, R2, Durable Objects, Queues, Vectorize, AI Gateway, and more. TypeScript on Bun, SQLite storage.
- **How to run:** `bun install && bun start`
- **How to test:** `bun test` (420 tests across 24 files, ~8 s)
- **How to benchmark:** `bun run benchmarks/run.ts`
- **Overview:** [README.md](README.md)
- **Internals & diagrams:** [documentation/implementation.md](documentation/implementation.md)
- **Per-service docs:** [documentation/](documentation/)

Everything else — conventions, layout, how to add a service, what not to do — is in [CLAUDE.md](CLAUDE.md).
