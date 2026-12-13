import { describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "../../src/routing/policy";
import { DISABLED_ADAPTIVE_CONFIG } from "../../src/adaptive/types";
import { claimAdaptiveRun, evaluateEvidence, loadEvidenceForRun } from "../../src/adaptive/training";
import type { AdaptiveStoreInterface } from "../../src/adaptive/store";

const nowMs = 1_800_000_000_000;
const config = { ...DISABLED_ADAPTIVE_CONFIG, enabled: true };
const promotion = (alias: string) => ({ alias, state: "accepted" });

function storeFixture() {
  const store = {
    findRun: vi.fn().mockResolvedValue(null),
    getConfig: vi.fn().mockResolvedValue({ config }),
    acceptedPolicyHead: vi.fn().mockResolvedValue({
      version: "v1", docHash: "a".repeat(64), documentText: JSON.stringify(DEFAULT_POLICY),
    }),
    listPromotions: vi.fn().mockResolvedValue([promotion("gpt-6.2-astra")]),
    listPoolPromotions: vi.fn().mockResolvedValue([
      promotion("glm-5.3-flash"), promotion("gpt-6.2-astra"),
    ]),
    projectAllowlist: vi.fn().mockResolvedValue(new Set(["glm-5.3", "glm-5.3-flash", "gpt-6.2-astra"])),
    claimRun: vi.fn().mockResolvedValue(true),
    loadAdaptiveEvidence: vi.fn().mockResolvedValue([]),
    loadExperimentEvidence: vi.fn().mockResolvedValue([]),
  };
  return { store, typedStore: store as unknown as AdaptiveStoreInterface };
}

describe("named-pool offline training boundaries", () => {
  it("claims with only same-pool promotions and catalog/allowlist aliases", async () => {
    const { store, typedStore } = storeFixture();
    const claim = await claimAdaptiveRun({
      store: typedStore, derivationKey: "test", projectId: "p", runId: "arun-glm",
      source: "admin", pool: "glm", nowMs,
    });
    expect(claim).toMatchObject({
      status: "claimed", pool: "glm", promotedAliases: ["glm-5.3-flash"],
      allowlist: ["glm-5.3", "glm-5.3-flash"],
    });
    expect(store.listPromotions).not.toHaveBeenCalled();
    expect(store.listPoolPromotions).toHaveBeenCalledWith("p", "glm", 100, 0);
    expect(store.claimRun).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p", pool: "glm" }), expect.anything(),
    );
    const claimCall = store.claimRun.mock.calls[0] as unknown[] | undefined;
    const claimedRow = claimCall?.[0] as { configSnapshotText: string } | undefined;
    expect(JSON.parse(claimedRow?.configSnapshotText ?? "{}")).toMatchObject({ pool: "glm" });
  });

  it("rejects a cross-pool replay before reading config or evidence", async () => {
    const { store, typedStore } = storeFixture();
    store.findRun.mockResolvedValue({ pool: "openai" });
    const claim = await claimAdaptiveRun({
      store: typedStore, derivationKey: "test", projectId: "p", runId: "arun-shared",
      source: "admin", pool: "glm", nowMs,
    });
    expect(claim).toMatchObject({ status: "disabled", pool: "glm" });
    expect(store.getConfig).not.toHaveBeenCalled();
    expect(store.claimRun).not.toHaveBeenCalled();
  });

  it("rejects a named run whose snapshot lacks its pool binding", async () => {
    const { store, typedStore } = storeFixture();
    store.findRun.mockResolvedValue({ pool: "glm", configSnapshotText: JSON.stringify({ schema: 1 }) });
    const claim = await claimAdaptiveRun({
      store: typedStore, derivationKey: "test", projectId: "p", runId: "arun-unbound",
      source: "admin", pool: "glm", nowMs,
    });
    expect(claim.status).toBe("no_policy");
    expect(store.getConfig).not.toHaveBeenCalled();
  });

  it("passes the persisted pool to both readers and drops out-of-pool aliases", async () => {
    const { store, typedStore } = storeFixture();
    const claim = await claimAdaptiveRun({
      store: typedStore, derivationKey: "test", projectId: "p", runId: "arun-glm-evidence",
      source: "admin", pool: "glm", nowMs,
    });
    const row = (alias: string) => ({
      requestId: alias, segmentKey: null, alias, isBaseline: true, success: true,
      durationMs: 1, totalMicrousd: 1, reward: 1, split: "holdout",
    });
    store.loadAdaptiveEvidence.mockResolvedValue([row("glm-5.3"), row("gpt-6.2-astra")]);
    store.loadExperimentEvidence.mockResolvedValue([row("glm-5.3-flash")]);
    const loaded = await loadEvidenceForRun({
      store: typedStore, derivationKey: "test", projectId: "p", runId: "arun-glm-evidence",
      source: "admin", pool: "all", nowMs,
    }, claim);
    expect(store.loadAdaptiveEvidence).toHaveBeenCalledWith(
      "test", "p", config.holdoutBps, claim.windowStart, claim.windowEnd, "glm",
    );
    expect(store.loadExperimentEvidence).toHaveBeenCalledWith(
      "test", "p", config.holdoutBps, claim.windowEnd, expect.any(Number), "glm",
    );
    expect(loaded.samples.map((sample) => sample.alias)).toEqual(["glm-5.3", "glm-5.3-flash"]);
  });

  it("does not count a foreign alias as the named pool's safe holdout arm", async () => {
    const { typedStore } = storeFixture();
    const claim = await claimAdaptiveRun({
      store: typedStore, derivationKey: "test", projectId: "p", runId: "arun-glm-holdout",
      source: "admin", pool: "glm", nowMs,
    });
    const row = (alias: string) => ({
      requestId: alias, segmentKey: null, alias, isBaseline: true, success: true,
      durationMs: 1, totalMicrousd: 1, reward: 1, split: "holdout" as const,
    });
    expect(evaluateEvidence([row("glm-5.3"), row("gpt-6.2-astra")], claim).gate.staticArm?.n).toBe(1);
  });
});
