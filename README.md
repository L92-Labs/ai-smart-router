# AI Smart Router

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/L92-Labs/ai-smart-router/actions/workflows/check.yml/badge.svg)](https://github.com/L92-Labs/ai-smart-router/actions/workflows/check.yml)

AI Smart Router is a Cloudflare Workers inference gateway with an OpenAI-compatible API. It routes requests across model providers using project policy, model capabilities, latency, cost, and outcome evidence.

- Choose an explicit model or use `auto`, `auto:intelligence`, `auto:balance`, or `auto:cost`.
- Scope model pools, routing profiles, API keys, and usage limits to a project.
- Test routing changes through shadow evaluation and controlled experiments before promoting them.
- Use the Next.js dashboard to inspect activity, manage routing policy, and try requests.

![AI Smart Router model routing overview](docs/images/ai-smart-router-home.webp)

## Run locally

Use Node.js 24 and pnpm 11.16.0. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter @ai-smart-router/api exec wrangler d1 migrations apply DB --env dev --local
pnpm dev
```

The dashboard runs at `http://localhost:3000`. The API runs at `http://localhost:8787`.

```bash
curl --fail http://localhost:8787/healthz
curl --fail http://localhost:8787/readyz
```

These checks exercise the local Worker and its storage bindings. The dashboard shell can run locally. An authenticated dashboard session requires the Access and service binding configuration below. The Workers test suite includes synthetic projects and mocks the upstream provider.

## Connect providers and the dashboard

For a hosted installation, configure a Worker with the bindings in `apps/api/wrangler.jsonc`. Replace local resource identifiers with your own KV namespace, R2 bucket, D1 database, Analytics Engine dataset, Queues, and Workflow configuration. Set `CF_GATEWAY_ID` to your AI Gateway ID and use individually configured provider credentials. The keys in `apps/api/.dev.vars.example` describe the local secret template. Store deployed secrets in Worker secrets and keep local secrets in an ignored `.dev.vars`.

Run the SQL migrations against the target D1 database. Provision a project and its role-scoped API keys before making authenticated requests. The [key schema](migrations/0001_stage1_init.sql) and [key generation code](apps/api/src/auth/keys.ts) define the key format and stored hash. Apply the Access membership schema and provision your own organization, users, and memberships for the dashboard.

Configure the dashboard Worker with your Cloudflare Access team domain and audience. Its `API` service binding must target the API Worker and its `DashboardApi` entrypoint. Set `NEXT_PUBLIC_API_URL` to your API base URL when building the dashboard for a hosted installation.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz`, `/readyz` | Liveness and binding checks |
| GET | `/v1/models` | Project model catalog |
| POST | `/v1/chat/completions` | Routed chat completions |
| POST | `/v1/responses` | Supported Responses request shapes |
| POST | `/v1/router/feedback` | Outcome feedback |
| GET/POST | `/v1/admin/*` | Project administration |

Inference, feedback, and administration use role-scoped project credentials.

## Verify

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @ai-smart-router/api test:workers
pnpm --filter @ai-smart-router/web test
pnpm build
```

The API build is a Wrangler dry run. See [the source distribution notes](docs/adr/0045-public-source-snapshot.md) before configuring deployment.

## License

Project source is licensed under [MIT](LICENSE). Dependencies retain their own licenses.

## Releases

After CI passes on main, maintainers can push a stable version tag such as `v1.2.3` to publish [release notes and source archives](https://github.com/L92-Labs/ai-smart-router/releases).
