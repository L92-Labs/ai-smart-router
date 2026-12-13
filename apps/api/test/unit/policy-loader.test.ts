import { describe, expect, it } from "vitest";
import { policyDocHash, resolvePolicy } from "../../src/policy/loader";
import { DEFAULT_POLICY, validatePolicyDocument } from "../../src/routing/policy";
import { D1Stores } from "../../src/db/repositories";
import { canonicalJson } from "../../src/util/canonical";
import { FakeD1, FakeKV } from "../fakes";

const PROJECT = "proj-policy";

function loaderHarness() {
  const kv = new FakeKV();
  const d1 = new FakeD1();
  const stores = new D1Stores(d1 as unknown as D1Database);
  return { kv, d1, policies: stores.policies };
}

async function seedAcceptedPolicy(d1: FakeD1, document: unknown, version = "v2"): Promise<void> {
  const policy = validatePolicyDocument(document);
  if (policy === null) throw new Error("test policy document is invalid");
  const hash = await policyDocHash(policy);
  d1.policies.set(`${PROJECT}:${version}`, {
    id: `pol-${PROJECT}-${version}`,
    project_id: PROJECT,
    version,
    status: "accepted",
    document: JSON.stringify(document),
    doc_hash: hash,
    created_at: 1_700_000_000_000,
    accepted_at: 1_700_000_000_001,
  });
}

function customPolicy(): unknown {
  const doc = JSON.parse(JSON.stringify(DEFAULT_POLICY)) as Record<string, unknown>;
  doc.version = "v5";
  (doc as { promptVersion: string }).promptVersion = "prompt-5";
  return doc;
}

describe("policy resolution chain", () => {
  it("resolves the compiled default when D1 has nothing", async () => {
    const { kv, d1, policies } = loaderHarness();
    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("default");
    expect(resolved.authorityHealthy).toBe(true);
    expect(resolved.policy).toEqual(DEFAULT_POLICY);
    expect(d1.policies.size).toBe(0);
  });

  it("resolves the canonical D1 accepted policy and writes a KV snapshot", async () => {
    const { kv, d1, policies } = loaderHarness();
    await seedAcceptedPolicy(d1, customPolicy(), "v5");
    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("d1");
    expect(resolved.authorityHealthy).toBe(true);
    expect(resolved.policy.version).toBe("v5");
    expect(resolved.policy.promptVersion).toBe("prompt-5");
    // Snapshot write-back completes.
    await resolved.snapshotWrite;
    const raw = await kv.get(`policy|v1|${PROJECT}|latest`);
    expect(raw).not.toBeNull();
    // A second resolve now hits the KV snapshot.
    const again = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(again.source).toBe("kv");
    expect(again.policy.version).toBe("v5");
  });

  it("discards a D1 row whose hash does not match its document (never a draft)", async () => {
    const { kv, d1, policies } = loaderHarness();
    const doc = customPolicy();
    await seedAcceptedPolicy(d1, doc, "v5");
    // Tamper with the stored document after hashing.
    const row = d1.policies.get(`${PROJECT}:v5`);
    if (row === undefined) throw new Error("seeded row missing");
    const tampered = JSON.parse(row.document) as Record<string, unknown>;
    tampered.cache = { ...(tampered.cache as Record<string, unknown>), enabled: false };
    row.document = JSON.stringify(tampered);
    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("default");
    expect(resolved.authorityHealthy).toBe(false);
    expect(resolved.policy).toEqual(DEFAULT_POLICY);
  });

  it("never resolves a draft or retired policy", async () => {
    const { kv, d1, policies } = loaderHarness();
    const doc = customPolicy();
    await seedAcceptedPolicy(d1, doc, "v5");
    const row = d1.policies.get(`${PROJECT}:v5`);
    if (row === undefined) throw new Error("seeded row missing");
    for (const status of ["draft", "retired"]) {
      row.status = status;
      const resolved = await resolvePolicy({
        kv: kv as unknown as KVNamespace,
        policies,
        projectId: PROJECT,
      });
      expect(resolved.source, status).toBe("default");
    }
  });

  it("ignores an invalid KV snapshot and falls back to canonical D1", async () => {
    const { kv, d1, policies } = loaderHarness();
    await seedAcceptedPolicy(d1, customPolicy(), "v5");
    // Poison the KV snapshot: wrong doc hash for the embedded document.
    await kv.put(
      `policy|v1|${PROJECT}|latest`,
      JSON.stringify({ schema: 1, policyVersion: "v5", docHash: "deadbeef", document: customPolicy() }),
    );
    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("d1");
    expect(resolved.policy.version).toBe("v5");
  });

  it("ignores a stale KV snapshot when canonical D1 head changed", async () => {
    const { kv, d1, policies } = loaderHarness();
    const v5 = customPolicy();
    await seedAcceptedPolicy(d1, v5, "v5");

    const first = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(first.source).toBe("d1");
    await first.snapshotWrite;

    const v6 = customPolicy() as Record<string, unknown>;
    v6.version = "v6";
    (v6 as { promptVersion: string }).promptVersion = "prompt-6";
    await seedAcceptedPolicy(d1, v6, "v6");
    const row = d1.policies.get(`${PROJECT}:v6`);
    if (row !== undefined) {
      row.accepted_at = 1_700_000_000_100;
      row.created_at = 1_700_000_000_100;
    }

    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("d1");
    expect(resolved.policy.version).toBe("v6");
  });

  it("ignores a structurally invalid KV snapshot (schema mismatch)", async () => {
    const { kv, d1, policies } = loaderHarness();
    await seedAcceptedPolicy(d1, customPolicy(), "v5");
    await kv.put(
      `policy|v1|${PROJECT}|latest`,
      JSON.stringify({ schema: 99, policyVersion: "v5", docHash: "x", document: customPolicy() }),
    );
    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("d1");
  });

  it("degrades safely when both KV and D1 fail", async () => {
    const kv = new FakeKV();
    const failing = {
      findAcceptedPolicy: async () => {
        throw new Error("d1 down");
      },
    };
    const resolved = await resolvePolicy({
      kv: kv as unknown as KVNamespace,
      policies: failing,
      projectId: PROJECT,
    });
    expect(resolved.source).toBe("default");
    expect(resolved.authorityHealthy).toBe(false);
  });

  it("documents are canonically hashed: key order cannot forge a hash", async () => {
    const a = { z: 1, a: { y: 2, b: 3 } };
    const b = { a: { b: 3, y: 2 }, z: 1 };
    const hash = async (value: unknown): Promise<string> => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(value)));
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    expect(await hash(a)).toBe(await hash(b));
    const c = { z: 1, a: { y: 2, b: 4 } };
    expect(await hash(a)).not.toBe(await hash(c));
  });
});
