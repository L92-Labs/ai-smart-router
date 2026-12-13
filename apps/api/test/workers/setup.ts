import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { network } from "./network";

const TEST_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

function mockedGateway(gatewayId: string): AiGateway {
  return {
    patchLog: async () => undefined,
    getLog: async () => {
      throw new Error("not implemented in gateway network mock");
    },
    getUrl: async (provider?: string) =>
      `https://gateway.ai.cloudflare.com/v1/${TEST_ACCOUNT_ID}/${gatewayId}/${provider ?? ""}`,
    run: async (data, options) => {
      if (Array.isArray(data)) throw new Error("fallback arrays are not used by router tests");
      const headers = new Headers();
      for (const [name, value] of Object.entries(data.headers)) {
        if (typeof value === "string") headers.set(name, value);
        else if (typeof value === "number" || typeof value === "boolean") {
          headers.set(name, value.toString());
        } else if (value !== undefined) {
          headers.set(name, JSON.stringify(value));
        }
      }
      return fetch(
        `https://gateway.ai.cloudflare.com/v1/${TEST_ACCOUNT_ID}/${gatewayId}/${data.provider}/${data.endpoint}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(data.query),
          signal: options?.signal,
        },
      );
    },
  };
}

beforeAll(() => {
  network.enable();
  // Binding calls bypass ordinary fetch interception in production. Replace
  // only the host method inside workerd so MSW remains the no-paid-call wall.
  vi.spyOn(env.AI, "gateway").mockImplementation(mockedGateway);
});
afterEach(() => network.resetHandlers());
afterAll(() => {
  vi.restoreAllMocks();
  network.disable();
});
