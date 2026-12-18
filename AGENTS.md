# Cahciua Agent Guide

Enforceable repository rules and workspace index for contributors and agents.

## Requirements

| Scope | Requirement | Enforcement |
|---|---|---|
| Index maintenance | Keep `Index` sorted and accurate whenever commands, docs, packages, or scripts are added, renamed, or removed. | Repository review |
| Package DAG & imports | Preserve the acyclic workspace DAG (leaf `contracts` -> `acp` [`contracts`], `context` [`contracts`], `db` [`contracts`], `llm` [`contracts`], `platform-telegram` [`contracts`] -> `agent` [`contracts`, `context`], `prompts` [`contracts`, `context`] -> `media` [`contracts`, `llm`, `prompts`] -> `link-preview` [`contracts`, `media`], `tools` [`contracts`, `context`, `media`, `agent`] -> `core`), declare all runtime and workspace imports per package, use `@cahciua/*` across packages, and use relative paths within a package. | ESLint (`import/no-extraneous-dependencies`) and `pnpm typecheck` |
| Runtime compatibility | Never add runtime fallbacks for legacy v1/v2 data; migrate historical v2 SQLite databases losslessly via `pnpm db:migrate-v3`. | Code review and `packages/db/src/migrate-v3.ts` |
| Error propagation | Propagate failures with their original error or error chain; never silently catch errors or invent fallback defaults for invalid data. | Tests and code review |
| Code style & conventions | Use functional factories, `const`, arrow functions (classes only for library contracts or `Error` subclasses), strict TypeScript without `any`, `import type`, kebab-case filenames, `@guiiai/logg` for runtime logs (`console.log` for CLI output only), and 2-space / single-quote / semicolon / multiline-trailing-comma / 1TBS / LF formatting. | ESLint (`pnpm lint`) and `pnpm typecheck` |
| Comments | Record non-obvious decisions, constraints, and evidence; omit comments that narrate obvious code. | Code review |
| Verification | Colocate Vitest tests as `*.test.ts` and pass `pnpm typecheck`, `pnpm lint`, `pnpm test:run`, and `pnpm build` before completing work. | Verification output |
| Git delivery | Use Conventional Commits, preserve human attribution without AI co-author trailers, and obtain explicit human permission before committing or pushing. | Human gate and commit review |
| Sensitive & local state | Never commit local databases, Telegram sessions, request dumps, secrets, or deployment-local group policies. | `.gitignore` and diff review |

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
| Package | `packages/acp` | `@cahciua/acp` (`contracts`): Sealed ACP stdio JSON-RPC client pool (AGY default agent with eager MCP tool exposure & native-tool permission denial, session quarantine, `usage_update` & `⚠` alert detection), loopback HTTP MCP server, prompt byte budgeting, configurable outbound image encoding, and thin `AcpTurnDriver` (`createAcpDriver`). |
| Package | `packages/agent` | `@cahciua/agent` (`contracts`, `context`): Transport-agnostic unified `Agent` runtime split across lifecycle (`agent.ts`), host-step (`host-step-turn.ts`), and remote-turn (`remote-turn.ts`) modules with atomic SQLite crash-recovery & completion commits, bounded retry, dirty-failure quarantine, `SessionLedger`, Valibot `ToolExecutor` with declarative foreground-to-background promotion (`BackgroundTaskManager`) and single SQLite-backed truncation, two-phase cache-friendly & durable prefix-batched compaction with local token-estimate triggering, overflow recovery, and `SerialExecutor`. |
| Package | `packages/context` | `@cahciua/context` (`contracts`): Pure XML & rich-text rendering, single-pass forward causal timeline reducer, visual XML formatting, canonical text/event token estimation, and whole-context image-watermark budgeting. |
| Package | `packages/contracts` | `@cahciua/contracts` (leaf): Zero-dependency platform- and provider-neutral domain contracts (`ChatEvent`, `ChatPlatform`, `PlatformStore`, `AgentDriver`, `AgentSessionStore`, `ToolOutputStore`, `MemoryStore`, `EventStore`, `SubagentControl`, `PromptEnvelope`, `FileRef`, `ImageMeta`, `ProviderError`, `MediaDescriber`, `InboundEnrichmentPipeline`, `DecisionQuestion`, `DecisionAnswer`, `SendMessageGuard`) and unified transient retry (`retryTransient`, `isTransientError`). |
| Package | `packages/core` | `@cahciua/core` (all packages): Config with `${VAR}` env substitution, inbound enrichment pipeline, `ChatController` with compaction-first wakeup scheduling, shared observer context builder, binary JSON & Decisions/SystemOne Probe, outbound `send_message` guard, O(N) token-bounded group-chat compaction breakpoint & cold prefix selector, durable `SubagentManager`, and `runtime.ts` composition root. |
| Package | `packages/db` | `@cahciua/db` (`contracts`): 18-table Drizzle/SQLite schema (`chat_windows`, `agent_sessions`, `agent_session_chunks`, `agent_steps`, `user_memory_revisions`, `chat_memory_revisions`, `custom_emojis`, `sticker_packs`, `sticker_pack_sheets`, `subagent_events`, etc.), lossless SQL migrations (`0000`–`0013`), synchronous store adapters, per-chat derived CJK/English FTS5 & message-state index (`chat-fts.ts`), isolated `worker_threads` + `node:sqlite` `setAuthorizer` read-only chat SQL querier with `fts_search(query, scope)` & `fts_snippet` (`queryChatDb`), and lossless v2 -> v3 migration. |
| Package | `packages/link-preview` | `@cahciua/link-preview` (`contracts`, `media`): Inbound link-preview fallback enricher with SSRF-guarded fetch, HTML/charset metadata parsing, native-vs-direct hedging, Bilibili API fallback, URL rewriting/caching, and preview thumbnail filtering (`createLinkPreviewer`). |
| Package | `packages/llm` | `@cahciua/llm` (`contracts`): 1st-party SDK non-streaming LLM clients (Anthropic Messages, Google Gemini GenerateContent via `@google/genai`, unified OpenAI Responses with `stateful` toggle & automatic single-step not-found fallback, OpenAI Chat Completions), Decisions/SystemOne clients (`POST /v1/decisions` with frozen-boundary `developer` KV prefix caching and `POST /v1/systemone`), per-model outbound image encoding (`images: { maxCount, format, quality }`), native reasoning & `thoughtSignature` echo, `AbortSignal` support, unified response logging, transparent wire request dumps, and thin `LlmStepDriver` (`createLlmDriver`). |
| Package | `packages/media` | `@cahciua/media` (`contracts`, `llm`, `prompts`): Zero-LLM ingress visual enrichment (thumbnails, horizontal multi-frame animation/custom-emoji strips), paginated `@resvg/resvg-js` + Noto Sans CJK SC + Apple Color Emoji sticker-pack contact-sheet rendering & eager summarization, and typed `ImageMeta`-driven `describeImage` with content-addressed caching. |
| Package | `packages/platform-telegram` | `@cahciua/platform-telegram` (`contracts`): Dual-channel `teleproto` adapter (`userbot` ingress, gap recovery, `bot` outbound, unified HTML formatting, spam moderation). |
| Package | `packages/prompts` | `@cahciua/prompts` (`contracts`, `context`): Vento template compiler, strict XML `<questions>` parser, and prompt catalog for primary, probe (LLM & Decisions), outbound send-guard (LLM & Decisions), subagent, spam-moderation, compaction, sticker-pack summary, and image-to-text prompts. |
| Package | `packages/tools` | `@cahciua/tools` (`contracts`, `context`, `media`, `agent`): Primary and subagent tool definitions (`send_message`, `react`, `edit_memory`, `manage_sticker_pack`, `list_sticker_packs`, `view_sticker_pack`, `query_chat_db`, `read_image`, `download_file`, `bash`, `manage_task`, web search/fetch, subagent control/worker tools, `ban_spammer`) and sandbox file I/O. |
| Script | `scripts/import-contacts.ts` | CLI entry importing `contacts.json` entries into the Telegram userbot account. |
| Script | `scripts/login.ts` | CLI entry running interactive Telegram userbot login to store the MTProto session. |
| Script | `scripts/migrate-v3.ts` | CLI entry migrating a legacy v2 SQLite database into a new v3 database file. |
