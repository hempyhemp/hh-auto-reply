# AGENTS.md

Telegram bot for auto-applying to hh.ru vacancies. Single long-running Node process, no HTTP server; all UI is Telegram reply/inline keyboards (Russian text). ESM + TypeScript, Yarn 4 (`node-modules` linker), Node 22+.

## Commands

```bash
yarn dev          # tsx watch, loads .env via --env-file
yarn build        # tsc && tsc-alias  (this is the only typecheck)
yarn start        # node dist/index.js, loads .env
yarn lint         # eslint (@antfu config; no-console disabled)
yarn lint:fix
yarn db-migrate   # prisma migrate dev (creates + applies migration)
yarn db:deploy    # prisma migrate deploy && prisma generate  (note the colon)
yarn db-view      # prisma studio
```

- No test runner or test files exist. Verify changes with `yarn lint` + `yarn build`.
- `yarn db-migrate-server` is broken (missing `;` between `git pull` and `npx prisma`) — don't use it.
- Run `prisma generate` after editing `prisma/schema.prisma` (`db:deploy` does it).

## Environment

`.env` is gitignored and absent from the repo; there is no `.env.example`. Create one with:

```
DATABASE_URL="file:./dev.db"   # relative SQLite paths resolve from prisma/ -> prisma/dev.db
TG_BOT_TOKEN=...
OPENCODE_API_KEY=oc_sk_...     # Console personal/service-account key; also authorizes Go models
TG_PROXY=http://127.0.0.1:10809 # optional HTTP proxy for Telegram; required on the hexxcore server
```

- `prisma/dev.db` is gitignored; the committed `data/dev.db` is the Docker volume DB (`/data`).
- Docker sets `DATABASE_URL="file:/data/dev.db"`.

## Architecture

- Entry point: `src/index.ts` — registers HH handlers, starts Telegram long polling.
- Singletons: `@bot` → `src/bot-singleton.ts` (token from `TG_BOT_TOKEN`), `@prisma` → `src/prisma.ts`.
- Path aliases (`tsconfig.json`): `@bot`, `@prisma`, `@/*` → `src/*`. TS relative imports include `.js` (ESM) — keep that style.
- `src/hh/bot-commands.ts` registers every handler and dispatches through `MESSAGE_HANDLERS` / `CALLBACK_HANDLERS` maps, not a switch. `src/hh/state.ts` holds per-chat dialog state in an in-memory `Map` (`awaiting*` flags, onboarding step, cron) that resets on restart; only DB data persists.
- `src/hh/scraper.ts` = Playwright hh.ru automation: login + OTP, resume fetch, vacancy search, questionnaire skip, cover-letter generation, apply click. `src/hh/browser.ts` = stealth context, cookie session load, and a concurrency semaphore (`maxConcurrentBrowsers: 3` in `src/config.ts`) via `withBrowser()`.
- `src/hh/ui.ts` centralizes button labels (`BTN`), keyboards, `escapeHtml`, and `StatusReporter`. Add new buttons to `BTN` and wire them in both the keyboard and the handler map.
- `src/hh/handlers/*` = feature handlers (auth, apply, resume, settings, region, info, onboarding, debug).

## LLM

- `createMessage()` in `src/openai.ts` talks to a local OpenCode server via `@opencode-ai/sdk` at `127.0.0.1:4096` (override with `OPENCODE_HOST`/`OPENCODE_PORT`; auto-spawned on dev, `opencode-ai` is installed globally in the Docker image).
- Auth: `OPENCODE_API_KEY` (Console personal or service-account key, `oc_sk_...`), wired into both `provider['opencode-go']` and `provider.opencode`.
- Model chain (first success wins, per-model timeout `OPENCODE_TIMEOUT_MS`, default 25s), overridable via `OPENCODE_MODELS` (comma-separated): `opencode-go/claude-haiku-5-5` → `opencode-go/deepseek-v4.1-flash` → `opencode/deepseek-v4.1-flash-free`. `warmupLLM()` starts the local server at boot; letters are capped at ~800 chars for speed.
- Prefix matters: `opencode-go/*` spends the Go subscription allowance; `opencode/*` is Console pay-as-you-go. Free models are only callable from inside OpenCode (direct HTTP gets `403`), which is why the local server is kept.
- `@opencode-ai/sdk` is the OpenCode **server** client, not an inference client. `README.md`/`CLAUDE.md` LLM sections are stale — trust `src/openai.ts`.
- Dev gotcha: `getClient()` reuses a server already listening on the port, so your interactive `opencode` (its own auth/config) may be used instead. Set `OPENCODE_PORT` to force a separate server.

## Gotchas

- `telegramId` is `BigInt`. Most queries pass the numeric `chatId` directly (Prisma coerces); `/start` uses `BigInt(chatId)`. Match surrounding code.
- Always run user/vacancy text through `escapeHtml()` before sending with `parse_mode: 'HTML'`; split long messages (~4000 char Telegram limit, see `apply.ts`).
- `debug=1` makes Playwright run headful (`headless: !process.env.debug`); default is headless.
- Leftover `await page.pause()` at `src/hh/scraper.ts:349` will block the apply flow in debug/headed runs — remove it when touching that function.
- `src/generated/prisma/` is stale checked-in output from an old `prisma-client` generator (schema now uses `prisma-client-js` → `@prisma/client`). Do not import or edit it.
- Never edit already-applied migrations in `prisma/migrations/`; add a new migration.
- Skipped (questionnaire) vacancies are persisted to `SkippedVacancy` and excluded on later runs; the vacancy list is cached in memory for 1h per chat + search params.
- Deploy: pushes to `main` trigger `.github/workflows/deploy.yml` (Docker build → GHCR). The server runs `deploy/pull-deploy.sh` via `hh-auto-reply.timer` (every 2 min) to pull/restart with the `/data` volume — no inbound SSH needed (server is behind NAT). The container uses `--network host` and `TG_PROXY=http://127.0.0.1:10809` (host xray HTTP proxy): hexxcore has no direct Telegram access, so without the proxy the bot never receives updates (polling errors are silently EFATAL). `.gitea/workflows/deploy.yml` is legacy (remote is GitHub). The Docker `CMD` runs `npx tsx src/index.ts`, not the compiled `dist/`, so `yarn build` is only a local/typecheck step.
- The runtime image installs `opencode-ai` with `--omit=optional` plus `opencode-linux-x64-baseline` (pinned): npm otherwise resolves a musl binary on glibc and the Docker build fails.
- Telegram uses **short polling** (`polling.params.timeout=0`) because long-poll connections hang behind the VPN/proxy. Polling stops silently on a `polling_error` (the library does not resume the loop); `bot-singleton.ts` restarts it after 5s. Do not "ignore EFATAL" without restarting, or the bot stays alive but receives nothing.
- hh.ru captcha fallback: the `🍪 Импорт cookies` button accepts a Cookie-Editor JSON export (it can be split across messages) and stores normalized cookies in `User.session`, bypassing the login captcha.
- The Docker `CMD` uses `./node_modules/.bin/prisma` / `./node_modules/.bin/tsx` instead of `npx`: `npx` does slow registry checks and can delay container startup by minutes.
- `data/*.db` is gitignored — never commit the SQLite DB (it contains Telegram IDs and hh.ru session cookies).
