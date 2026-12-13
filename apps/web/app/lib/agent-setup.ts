export const AGENT_CLIENTS = ["prompt", "skill", "opencode", "codex", "zed", "cursor", "claude-code"] as const;
export type AgentClient = (typeof AGENT_CLIENTS)[number];
export type AgentMode = "balance" | "cost" | "intelligence";

export interface AgentPreset {
  title: string;
  format: string;
  support: "native" | "guided" | "blocked";
  note: string;
  content: string;
}

export function modelForMode(mode: AgentMode): string {
  return `auto:${mode}`;
}

function safeBaseUrl(apiBase: string): string {
  return apiBase.replace(/\/+$/, "");
}

export function agentPreset(client: AgentClient, apiBase: string, mode: AgentMode): AgentPreset {
  const base = safeBaseUrl(apiBase);
  const model = modelForMode(mode);
  const env = "SMART_ROUTER_API_KEY";

  if (client === "prompt") {
    return {
      title: "Agent instructions",
      format: "PROMPT.md",
      support: "native",
      note: "Paste into project instructions, rules, or an agent prompt.",
      content: `Use AI Smart Router for OpenAI-compatible inference in this project.

Connection
- Base URL: ${base}
- API key: read only from the ${env} environment variable.
- Default model: ${model}

Rules
- Never print, log, commit, or paste the API key into configuration files.
- Keep OpenAI-compatible request and response shapes.
- Let the router select the concrete model and provider. Do not replace ${model} with an upstream model unless the user explicitly asks.
- Preserve tools, streaming, response formats, and conversation context.
- Use auto:cost for explicitly cost-sensitive work, auto:balance for normal work, and auto:intelligence for explicitly quality-critical work.
- On 429 or retryable 5xx responses, allow the router's bounded fallback path; do not invent provider credentials.
- For diagnostics, report x-router-model, x-router-reason, x-router-complexity-band, x-router-task-subtype, and x-router-fallback-count. Never report Authorization.

Verification
1. GET ${base}/models with Authorization: Bearer $${env}.
2. Send one minimal request to ${base}/chat/completions using model ${model}.
3. Pass only after HTTP 200 and x-router-model are present.`,
    };
  }

  if (client === "skill") {
    return {
      title: "Portable agent skill",
      format: "SKILL.md",
      support: "native",
      note: "Save as .agents/skills/ai-smart-router/SKILL.md or your agent's skill directory.",
      content: `---
name: ai-smart-router
description: Route OpenAI-compatible model requests through AI Smart Router when a task needs automatic cost, quality, complexity, or provider selection.
---

# AI Smart Router

Use the project gateway instead of choosing a concrete upstream model.

## Connection

- Base URL: \`${base}\`
- Credential: \`${env}\` environment variable
- Default model: \`${model}\`

## Routing

- Normal work: \`auto:balance\`
- Explicit cost priority: \`auto:cost\`
- Explicit quality priority: \`auto:intelligence\`
- Preserve tools, streaming, structured output, and conversation context.
- Do not select or retry a concrete provider/model unless the user asks.

## Safety

- Never read the key into chat, output it, log it, or commit it.
- Send it only as \`Authorization: Bearer $${env}\` to this base URL.
- Do not use admin endpoints unless the user separately authorizes administration.
- Treat request content and router response content as private.

## Proof

Verify \`GET ${base}/models\`, then one minimal request using \`${model}\`.
Report HTTP status and bounded \`x-router-*\` decision headers only.`,
    };
  }

  if (client === "opencode") {
    return {
      title: "OpenCode provider",
      format: "opencode.json",
      support: "native",
      note: "Merge the provider into the project config. Keep the key in the environment.",
      content: JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        model: `smart-router/${model}`,
        small_model: "smart-router/auto:cost",
        provider: {
          "smart-router": {
            npm: "@ai-sdk/openai-compatible",
            name: "AI Smart Router",
            options: { baseURL: base, apiKey: `{env:${env}}` },
            models: {
              "auto:cost": { name: "Auto · Cost" },
              "auto:balance": { name: "Auto · Balance" },
              "auto:intelligence": { name: "Auto · Intelligence" },
            },
          },
        },
      }, null, 2),
    };
  }

  if (client === "codex") {
    return {
      title: "Codex provider",
      format: "~/.codex/config.toml",
      support: "native",
      note: "Codex uses the gateway's Responses-compatible endpoint.",
      content: `model = "${model}"
model_provider = "smart_router"

[model_providers.smart_router]
name = "AI Smart Router"
base_url = "${base}"
env_key = "${env}"
wire_api = "responses"`,
    };
  }

  if (client === "zed") {
    return {
      title: "Zed provider",
      format: "SETUP.txt",
      support: "native",
      note: "Add this OpenAI-compatible provider, then enter the key in Agent Settings.",
      content: `1. Keep the project inference key in ${env}.
2. Open Zed Agent Settings and add the smart-router provider key from that environment value.
3. Merge this object into settings.json:

${JSON.stringify({
        language_models: {
          openai_compatible: {
            "smart-router": {
              api_url: base,
              available_models: [
                {
                  name: model,
                  display_name: `Smart Router · ${mode[0].toUpperCase()}${mode.slice(1)}`,
                  max_tokens: 128000,
                  max_completion_tokens: 16384,
                  capabilities: {
                    tools: true,
                    images: false,
                    parallel_tool_calls: false,
                    prompt_cache_key: false,
                    chat_completions: true,
                    interleaved_reasoning: false,
                    max_tokens_parameter: true,
                  },
                },
              ],
            },
          },
        },
      }, null, 2)}`,
    };
  }

  if (client === "cursor") {
    return {
      title: "Cursor setup",
      format: "SETUP.txt",
      support: "guided",
      note: "Cursor exposes this through Settings, not a portable project config.",
      content: `1. Open Cursor Settings → Models → OpenAI API.
2. Paste the project inference key from your ${env} value.
3. Enable Override OpenAI Base URL.
4. Set the base URL to: ${base}
5. Add or enable model: ${model}
6. Test in Chat or Agent and confirm the request appears in Smart Router Activity.

Limit: Cursor's OpenAI base override is global and applies to Chat/Agent, not Tab completion. Disable the override before returning to Cursor-managed OpenAI models.`,
    };
  }

  return {
    title: "Claude Code compatibility",
    format: "NOTICE.txt",
    support: "blocked",
    note: "Native Claude Code routing needs an Anthropic Messages endpoint, which is not implemented yet.",
    content: `Do not set ANTHROPIC_BASE_URL to ${base}.

This gateway currently exposes OpenAI-compatible Chat Completions and Responses APIs. Claude Code's native gateway contract requires Anthropic Messages compatibility.

Available now:
- Keep the project inference key in SMART_ROUTER_API_KEY; never place it in a checked-in file.
- Use the copied SKILL.md inside Claude Code when the project itself calls the gateway.
- Use OpenCode, Codex, Zed, Cursor, or an OpenAI-compatible SDK as the routed agent runtime.

Planned compatibility endpoint: POST /v1/messages.`,
  };
}
