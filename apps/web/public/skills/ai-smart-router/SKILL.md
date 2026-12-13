---
name: ai-smart-router
description: Route OpenAI-compatible model requests through AI Smart Router when a task needs automatic cost, quality, complexity, or provider selection.
---

# AI Smart Router

Use the project gateway instead of choosing a concrete upstream model.

## Connection

- Base URL: read `SMART_ROUTER_BASE_URL`; include `/v1`.
- Credential: read `SMART_ROUTER_API_KEY` from the environment.
- Default model: `auto:balance`.

## Routing

- Normal work: `auto:balance`.
- Explicit cost priority: `auto:cost`.
- Explicit quality priority: `auto:intelligence`.
- Preserve tools, streaming, structured output, and conversation context.
- Do not select or retry a concrete provider/model unless the user asks.

## Safety

- Never print, log, expose, or commit the API key.
- Send it only as a bearer token to `SMART_ROUTER_BASE_URL`.
- Do not use admin endpoints without separate user authorization.
- Treat request and response content as private.

## Proof

Verify `GET $SMART_ROUTER_BASE_URL/models`, then one minimal request using
`auto:balance`. Report HTTP status and bounded `x-router-*` headers only.
