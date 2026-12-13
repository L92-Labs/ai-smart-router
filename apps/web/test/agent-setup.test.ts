import { describe, expect, it } from "vitest";
import { AGENT_CLIENTS, agentPreset, modelForMode } from "../app/lib/agent-setup";

const BASE = "https://router.example/v1";

describe("agent setup presets", () => {
  it("generates every client without embedding a credential", () => {
    for (const client of AGENT_CLIENTS) {
      const preset = agentPreset(client, BASE, "balance");
      expect(preset.content).toContain(BASE);
      expect(preset.content).toContain("SMART_ROUTER_API_KEY");
      expect(preset.content).not.toMatch(/asr_[a-z0-9]+_/i);
    }
  });

  it("maps each posture to a stable auto alias", () => {
    expect(modelForMode("cost")).toBe("auto:cost");
    expect(modelForMode("balance")).toBe("auto:balance");
    expect(modelForMode("intelligence")).toBe("auto:intelligence");
  });

  it("uses the Responses protocol for Codex and OpenAI-compatible packages elsewhere", () => {
    expect(agentPreset("codex", BASE, "balance").content).toContain('wire_api = "responses"');
    expect(agentPreset("opencode", BASE, "balance").content).toContain("@ai-sdk/openai-compatible");
    expect(agentPreset("zed", BASE, "balance").content).toContain('"chat_completions": true');
  });

  it("does not misrepresent Claude Code or Cursor compatibility", () => {
    expect(agentPreset("claude-code", BASE, "balance").support).toBe("blocked");
    expect(agentPreset("claude-code", BASE, "balance").content).toContain("Do not set ANTHROPIC_BASE_URL");
    expect(agentPreset("cursor", BASE, "balance").support).toBe("guided");
    expect(agentPreset("cursor", BASE, "balance").content).toContain("global");
  });
});
