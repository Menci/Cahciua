# Cahciua Agent Guide

Reference for contributors. Improve the architecture when touching it; do not add one-off wiring or compatibility shims.

**Maintenance rule:** update this file whenever a key ownership boundary, invariant, or lifecycle rule changes. Detailed schemas and per-file inventories belong in source or focused design documents.

## System Overview

Cahciua is a Telegram group-chat bot built around the **Deterministic Context Pipeline (DCP)**:

1. **Telegram adaptation** (`src/telegram/adaptation.ts`) converts Telegram events to `CanonicalIMEvent`.
2. **Projection** (`src/projection/`) applies the pure reducer `IC' = reduce(IC, event)`.
3. **Rendering** (`src/rendering/`) serializes IC to provider-independent XML segments (`RC`) and renders immutable-prefix incremental deltas (`renderPrimaryDelta`) for stateful primary sessions.
4. **Driver** (`src/driver/`) runs the probe gate (LLM API), dispatches primary turns through a unified stateful `PrimarySession` adapter (`src/driver/primary/`: Builtin LLM or ACP), schedules wake-ups, and drives external compaction.

LLM calls support `openai-chat`, `anthropic-messages`, and `responses` through direct, non-streaming `fetch`. Provider transports live in `src/llm/`; `src/unified-api/` owns the provider-independent `ConversationEntry[]` representation and wire codecs. ACP primary backends (`src/acp/`, currently AGY `agy acp`) execute chat tools through a loopback HTTP MCP server (`src/mcp/`). Probe, compaction, and media description always run on LLM API endpoints. Turn responses persist the provider-independent IR (`turn_responses_v2`), while stateful primary sessions track metadata and Builtin LLM append-only entries in `primary_sessions` / `primary_session_entries`.

See `docs/dcp-design.md` for rationale and data flow.

## Technology

Node >=22, TypeScript, pnpm, teleproto, better-sqlite3 + Drizzle, Immer, alien-signals, Valibot, `@velin-dev/core`, `@guiiai/logg`, tsyringe (factory registration only), Vitest, sharp, ffmpeg-static, ffprobe-static, and lottie-frame. lottie-frame requires system `libpng-dev` and `librlottie-dev`.

## Commands

`pnpm dev` / `pnpm start` / `pnpm build` / `pnpm typecheck` / `pnpm lint[:fix]` / `pnpm test[:run]` / `pnpm login` / `pnpm db:generate`.

## Ownership

```text
src/
├── adaptation/   Canonical event/content types and platform-neutral content helpers
├── projection/   Pure IC reducer
├── rendering/    IC -> XML RenderedContext and immutable-prefix primary deltas
├── unified-api/  Provider-independent LLM conversation IR and codecs
├── llm/          Non-streaming provider transports, request prep, request dumps
├── mcp/          Loopback HTTP MCP server exposing per-chat tools to ACP backends
├── acp/          ACP stdio JSON-RPC client, subprocess pool, and provider adapters (AGY)
├── media/        Thumbnails, frame extraction, alt-text resolvers, media runtime
├── driver/       Scheduling, probe/primary wake-up, stateful primary sessions, tools, compaction
├── telegram/     teleproto clients, manager, adaptation, ingress/egress adapters
├── container/    Typed tsyringe tokens and statically imported registrars
├── startup/      Replay and application lifecycle orchestration
├── db/           Drizzle schema and persistence
├── config/       YAML parsing and resolution
├── pipeline.ts   Per-chat IC/RC residency
└── index.ts      Thin process entry point
```

Platform types (`Attachment`, `MessageEntity`, etc.) live in `src/telegram/message/types.ts`. Canonical types live in `src/adaptation/types.ts`. Canonical IDs are strings. Imports are relative; no tsconfig aliases.

## Dependency Injection And Lifecycle

The composition root uses tsyringe without decorators or constructor injection. Services remain closure factories. `src/container/index.ts` statically imports every registrar so tsdown can trace the complete graph; filesystem discovery, glob imports, and side-effect registration are forbidden.

