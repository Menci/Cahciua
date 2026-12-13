# Next-Phase Backlog

Items explicitly deferred from the core architecture rewrite to the next refactoring phase (`llm`, `tools`, `background-task`, and cross-cutting follow-ups).

## 1. `packages/llm` Overhaul & Async Codec Removal

- Re-evaluate `packages/llm` transports (`openai-chat`, `responses`, `anthropic-messages`), `unified-api` IR codecs, and whether official SDKs or a thinner transport layer fit better.
- Replace `Sharp` inside `packages/llm`'s `InputPart` image variant with immutable `{ data: Buffer; mimeType: string }` (matching `@cahciua/contracts` `ContextPiece`).
- Once `ConversationEntry` no longer carries mutable `Sharp` instances, remove the custom async JSON-Pointer codec (`packages/llm/src/unified-api/codec.ts` and `packages/db/src/codec.ts`) and store entries as plain JSON.

## 2. `packages/core/src/tools` Unification on Valibot

- Replace hand-written JSON Schema objects + `@cfworker/json-schema` + manual `input as { ... }` casts across all tools (`create-tool.ts`, `send-message.ts`, `ban-spammer.ts`, `bash.ts`, etc.) with `valibot` + `@valibot/to-json-schema`.
- Derive JSON Schema (for LLM/MCP), runtime validation/parsing, and static TypeScript input types from one single Valibot schema per tool; remove `@cfworker/json-schema`.
- Review tool boundaries (`bash`, `download-file`, `read-image`, `read-old-messages`, `web-search`, `web-fetch`, `sleep`, `kill-task`, `read-task-output`).

## 3. `packages/core/src/background-task` Redesign

- Revisit `BackgroundTaskManager` (`manager.ts`, `shell.ts`, `types.ts`) and how long-running tasks integrate with stateful `AgentSession`s (both Builtin LLM and ACP) and `ChatSession`.

## 4. Deferred Features & Future Extensions

- Redo link preview handling (`packages/platform-telegram/src/link-preview.ts` + inbound Telegram `MessageMediaWebPage` extraction): capture Telegram's rendered link preview metadata (title, site name, description, and preview thumbnail/image) for links in messages and inject them into the per-link context shown to the model; align outbound link-preview policy and docs.
- Content-aware frame selection for animation/video-to-text (see `docs/content-aware-frame-selection.md`).
- Pluggable `ContextPass` extensions (e.g., per-window first-appearance user profile/avatar metadata injection after compaction cursor).
- Multi-agent / subagent abstractions built on top of `AgentSession` (including ACP-backed agents).
- Additional ACP providers beyond `agy` (e.g., Codex / Claude Code) and additional IM platform adapters beyond Telegram.
