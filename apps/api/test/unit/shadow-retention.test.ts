import { describe, expect, it } from "vitest";
import { encryptShadowCapture, decryptShadowCapture } from "../../src/shadow/capture";
import { runShadowRetention } from "../../src/shadow/retention";
import type {
  ExpiredCapture,
  ShadowConsumerProject,
  ShadowEvaluationRow,
  ShadowEvaluationWrite,
  ShadowStore,
} from "../../src/shadow/store";
import type { ShadowQueueMessage } from "../../src/shadow/types";
import { makeEnv } from "../helpers";

class RetentionStore implements ShadowStore {
  expired: ExpiredCapture[] = [];
  cleared: string[] = [];
  abandoned = 2;

  async getProject(): Promise<ShadowConsumerProject | null> { return null; }
  async recordSkip(_message: ShadowQueueMessage): Promise<void> {}
  async claim(): Promise<boolean> { return false; }
  async reserveDaily(): Promise<boolean> { return false; }
  async finish(_state: "completed" | "failed", _evaluation: ShadowEvaluationWrite): Promise<void> {}
  async attachCapture(): Promise<void> {}
  async listEvaluations(): Promise<ShadowEvaluationRow[]> { return []; }
  async expiredCaptures(): Promise<ExpiredCapture[]> { return [...this.expired]; }
  async clearCapture(jobId: string): Promise<void> { this.cleared.push(jobId); }
  async markAbandoned(): Promise<number> { return this.abandoned; }
}

describe("shadow encryption and retention", () => {
  it("uses randomized authenticated encryption and rejects a wrong key", async () => {
    const payload = {
      schema: 1 as const,
      request: { model: "glm-5.3", messages: [{ role: "user" as const, content: "secret" }] },
      shadow_completion: "completion-secret",
    };
    const a = await encryptShadowCapture("correct-key", payload);
    const b = await encryptShadowCapture("correct-key", payload);
    if (a === null || b === null) throw new Error("encryption failed");
    expect(a).not.toEqual(b);
    expect(new TextDecoder().decode(a)).not.toContain("secret");
    expect(await decryptShadowCapture("wrong-key", a)).toBeNull();
    expect(await decryptShadowCapture("correct-key", a)).toEqual(payload);
  });

  it("deletes expired opaque R2 objects, clears references, and marks stale claims", async () => {
    const h = makeEnv();
    const store = new RetentionStore();
    const key = "shadow/v1/0123456789abcdef0123456789abcdef0123456789abcdef.bin";
    await h.r2.put(key, "ciphertext");
    store.expired = [{ jobId: "job-1", r2Key: key }];
    const result = await runShadowRetention(h.env, 1_700_000_000_000, store);
    expect(result).toEqual({ deletedCaptures: 1, abandonedClaims: 2 });
    expect(h.r2.objects.has(key)).toBe(false);
    expect(store.cleared).toEqual(["job-1"]);
  });
});