Registrars use typed symbol tokens and `instancePerContainerCachingFactory`. Business factories never receive the container. Resource shutdown is owned by startup, because factory providers are not automatically disposed by tsyringe.

Construction order breaks cycles explicitly:

- Telegram clients are created before the media runtime; custom-emoji resolution depends directly on the bot client.
- TelegramManager is created after media resolvers.
- Event producers publish through `DriverInputBus`, not a mutable Driver reference.
- Driver is attached before Telegram start, but the bus buffers the latest RC per chat until activation.

Startup order: build container and migrate DB -> cold replay -> attach Driver and register live handlers -> start Telegram clients (userbot recovers missed messages before live ingress flows) -> activate Driver -> recover background tasks -> seed current RC -> run post-startup media backfills.

Shutdown is idempotent: deactivate Driver input -> stop Driver -> checkpoint background tasks -> stop Telegram clients -> close SQLite -> dispose the DI container.

## Core Invariants

### Purity And Forward Flow

Projection is pure and performs no I/O. Only IM/runtime events enter Projection. Driver owns turn responses. External memory/profile data enters through late-binding prompts, never by mutating IC.

### Dual Timestamps

Every canonical event carries:

- `receivedAtMs`: local ingress time captured before asynchronous transforms; ordering source of truth.
- `timestampSec`: Telegram server time shown to the model.
- `utcOffsetMin`: local offset captured at ingress for rendered timestamps.

DB replay orders by `(received_at, id)`.

### Consistency Above Availability

Enabled media transforms are blocking. A per-chat queue may transform later events speculatively, but only a contiguous ready prefix commits. A failed head retries indefinitely and blocks the session; partially transformed events never enter Adaptation.

The queue lives in memory, so uncommitted ingress is lost on restart. Because commits are ordered, each chat's `messages` archive is a prefix of its history: on userbot start, the manager compares the archived top message id with each dialog's top id, refetches the missing tail, and enqueues it ahead of live updates held during recovery. Recovered messages take the reconnect time as `receivedAtMs`. Service messages also write a platform row so they count toward that top id. Edits and deletions made while offline are not recovered.

### MTProto Runtime

Both clients use `teleproto`, a pure-TypeScript MTProto implementation with no native dependency. Bot login uses the bot token; userbot login persists a `StringSession` to `data/session` through `pnpm login`. `new StringSession(existing)` accepts the gramjs-era session string, so existing userbot sessions keep working without a new login.

### Telegram Clients And Ingress

Bot and userbot are both teleproto `TelegramClient` instances. With a configured userbot, it exclusively owns message/edit/delete/typing ingress; otherwise the bot provides limited ingress. Outbound sends always use the bot; teleproto returns the server-confirmed `Api.Message`, including its final server message id. Downloads prefer userbot and fall back to bot, keyed by `(chatId, messageId)` rather than persisted provider-local file references.

`TelegramManager` owns clients, the ordered ingress queue, and blocking transforms. Metadata resolution and media work run inside that queue after timestamps are captured. `live-handlers.ts` owns Telegram update side effects. `event-sink.ts` centralizes canonical persistence/publication. Commit and publication phases are idempotent so failures retry without advancing the queue cursor or duplicating events. `driver-hooks.ts` owns send/react/download and synthetic self-events. `post-startup.ts` owns historical media backfills.

Configured chats are the in-memory residency whitelist. Unconfigured chats persist events/messages, then stop before alt-text hydration, Projection, Rendering, Driver, and compaction.

### Spam Moderation

`ban_spammer(message_id, reason)` is chat-scoped and opt-in through `tools.banSpammer: true` (default false). The backend enforces the enabled-chat set. Group policy reaches both probe and primary through chat `systemFiles` alongside identity files. Deployment-local group policies can identify eligible accounts through sufficient conversational history showing exclusively one-off solicitation. Genuine questions, feedback, and ordinary exchanges establish normal participation. For normal members discussing topics outside the bot's permitted scope, the bot remains silent on that topic and leaves member conduct to human administrators. Archived names and messages serve as internal reference examples interpreted in context. The service derives the target solely from the persisted event archive, verifies bot permissions and target privileges, and authorizes eligible targets with fewer than 10 distinct observed message IDs, including accounts that left, were banned, or never joined (such as summoned inline bots and their summoners). The archive count retains deleted messages, deduplicates edits, and survives compaction and rejoining; its scope is observed speech history. Eligibility is independent of join age.

