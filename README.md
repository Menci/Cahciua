<h1 align="center">
  <img src="assets/icon.svg" alt="Cahciua" width="120" height="120"><br>
  Cahciua
</h1>

Cahciua is an event-driven, agentic IM chatbot that uses a fast, low-cost probe
model to decide when to act, then chats and works autonomously. It connects to
Telegram via both a bot and a userbot account.

Cahciua is the originator of the [Edelweiss](https://github.com/chiyuki0325/Edelweiss) family.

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
