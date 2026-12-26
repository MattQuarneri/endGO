# Fastly Compute Deployment

Deploy your endGO app to Fastly Compute. The entry point registers a
fetch-event listener via `serveFastly` from `endgo/adapters/fastly` —
Fastly does not use the modules-style `export default app`, so a
default export would receive no requests.

> Status: the adapter and this example's manifest/build shape are
> corrected and dispatch-tested locally; a Fastly CLI build/deploy has
> not been run from this repo yet, so treat the deploy path as
> unverified until `fastly compute serve` / `publish` is exercised.

## Prerequisites

- Node.js 18+
- A Fastly account
- The Fastly CLI (`fastly`), authenticated with `fastly auth`

## Setup

1. **Install dependencies:** `npm install`
2. **Update `fastly.toml`:** set `name`/`authors`; declare local-server
   backends if the app makes outbound `fetch()` calls (on Fastly,
   outbound fetch must target a declared backend — this example
   declares none, which is fine for `/health` and `/api/echo`).

## Development

```bash
npm run check   # type-check
npm run dev     # fastly compute serve (local dev server)
npm run build   # esbuild bundle + js-compute-runtime -> bin/main.wasm
```

## Deployment

```bash
npm run deploy  # fastly compute publish (builds via [scripts] build)
```

## Config and secrets

Fastly config/secret stores are read through `@fastly/js-compute`
(`ConfigStore`, `SecretStore`), not injected as env bindings. Values
you want in `server.env` must be passed explicitly:
`serveFastly(app, { ... })`.

## Monitoring

```bash
fastly log tail
```
