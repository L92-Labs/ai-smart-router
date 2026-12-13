# ADR-0045 — Public source snapshot

## Context

The router and dashboard run on account-specific Cloudflare resources. A public checkout needs configuration that can run local checks and let operators supply their own resources and identities.

## Decision

Publish local Wrangler bindings and the D1 schema. Provision Access organizations and memberships in the target database. Use synthetic identities inside the Workers tests. Keep deployment pipelines and infrastructure state with the installation they manage.
