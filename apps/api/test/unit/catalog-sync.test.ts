import { describe, expect, it } from "vitest";
import { readCatalogStatus, syncCatalogStatus } from "../../src/catalog/sync";
import { makeEnv } from "../helpers";

describe("catalog status sync", () => {
  it("records only compiled aliases and reports drift without changing routing", async () => {
    const h = makeEnv();
    const fetcher: typeof fetch = async () => new Response(JSON.stringify({ data: [
      {
        id: "z-ai/glm-5.3",
        context_length: 900000,
        pricing: { prompt: "0.000002", completion: "0.0000044" },
        supported_parameters: ["tools", "response_format"],
        top_provider: { max_completion_tokens: 100000 },
      },
      { id: "untrusted/new-model", pricing: { prompt: "0" } },
    ] }), { headers: { "content-type": "application/json" } });

    const snapshot = await syncCatalogStatus(h.env, fetcher, 1234);
    expect(snapshot.routingSource).toBe("compiled_allowlist");
    expect(snapshot.entries).toHaveLength(20);
    expect(snapshot.entries.some((entry) => entry.upstreamModel === "untrusted/new-model")).toBe(false);
    expect(snapshot.entries.find((entry) => entry.alias === "glm-5.3")).toMatchObject({
      available: true,
      inputUsdPerMtok: 2,
      outputUsdPerMtok: 4.4,
      pricingChanged: true,
      limitsReduced: true,
      tools: true,
      structuredOutputs: true,
    });
    expect(await readCatalogStatus(h.env)).toEqual(snapshot);
  });

  it("does not replace the last good snapshot on upstream failure", async () => {
    const h = makeEnv();
    await h.kv.put("catalog:openrouter:status:v1", JSON.stringify({
      source: "openrouter", routingSource: "compiled_allowlist", fetchedAt: 1,
      catalogVersion: "catalog-3", entries: [],
    }));
    await expect(syncCatalogStatus(h.env, async () => new Response("no", { status: 503 })))
      .rejects.toThrow("catalog_upstream_503");
    expect((await readCatalogStatus(h.env))?.fetchedAt).toBe(1);
  });
});
