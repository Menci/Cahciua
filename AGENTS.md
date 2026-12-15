# Cahciua Agent Guide

Enforceable repository rules and workspace index for contributors and agents.

## Requirements

| Scope | Requirement | Enforcement |
|---|---|---|
| Index maintenance | Keep `Index` sorted and accurate whenever commands, docs, packages, or scripts are added, renamed, or removed. | Repository review |
| Package DAG & imports | Preserve the acyclic workspace DAG (leaves `contracts` and `llm` -> `acp` [`contracts`, `llm`], `db` [`contracts`], `media` [`contracts`, `llm`], `platform-telegram` [`contracts`] -> `core`), declare all runtime and workspace imports per package, use `@cahciua/*` across packages, and use relative paths within a package. | ESLint (`import/no-extraneous-dependencies`) and `pnpm typecheck` |
| Runtime compatibility | Never add runtime fallbacks for legacy v1/v2 data; migrate historical v2 SQLite databases losslessly via `pnpm db:migrate-v3`. | Code review and `packages/db/src/migrate-v3.ts` |
| Error propagation | Propagate failures with their original error or error chain; never silently catch errors or invent fallback defaults for invalid data. | Tests and code review |
| Code style & conventions | Use functional factories, `const`, arrow functions (classes only for library contracts or `Error` subclasses), strict TypeScript without `any`, `import type`, kebab-case filenames, `@guiiai/logg` for runtime logs (`console.log` for CLI output only), and 2-space / single-quote / semicolon / multiline-trailing-comma / 1TBS / LF formatting. | ESLint (`pnpm lint`) and `pnpm typecheck` |
| Comments | Record non-obvious decisions, constraints, and evidence; omit comments that narrate obvious code. | Code review |
| Verification | Colocate Vitest tests as `*.test.ts` and pass `pnpm typecheck`, `pnpm lint`, `pnpm test:run`, and `pnpm build` before completing work. | Verification output |
| Git delivery | Use Conventional Commits, preserve human attribution without AI co-author trailers, and obtain explicit human permission before committing or pushing. | Human gate and commit review |
| Sensitive & local state | Never commit local databases, Telegram sessions, request dumps, secrets, or deployment-local group policies. | `.gitignore` and diff review |
| Downstream backports | Follow `chiyuki0325/Edelweiss` faithful/reimplementation attribution rules; never port downstream persona content, streaming transports, OneBot code, probe removal, or preemptive abort scheduling. | Backport review |

## Index

| Category | Entry | Overview |
|---|---|---|
| Command | `pnpm build` | Bundles `@cahciua/*` into `dist/` with `tsdown`. |
| Command | `pnpm db:generate` | Generates Drizzle SQLite migrations from `packages/db/src/schema.ts`. |
| Command | `pnpm db:migrate-v3` | Migrates a legacy v2 SQLite database losslessly into v3 schema (`<old.db> <new.db>`). |
| Command | `pnpm dev` | Runs the bot in watch mode (`tsx watch packages/core/src/main.ts`). |
| Command | `pnpm import-contacts` | Imports a `contacts.json` export into the Telegram userbot account. |
| Command | `pnpm lint` | Runs ESLint across TypeScript sources and enforces per-package dependencies (`pnpm lint:fix` autofixes). |
| Command | `pnpm login` | Authorizes and saves the Telegram userbot session via interactive login. |
| Command | `pnpm start` | Runs the bot directly from TypeScript (`tsx packages/core/src/main.ts`). |
| Command | `pnpm test:run` | Runs the Vitest test suite once (`pnpm test` runs in watch mode). |
| Command | `pnpm typecheck` | Typechecks all workspace packages and the ESLint TypeScript project. |
| Doc | `docs/content-aware-frame-selection.md` | Deferred MSE-based key-frame selection notes for animation and video descriptions. |
| Doc | `docs/next-phase-backlog.md` | Deferred follow-up work for content-aware frame selection and additional providers/platforms. |
| Package | `packages/acp` | `@cahciua/acp` (`contracts`, `llm`): ACP stdio JSON-RPC client pool (AGY) and loopback HTTP MCP server. |
| Package | `packages/contracts` | `@cahciua/contracts` (leaf): Zero-dependency platform-neutral domain contracts (`ChatEvent`, `ChatPlatform`, `PlatformStore`, `ContextPass`, `AgentSession`, `SubagentRecord`, `MediaDescriber`, `InboundEnrichmentPipeline`). |
| Package | `packages/core` | `@cahciua/core` (all packages): Config, inbound enrichment pipeline, link previewer, `frozenCheckpoints` context builder with pluggable `ContextPass`es, `ChatSession`/Probe/compaction loop, builtin LLM & ACP `AgentSession`s, durable subagents, Valibot-typed tools, in-memory background command manager, and `app.ts` entrypoint. |
| Package | `packages/db` | `@cahciua/db` (`contracts`): 13-table Drizzle/SQLite schema, SQL migrations, synchronous persistence queries, and lossless v2 -> v3 migration. |
| Package | `packages/llm` | `@cahciua/llm` (leaf): Native non-streaming LLM protocol drivers (Anthropic Messages, OpenAI Responses, OpenAI Chat Completions) with `AbortSignal` support and request dumps. |
| Package | `packages/media` | `@cahciua/media` (`contracts`, `llm`): Cross-chat `MediaDescriber`, content-addressed cache deduplication, thumbnails, and animation/TGS/video frame extraction. |
| Package | `packages/platform-telegram` | `@cahciua/platform-telegram` (`contracts`): Dual-channel `teleproto` adapter (`userbot` ingress, gap recovery, `bot` outbound, unified HTML formatting, spam moderation). |
| Script | `scripts/import-contacts.ts` | CLI entry importing `contacts.json` entries into the Telegram userbot account. |
| Script | `scripts/login.ts` | CLI entry running interactive Telegram userbot login to store the MTProto session. |
| Script | `scripts/migrate-v3.ts` | CLI entry migrating a legacy v2 SQLite database into a new v3 database file. |
