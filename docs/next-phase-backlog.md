# Next-Phase Backlog

Deferred features and future extensions tracked outside the current implementation.

## Deferred Features & Future Extensions

- Redo link preview handling (`packages/platform-telegram/src/link-preview.ts` + inbound Telegram `MessageMediaWebPage` extraction): capture Telegram's rendered link preview metadata (title, site name, description, and preview thumbnail/image) for links in messages and inject them into the per-link context shown to the model; align outbound link-preview policy and docs.
- Content-aware frame selection for animation/video-to-text (see `docs/content-aware-frame-selection.md`).
- Pluggable `ContextPass` extensions (e.g., per-window first-appearance user profile/avatar metadata injection after compaction cursor).
- Multi-agent / subagent abstractions built on top of `AgentSession` (including ACP-backed agents).
- Additional ACP providers beyond `agy` (e.g., Codex / Claude Code) and additional IM platform adapters beyond Telegram.