Moderation uses the bot account for permanent bans and deletion of known accessible messages permitted within Telegram's 48-hour window. Banning and message deletion run independently so an unaddressable target never blocks message cleanup and a failed deletion never invalidates a ban. `src/telegram/moderation.ts` checks current state and executes both parts; `moderation-api.ts` owns MTProto moderation calls; `src/db/moderation.ts` queries the existing event archive. MTProto access hashes are scoped to the authorized account, so `moderation-api.ts` resolves a live bot-scoped hash from the group participant list without reading the evidence message to identify its author, and never reuses userbot ingress hashes. The existing tool call/result history records evidence ID, private reason, target UID, and actual outcomes. Confirmed removals and already-absent messages enter Pipeline as canonical delete events with Driver notification disabled.

Moderation is silent on success and on expected non-actions — including targets who already left or never joined (`ban.status === "unresolved"`) and messages already deleted (`unavailableMessageIds`). Group policy wakes primary through `decide(should_act="any")` when cleanup is the sole reason to act, so primary calls `ban_spammer` and finishes silently without calling any more tools. Only operational problems requiring human administrator attention (unexpected RPC failures, missing bot permissions, protected targets, failed message deletions, messages past the 48-hour bot window, or rejected spam floods) warrant a brief error message. Error paths repeat strict confidentiality guidance and, when a target UID is known, supply an anonymous `[spam 账号](tg://user?id=...)` audit link so names, usernames, profile text, spam content, and reasoning are never echoed into chat.

### Synthetic Self-Events

Every successful bot send creates a canonical `isSelfSent=true` event carrying the final server message id, persists it, and publishes it to Pipeline without waking Driver. Userbot echo deduplication matches on that message id and replaces the synthetic payload with authoritative Telegram content while preserving `isSelfSent` and the original local ordering timestamp. This closes the probe race without making final context arrival-order dependent.

### Telegram Markdown

Output flows Markdown -> Telegram-supported HTML. Plain-compatible markup is sent as teleproto HTML; table/math markup uses teleproto `Rich.html` so Telegram parses the rich-message source. Entity arrays are never constructed manually. Link previews stay disabled on outbound messages.

### IC Mutation

Message edits/deletes mutate the target node in place. Entity metadata changes are append-only system events. Existing messages retain their original sender snapshot.

### RC, Stateful Primary Sessions, And Turn Responses

RC uses `receivedAtMs`; turn responses use `requestedAtMs`. Equal timestamps order RC before TR for Anthropic role alternation. Stored TRs (`turn_responses_v2`) contain `ConversationEntry[]`, token totals, cache components, and model identity (ACP turns persist shadow TRs with `requiresFollowUp: false` so Probe and Compaction stay backend-independent).

Primary runs behind a unified stateful `PrimarySession` adapter (`src/driver/primary/`) configured per chat with mutually exclusive `primary.model` (Builtin LLM) or `primary.acp` (ACP backend; requires explicit LLM `probe.model` and `compaction.model`):

