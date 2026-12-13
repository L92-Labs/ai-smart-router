import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const headers = await readFile(new URL("../public/_headers", import.meta.url), "utf8");

test("static assets define the admin-console security policy", () => {
  assert.match(headers, /^\/\*$/m);
  assert.match(headers, /Content-Security-Policy:/);
  for (const directive of [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]) {
    assert.ok(headers.includes(directive), `missing CSP directive: ${directive}`);
  }
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.match(headers, /X-Content-Type-Options: nosniff/);
  assert.match(headers, /Referrer-Policy: no-referrer/);
  assert.match(headers, /Permissions-Policy:/);
  assert.match(headers, /Cross-Origin-Opener-Policy: same-origin/);
});
