<div align="center">

# Metapi Refactor

**A self-hosted AI API aggregation gateway focused on proxying, routing, and observability.**

Aggregate OpenAI-, Claude-, and Gemini-compatible upstreams behind one endpoint with model discovery, smart routing, and automatic failover.

<p>
  <a href="https://github.com/yang208115/metapi"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-yang208115%2Fmetapi-181717?logo=github"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-MITNC--1.0-red.svg"></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js">
</p>

<p>
  <a href="README.md">中文</a> · <strong>English</strong> ·
  <a href="LICENSE">License</a>
</p>

</div>

> [!IMPORTANT]
> This repository is an independent refactor of [cita-777/metapi](https://github.com/cita-777/metapi), not an official upstream release. The feature scope, database schema, and deployment artifacts have diverged. Please report issues in [this repository](https://github.com/yang208115/metapi/issues).

## Refactor scope

This branch narrows the product around the core gateway path:

```text
downstream request
  -> protocol surface and transformation
  -> route selection and health classification
  -> upstream execution, retry, and failover
  -> usage, cost, request outcomes, and operational logs
```

Key differences from upstream:

- Only the OpenAI, Claude, and Gemini protocol adapters remain in the active platform registry.
- Auxiliary check-in, WebDAV, search/video proxy, desktop, and legacy account-token features were removed.
- Proxy orchestration lives under `src/server/proxy-core/`; HTTP routes remain thin adapters.
- Request telemetry, operational metrics, terminal logs, and database-backed aggregation are first-class features.
- Some legacy database tables and columns remain solely for upgrade/import compatibility.

Use the [upstream project](https://github.com/cita-777/metapi) if you need its complete feature set or prebuilt images.

## Features

- OpenAI Chat Completions, Responses, Completions, Embeddings, Images, Files, Models, and Rerank endpoints.
- Anthropic Messages and token counting, plus native Gemini proxy surfaces.
- Model discovery, exact/pattern routes, weighted channels, retries, cooldowns, and failover.
- Multi-site connection management using session, API key, and supported OAuth credentials.
- Per-client downstream keys with model, quota, and routing policies.
- Dashboard metrics for requests, success rate, TTFT, latency, tokens, and cost.
- Attempt-level proxy logs, request outcomes, and protected live server logs.
- SQLite, MySQL, and PostgreSQL runtime databases.

## Quick start

Node.js 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+ is required. Docker images use Node.js 22.23.4.

```bash
git clone https://github.com/yang208115/metapi.git
cd metapi

cp .env.example .env
# Set AUTH_TOKEN, PROXY_TOKEN, and ACCOUNT_CREDENTIAL_SECRET in .env

npm ci
npm run db:migrate
npm run dev
```

The development UI is available at `http://localhost:5173`. A production build listens on `http://localhost:4000` by default.

### Docker Compose

The upstream `1467078763/metapi` image is not this refactor. The included Compose file builds the current checkout:

```bash
git clone https://github.com/yang208115/metapi.git
cd metapi
cp .env.example .env

docker compose --env-file .env -f docker/docker-compose.yml up -d --build
```

Open `http://localhost:4000` and sign in with `AUTH_TOKEN`.

> [!WARNING]
> Generate separate secrets for `AUTH_TOKEN`, `PROXY_TOKEN`, and `ACCOUNT_CREDENTIAL_SECRET`. Never commit `.env`.

## Reverse proxies and database TLS

- The server ignores forwarded IP addresses by default. Set `TRUSTED_PROXIES` to the comma-separated IPs or CIDRs of your actual proxies. The server walks `X-Forwarded-For` from right to left until it reaches the first untrusted address. Keep only administrator client addresses in `ADMIN_IP_ALLOWLIST`.
- Each server limits invalid admin and proxy tokens separately to 60 and 120 attempts per client per minute. HTTP and WebSocket proxy requests share one counter.
- With `DB_SSL=true`, MySQL and PostgreSQL connections verify the certificate chain and server identity. Use a host covered by the certificate. A PEM bundle in `DB_SSL_CA_PATH` replaces the default trust roots for the database. Mount it read-only and use the container path. SQLite is unaffected.
- Compose now reads these variables along with `DB_TYPE` and `DB_URL`. Check the target database and proxy settings before upgrading. Restart after changing settings or certificates.

## Database upgrades and optional proxy settings

**Back up before upgrading.** On first startup, MySQL and PostgreSQL widen 12 usage and cumulative latency columns to `BIGINT`. Schedule a maintenance window for large tables, which may be locked or rewritten. SQLite keeps its 64-bit `INTEGER` storage. Application values must fit the JavaScript safe integer range. Pause writes before migrating between databases. Changes after the snapshot are not replicated.

All three options default to `false`. Set the ones you need to `true` and restart the service.

- `PROXY_API_KEY_STICKY_ENABLED` reuses API key channels for Chat, Responses and Messages requests with a session ID. Bindings are scoped by downstream key, client, path, model and session. They expire after 30 minutes by default and require `PROXY_STICKY_SESSION_ENABLED`. Failover remains available. Long sessions can concentrate load.
- `PROXY_REQUEST_DECOMPRESSION` decodes JSON POST requests after proxy authentication. It supports up to four layers of gzip, deflate, br or zstd. The request size limit (20 MiB by default) applies to the compressed input and each decoded layer.
- `PROXY_PREFER_SAME_PROTOCOL` tries matching endpoints first on non-OAuth OpenAI sites, subject to model capabilities and runtime preferences. Cross-protocol fallback, model mapping, request rules, billing and channel weights remain in effect. This does not enable byte-for-byte forwarding.

## Client configuration

Most OpenAI-compatible clients only need:

```text
Base URL: http://localhost:4000/v1
API Key:  <PROXY_TOKEN or a downstream key created in the admin UI>
```

```bash
curl http://localhost:4000/v1/models \
  -H "Authorization: Bearer $PROXY_TOKEN"
```

## Project layout

```text
src/
├── server/
│   ├── proxy-core/       # orchestration, executors, surfaces, telemetry
│   ├── routes/           # Fastify management and proxy adapters
│   ├── services/         # routing, accounts, models, logs, aggregation
│   ├── transformers/     # OpenAI / Claude / Gemini transformations
│   └── db/               # Drizzle schema and cross-dialect artifacts
├── web/                  # React admin UI
scripts/
├── dev/                  # schema, drift, and development tooling
└── tests/                # architecture and telemetry tests
drizzle/                  # SQLite migration history
```

## Development checks

The delivery contract uses `npm` and `package-lock.json`.

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run repo:drift-check
git diff --check
```

Schema changes must update the Drizzle schema, SQLite migration history, and checked-in cross-dialect schema artifacts together.

## License and attribution

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Thanks to [cita-777/metapi](https://github.com/cita-777/metapi) and its contributors for the original implementation.

### Refactor contributors

<!-- metapi-contributors:start -->
<p align="left">
  <sub>The contributor list can be refreshed with <code>npm run readme:contributors</code> once the repository is publicly reachable.</sub>
</p>
<!-- metapi-contributors:end -->