- **Immutable prefix + delta updates**: Events targeting messages created after the session watermark fold in-place before emission; edits and deletes targeting messages already fed into primary emit explicit `<message-edited>` and `<message-deleted>` delta elements (`src/rendering/primary-delta.ts`). Activated turns with no side effects and compact per-turn late-binding envelopes stay in primary history across both Builtin LLM and ACP.
- **Builtin LLM session**: Persists append-only `ConversationEntry[]` per `(chat_id, generation)` in `primary_session_entries`. Switching LLM models within the Builtin LLM adapter continues the stored entries directly, stripping incompatible reasoning on `modelName` mismatch. Each step persists before `checkInterrupt`; interruption is cooperative at step boundaries.
- **ACP session (AGY)**: Runs `agy acp` in an isolated workspace (`./data/acp-workspace`) with an isolated AGY data directory (`--gemini-dir <workspaceDir>/.agy-data --app-data-dir state`, symlinking host OAuth token files from `~/.gemini/antigravity-cli` so ACP sessions never appear in personal `agy /resume`), a custom stripped `cahciua` agent (`tools: []`, `excludeDefaultComponents: true`), per-chat system instructions and active tool schemas via `_meta.antigravity.systemPrompt.append`, and tools over loopback HTTP MCP (`src/mcp/server.ts`, capping tool text results <= 9,600 bytes and single prompts <= 176,000 bytes). Live external messages arriving mid-turn steer the active ACP turn natively via a handover `session/prompt`, unless `send_message(still_working !== true)` has already settled with no active tools (leaving the new topic for Probe). Same-ACP `model`/`thoughtLevel` edits resume and call `session/set_config_option`; `systemHash` changes or expired sessions (`-32002`) recreate and re-seed.
- **Cross-adapter switching & compaction reset**: Any cross-adapter switch (`LLM <-> ACP` or `ACP A -> ACP B`) or compaction completion resets the session (`generation++`, closes old ACP session, sets `needs_seed = true`) and lazily re-seeds on the next wake-up from canonical `compactions + RC + turn_responses_v2`.

`send_message.still_working=true` keeps typing active and keeps Builtin LLM's step loop open. Without it, `send_message` immediately pauses typing (resuming if another tool starts), closes Builtin LLM's step loop cleanly unless a parallel tool requires follow-up, and marks an ACP turn as winding down so steering does not intercept the next topic.

### Mandatory Probe Gate

Every wake-up runs an outside-judge probe before primary except continuation of an interrupted Builtin LLM tool loop. Mentions, direct replies, and runtime events still run probe.

Probe receives only `decide(should_act, reason)`. `should_act` is `send_message`, `any`, or `no_action`. Forced tool choice is sent only when the probe model supports it with reasoning intact (`full` or `anyToolOnly`); models with `none` or `reasoningDisabledOnly` run unforced and treat responses without a `decide` call as `no_action`. Missing or malformed decisions always fail closed. Probe output is persisted in `probe_responses_v2` and never enters primary context.

Both `send_message` and `any` activate primary with the typing indicator (when enabled) and run primary without `forceToolChoice` or forced fallback retries:

- `send_message` instructs primary via the per-turn envelope to send at least one response via `send_message`.
- `any` wakes primary for silent or optional-speech tool actions (such as moderation or reactions) and lets primary finish cleanly without calling any more tools.

Interrupted continuations recover the originating activation mode from the latest activated probe row in `probe_responses_v2`.

### Scheduling

Each chat owns an alien-signals scheduler. The trigger sender's later messages extend the initial delay; other senders do not. Typing extends the delay. `maxDelayMs` caps the window. Calls are serialized. New input during a tool loop is observed only after the current step is persisted.

### Compaction

Compaction is an independent per-chat controller, not a turn feature or TR, and always uses an explicit LLM API endpoint (`compaction.model`). Raw RC + TR content after the cursor, excluding the existing summary, triggers at `maxContextEstTokens`. The retained window targets `workingWindowEstTokens`. Summaries are append-only rows in `compactions`; on completion Driver resets the chat's `PrimarySession` (closing any live ACP session and setting `needs_seed = true`) and updates the Pipeline render cursor.

### Provider Boundaries

`src/llm/call.ts` is the common non-streaming call boundary. It enforces `maxImagesAllowed` on every request, converts IR through `src/unified-api/`, normalizes usage, and writes debug request/response JSON under `/tmp/cahciua/`. Per-model `anthropicBetas` applies only to `anthropic-messages`; the transport joins configured names into one `anthropic-beta` request header. The selected model setting reaches probe, primary, compaction, and media-description calls. Provider-specific beta bodies and response shapes still require explicit codec support.

