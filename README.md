<h1 align="center">
  <img src="assets/icon.svg" alt="Cahciua" width="120" height="120"><br>
  Cahciua
</h1>

Cahciua is a Telegram group-chat bot built around dual-channel MTProto (`userbot`
ingress and `bot` outbound via `teleproto`) and a SQLite-backed unified event
log. A mandatory Probe/Primary gate drives immutable-prefix stateful
`AgentSession` backends, supporting builtin LLM APIs (OpenAI Chat Completions,
Responses, Anthropic Messages) and ACP agents such as AGY. Shared
content-addressed media-to-text descriptions and external context compaction
keep long-running group conversations bounded.

## Setup

Prerequisites: Node.js >= 22, pnpm, `libpng-dev`, and `librlottie-dev`.

```bash
pnpm install
cp config.example.yaml config.yaml
```

Fill in `config.yaml` and `.env`, authorize the userbot session, and start the bot:

```bash
pnpm login
pnpm start
```

Set `CONFIG_PATH` to use an alternate config file. Existing v2 SQLite databases
can be migrated losslessly with `pnpm db:migrate-v3 <old.db> <new.db>`.

## Development

```bash
pnpm dev
pnpm typecheck
pnpm lint
pnpm test:run
pnpm build
```

## License

MIT

## Sponsors

<a href="https://memoh.net/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/sponsor-memoh-dark.svg">
    <img alt="Memoh — give your agent a cloud computer" src=".github/assets/sponsor-memoh-light.svg" width="100%">
  </picture>
</a>