Two per-model fields decide how forced tool choice (used by probe) is expressed and how reasoning is steered. `forceToolChoiceSupport` is `none`, `reasoningDisabledOnly`, `anyToolOnly`, or `full` (default). `reasoningEffort` is a single level rendered per protocol — Anthropic `thinking: adaptive` plus `output_config.effort`, Responses `reasoning.effort`, Chat `reasoning_effort` — and merges with, rather than replaces, non-effort reasoning knobs left in `extraBody` such as a summary preference.

Reasoning survives replay only when the stored model identity is compatible. Tool call IDs remain provider-native in storage and are sanitized only for wire formats that require it.

Token semantics are uniform:

- `inputTokens` is total billable input, including Anthropic cache reads/writes.
- `cacheReadTokens` is the cached-input component.
- `cacheWriteTokens` is Anthropic cache creation; other formats report zero.

### Media

`src/media/` owns all provider/platform-neutral processing. Telegram only supplies bytes and metadata.

- Passive image alt text: thumbnail WebP hash is the cache key; model input is PNG <=512px. Explicit `read_image(detail="high")` may use 1024px.
- Animations/stickers: file SHA-256 is the key; frames are count-based/equidistant; gzip magic identifies TGS; files over 20 MB fail.
- Custom emoji: cache key is `emoji:<id>`; the bot client supplies media bytes.

Alt text is read transiently from `image_alt_texts` and is not persisted in event JSON. Resolver model, concurrency, and frame limits are selected per chat; cache records remain content-addressed and shared. Content-aware frame selection remains deferred in `docs/content-aware-frame-selection.md`.

### Security And Diagnostics

Identity is encoded in XML attributes, never user-controlled inline labels. `registerHttpSecret()` redacts credentials in HTTP errors. Full request dumps under `/tmp/cahciua/` are intentional for this research deployment.

## Conventions

- Functional factories, `const`, arrow functions. Classes only for library contracts or Error subclasses.
- Strict types; avoid `any`; use `unknown` and narrowing. `import type` is enforced.
- Kebab-case files, relative imports, current ES syntax.
- `@guiiai/logg` only; `console.log` is for CLI copy-paste output.
- Comments record non-obvious decisions, constraints, and evidence. Do not narrate code.
- Let errors propagate. Do not silently catch or invent defaults for invalid data.
- Style: 2 spaces, single quotes, semicolons, multiline trailing commas, 1TBS, LF.

## Testing And Dependencies

Vitest tests live next to source as `*.test.ts`. Add regression tests for bugs and characterization tests before behavior-preserving structural changes. Driver, startup/DI, persistence, and Telegram integration are high-risk boundaries.

Use `pnpm add [-D]`; never hand-edit dependency manifests. Finish with `pnpm typecheck`, `pnpm lint:fix`, `pnpm test:run`, and `pnpm build`.

Generated/local directories (`data/`, `dist/`) are excluded from lint.

## Data Migration

Code handles only the current data shape. Existing data changes require a new Drizzle migration; never add runtime legacy fallbacks.

## Commits

Conventional Commits. Keep changes focused and update architectural docs in the same commit. **Never commit or push without explicit human instruction.**

### Commit Identity

- For original work, use the human contributor's configured Git `user.name` and `user.email`, unless the user explicitly specifies another identity.
- Before committing, verify the effective author and committer identity. Do not silently override them.
- Never infer identity from the repository owner, remote URL, PR target, historical commits, or names mentioned in this guide.
- For ports, preserve source authorship as described below; the committer remains the current human contributor.
- Preserve accurate human attribution and omit AI co-author trailers.

## Downstream Backports

The downstream remote is `chiyuki0325/Edelweiss` (`edelweiss`).

- Faithful port: preserve the original human author and author date, include the full source SHA, and credit the integrating human contributor as co-author.
- Reimplementation: use the current human contributor as author, credit the original human author as co-author, and reference the source commit and concept.
- Original work follows the Commit Identity rules above.

Do not port downstream persona content, infrastructure-specific debugging, streaming transports, OneBot code, probe removal, preemptive abort scheduling, or features already present here. Resolve conflicts in a worktree, verify all checks, and never sweep unrelated changes into a commit.
