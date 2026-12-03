import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createAccountPoolPlugin } from "./server.js";
import { AccountStore, QuotaStore } from "./store.js";
import {
  geminiModelCatalog,
  unwrapAntigravityStream,
} from "./antigravity-gateway.js";
import { requestFingerprintSchema } from "./request-fingerprint.js";
import { statusSchema } from "./contracts.js";
import { PARENT_TOKEN_ENV, PARENT_URL_ENV } from "./parent-pool.js";
import { readBoundedRequestBody } from "./request-body.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});
const NOW = 1_800_000_000_000;
const MODELS = {
  "gemini-pro": {
    displayName: "Gemini Pro",
    maxTokens: 200000,
    maxOutputTokens: 8192,
    quotaInfo: {
      remainingFraction: 0.7,
      resetTime: new Date(NOW + 3600000).toISOString(),
    },
  },
  "gemini-flash": {
    displayName: "Gemini Flash",
    quotaInfo: { remainingFraction: 0.9 },
  },
};

async function fixture(omit = true) {
  const seen: {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const payload = {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              text: "Reasoning",
              thought: true,
              thoughtSignature: "signature-preserved",
            },
            {
              functionCall: {
                id: "call-1",
                name: "read_file",
                args: { path: "test.txt" },
              },
            },
          ],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { totalTokenCount: 12 },
  };
  const host = createFakePluginHost({
    pluginId: "account-pool",
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      system: {
        config: async () => ({
          generalSettings: { omitProviderClientBranding: omit },
        }),
        providerStates: async () => ({ providers: [] }),
      },
    },
  });
  const fetcher: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = JSON.parse(
      typeof init?.body === "string"
        ? init.body
        : Buffer.from(
            init?.body instanceof ArrayBuffer ? init.body : new ArrayBuffer(0),
          ).toString(),
    );
    seen.push({ url, headers: new Headers(init?.headers), body });
    if (url.includes("fetchAvailableModels"))
      return Response.json({ models: MODELS });
    if (url.includes(":generateContent"))
      return Response.json({ response: payload });
    return new Response(`data: ${JSON.stringify({ response: payload })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  await createAccountPoolPlugin({
    fetch: fetcher,
    now: () => NOW,
    env: {},
    antigravityUpstreamBaseUrl: "https://google-test.invalid",
  })(host.bb);
  const fetchHttp = async (method: string, route: string, init?: RequestInit) =>
    host.harness.behavior.fetchHttp(method, route, init);
  const accounts = new AccountStore(
    host.bb.storage.kv,
    path.join(host.bb.storage.experimental_directory(), "accounts"),
  );
  await accounts.initialize();
  const add = async (label: string) =>
    accounts.add(
      {
        provider: "antigravity",
        kind: "oauth",
        label,
        email: `${label}@example.com`,
        accountUuid: null,
        googleAccountId: label,
        antigravityProjectId: `${label}-project`,
        subscriptionType: "pro",
        rateLimitTier: null,
        enabled: true,
        priority: 100,
      },
      {
        kind: "oauth",
        accessToken: `${label}-google-token`,
        refreshToken: `${label}-refresh`,
        expiresAt: NOW + 7200000,
      },
    );
  const first = await add("first");
  const second = await add("second");
  const service = host.harness.behavior.runService("hub");
  cleanups.push(async () => {
    service.controller.abort();
    await service.done;
    await host.harness.lifecycle.dispose();
  });
  await vi.waitFor(async () => {
    const status = statusSchema.parse(
      await host.harness.behavior.callRpc("status.get", null),
    );
    expect(
      status.accounts.every((account) => account.observedAt !== null),
    ).toBe(true);
  });
  const entries = await host.harness.behavior.resolveProviderEnv(
    "acp-antigravity",
    { threadId: "thread-agy", projectId: "project-one", hostId: "host-one" },
  );
  const token = entries.find(
    (entry) => entry.name === "AGY_LLM_GATEWAY_API_KEY",
  )?.value;
  if (typeof token !== "string")
    throw new Error("Gateway token was not contributed.");
  const generate = (
    model: string,
    method = "streamGenerateContent",
    value: object = {
      contents: [{ role: "user", parts: [{ text: "Read test.txt" }] }],
    },
  ) =>
    fetchHttp("POST", `/antigravity/v1beta/models/${model}:${method}?alt=sse`, {
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "bb/secret",
        originator: "bb",
        "x-goog-ext-525006001-bin": "opaque-bb-fingerprint",
      },
      body: JSON.stringify(value),
    });
  return {
    host,
    seen,
    first,
    second,
    token,
    generate,
    payload,
    entries,
    fetchHttp,
    quotas: new QuotaStore(host.bb.storage.database()),
  };
}

it.each([true, false])(
  "routes native Gemini traffic with per-account credentials and observes final headers (omit=%s)",
  async (omit) => {
    const f = await fixture(omit);
    expect(
      f.entries.find((entry) => entry.name === "AGY_LLM_GATEWAY_URL")?.value,
    ).toEqual({ serverPath: "/api/v1/plugins/account-pool/http/antigravity" });
    expect(
      f.entries.find((entry) => entry.name === "AGY_LLM_GATEWAY_HEADERS")
        ?.value,
    ).toBe(JSON.stringify({ "x-bb-account-pool-token": f.token }));
    const catalog = await f.fetchHttp(
      "GET",
      "/antigravity/v1beta/models?pageSize=1000",
      {
        headers: {
          authorization: "Bearer bb-machine-proxy-auth",
          "x-bb-account-pool-token": f.token,
        },
      },
    );
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      models: [
        { name: "models/gemini-pro", inputTokenLimit: 200000 },
        { name: "models/gemini-flash" },
      ],
    });
    const body = {
      contents: [
        {
          role: "model",
          parts: [
            {
              thoughtSignature: "prior-signature",
              functionCall: { name: "read_file", args: { path: "test.txt" } },
            },
          ],
        },
      ],
    };
    const result = await f.generate(
      "gemini-pro",
      "streamGenerateContent",
      body,
    );
    expect(result.status).toBe(200);
    expect(await result.text()).toContain(
      `data: ${JSON.stringify(f.payload)}\n\n`,
    );
    const outgoing = [...f.seen]
      .reverse()
      .find((entry) => entry.url.includes("streamGenerateContent"));
    expect(outgoing?.body).toMatchObject({
      model: "gemini-pro",
      project: "first-project",
      request: body,
    });
    expect(outgoing?.headers.get("authorization")).toBe(
      "Bearer first-google-token",
    );
    expect(outgoing?.headers.get("originator")).toBeNull();
    expect(outgoing?.headers.get("x-goog-ext-525006001-bin")).toBeNull();
    expect(outgoing?.headers.get("user-agent")).not.toContain("bb");
    const snapshot = requestFingerprintSchema.parse(
      await f.host.harness.behavior.callRpc("request.latest", "antigravity"),
    );
    expect(snapshot.values.model).toBe("gemini-pro");
    expect(JSON.stringify(snapshot)).not.toContain("google-token");
    expect(JSON.stringify(snapshot)).not.toContain("first-project");
  },
);

it("keeps independent model quotas and honors an explicit account choice", async () => {
  const f = await fixture();
  await (await f.generate("gemini-flash")).text();
  const firstQuota = f.quotas.get(f.first.id);
  f.quotas.put({
    ...firstQuota,
    familyWeekly: {
      ...firstQuota.familyWeekly,
      "antigravity:gemini-pro": {
        utilization: 1,
        resetAt: NOW + 600000,
        status: null,
        observedAt: NOW,
        source: "usage",
      },
    },
  });
  const response = await f.generate("gemini-pro");
  await response.text();
  expect(
    [...f.seen]
      .reverse()
      .find((entry) => entry.url.includes("streamGenerateContent"))
      ?.headers.get("authorization"),
  ).toBe("Bearer second-google-token");
  const flash = await f.generate("gemini-flash");
  await flash.text();
  expect(
    [...f.seen]
      .reverse()
      .find((entry) => entry.url.includes("streamGenerateContent"))
      ?.headers.get("authorization"),
  ).toBe("Bearer first-google-token");
  await f.host.harness.behavior.callRpc("thread.choose", {
    threadId: "thread-agy",
    accountId: f.second.id,
  });
  const chosen = await f.generate("gemini-flash", "generateContent");
  expect(await chosen.json()).toEqual(f.payload);
  expect(
    [...f.seen]
      .reverse()
      .find((entry) => entry.url.includes(":generateContent"))
      ?.headers.get("authorization"),
  ).toBe("Bearer second-google-token");
});

it("does not contact upstream for unauthenticated, malformed or unsupported requests", async () => {
  const f = await fixture();
  const before = f.seen.length;
  const unauthorized = await f.fetchHttp(
    "POST",
    "/antigravity/v1beta/models/gemini-pro:streamGenerateContent",
    { body: "{}" },
  );
  expect(unauthorized.status).toBe(401);
  const invalid = await f.fetchHttp(
    "POST",
    "/antigravity/v1beta/models/gemini-pro:streamGenerateContent",
    { headers: { authorization: `Bearer ${f.token}` }, body: "{" },
  );
  expect(invalid.status).toBe(400);
  expect((await f.generate("gemini-pro", "deleteModel")).status).toBe(400);
  expect(f.seen).toHaveLength(before);
  await f.host.harness.behavior.callRpc("bypass.set", {
    threadId: "thread-agy",
    bypassed: true,
  });
  expect(
    await f.host.harness.behavior.resolveProviderEnv("acp-antigravity", {
      threadId: "thread-agy",
      projectId: null,
      hostId: "host-one",
    }),
  ).toEqual([]);
});

it("keeps availability readable by older pools and explicitly advertises Antigravity to new clients", async () => {
  const f = await fixture();
  const headers = { authorization: `Bearer ${f.token}` };
  const legacy = await f.fetchHttp("GET", "/availability", { headers });
  expect(await legacy.json()).toEqual({ claude: false, codex: false });
  const current = await f.fetchHttp(
    "GET",
    "/availability?providers=claude,codex,antigravity",
    { headers },
  );
  expect(await current.json()).toEqual({
    claude: false,
    codex: false,
    antigravity: true,
  });
});

it("keeps nested conversations stable and separates equal thread names on different machines", async () => {
  const parent = await fixture();
  const parentToken = parent.token.split(".")[0]!;
  const forwarded: Headers[] = [];
  const child = createFakePluginHost({
    pluginId: "account-pool",
    sdk: {
      hosts: {
        list: async () => [
          { id: "nested-one", name: "One" },
          { id: "nested-two", name: "Two" },
        ],
      },
      system: {
        config: async () => ({
          generalSettings: { omitProviderClientBranding: true },
        }),
        providerStates: async () => ({ providers: [] }),
      },
    },
  });
  await createAccountPoolPlugin({
    env: {
      [PARENT_URL_ENV]: "http://parent.test",
      [PARENT_TOKEN_ENV]: parentToken,
    },
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      forwarded.push(new Headers(init?.headers));
      return parent.fetchHttp(
        init?.method ?? "GET",
        `${url.pathname}${url.search}`,
        init,
      );
    },
  })(child.bb);
  const service = child.harness.behavior.runService("hub");
  cleanups.push(async () => {
    service.controller.abort();
    await service.done;
    await child.harness.lifecycle.dispose();
  });
  const tokenFor = async (hostId: string) => {
    const entries = await child.harness.behavior.resolveProviderEnv(
      "acp-antigravity",
      { threadId: "equal-private-name", projectId: null, hostId },
    );
    const token = entries.find(
      (entry) => entry.name === "AGY_LLM_GATEWAY_API_KEY",
    )?.value;
    if (typeof token !== "string") throw new Error("Missing nested token.");
    expect(token.endsWith(".equal-private-name")).toBe(true);
    return token;
  };
  const send = async (token: string) => {
    const response = await child.harness.behavior.fetchHttp(
      "POST",
      "/antigravity/v1beta/models/gemini-pro:streamGenerateContent?alt=sse",
      {
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Hi" }] }],
        }),
      },
    );
    expect(response.status).toBe(200);
    await response.text();
    const sent = [...parent.seen]
      .reverse()
      .find((entry) => entry.url.includes("streamGenerateContent"));
    return JSON.stringify(sent?.body.request);
  };
  const firstToken = await tokenFor("nested-one");
  const first = await send(firstToken);
  expect(await send(firstToken)).toBe(first);
  expect(await send(await tokenFor("nested-two"))).not.toBe(first);
  const credentials = forwarded
    .map((headers) => headers.get("x-bb-account-pool-token"))
    .filter((value) => value !== null);
  expect(credentials.length).toBeGreaterThan(1);
  for (const token of credentials) {
    expect(token).not.toContain("equal-private-name");
    expect(token).not.toBe(firstToken);
    expect(token?.startsWith(parentToken)).toBe(true);
  }
});

it("does not advertise private, disabled, malformed or unauthorized catalog entries", () => {
  expect(
    geminiModelCatalog({
      models: {
        allowed: { visibility: "PUBLIC", max_tokens: 123 },
        private: { visibility: "PRIVATE" },
        disabled: { disabled: true },
        denied: { authorized: false },
        "bad model": {},
      },
    }),
  ).toEqual({
    models: [
      {
        name: "models/allowed",
        displayName: "allowed",
        inputTokenLimit: 123,
        supportedGenerationMethods: [
          "generateContent",
          "streamGenerateContent",
        ],
      },
    ],
  });
});

it("preserves split SSE frames, thought signatures and upstream cancellation", async () => {
  const cancel = vi.fn();
  const frame = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "Привет", thoughtSignature: "sig" }] } }] } })}\r\n\r\n`;
  const bytes = new TextEncoder().encode(frame);
  const upstream = new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      },
      cancel,
    }),
    {
      headers: { "content-type": "text/event-stream", "content-length": "999" },
    },
  );
  const output = unwrapAntigravityStream(upstream);
  const reader = output.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain(
    '"text":"Привет","thoughtSignature":"sig"',
  );
  expect(output.headers.get("content-length")).toBeNull();
  await reader.cancel();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});

it("fails a malformed upstream event instead of fabricating a completed answer", async () => {
  const upstream = new Response('data: {"unrecognized":true}\n\n', {
    headers: { "content-type": "text/event-stream" },
  });
  await expect(unwrapAntigravityStream(upstream).text()).rejects.toThrow();
});

it("rejects a JSON error instead of returning an empty successful event stream", async () => {
  const response = unwrapAntigravityStream(
    Response.json({ error: { code: 429, message: "quota" } }),
  );
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    error: { message: expect.stringContaining("non-streaming") },
  });
});

it("does not pin an account while discovering the catalog before the first model request", async () => {
  const f = await fixture();
  const first = f.quotas.get(f.first.id);
  const second = f.quotas.get(f.second.id);
  f.quotas.put({
    ...first,
    familyWeekly: {
      ...first.familyWeekly,
      "antigravity:gemini-pro": {
        utilization: 0.9,
        resetAt: null,
        status: null,
        observedAt: NOW,
        source: "usage",
      },
    },
  });
  f.quotas.put({
    ...second,
    familyWeekly: {
      ...second.familyWeekly,
      "antigravity:gemini-pro": {
        utilization: 0.1,
        resetAt: null,
        status: null,
        observedAt: NOW,
        source: "usage",
      },
    },
  });
  await (
    await f.fetchHttp("GET", "/antigravity/v1beta/models", {
      headers: { authorization: `Bearer ${f.token}` },
    })
  ).text();
  await (await f.generate("gemini-pro")).text();
  expect(
    [...f.seen]
      .reverse()
      .find((entry) => entry.url.includes("streamGenerateContent"))
      ?.headers.get("authorization"),
  ).toBe("Bearer second-google-token");
});

it("enforces the body limit on parent-facing routes before buffering or forwarding", async () => {
  const f = await fixture();
  const before = f.seen.length;
  const response = await f.fetchHttp("POST", "/antigravity/generate", {
    headers: {
      authorization: `Bearer ${f.token}`,
      "content-length": String(8 * 1024 * 1024 + 1),
    },
    body: "{}",
  });
  expect(response.status).toBe(413);
  expect(f.seen).toHaveLength(before);
  const cancelled = vi.fn();
  const input = {
    method: "POST",
    duplex: "half",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(5));
        controller.enqueue(new Uint8Array(5));
      },
      cancel: cancelled,
    }),
  };
  await expect(
    readBoundedRequestBody(new Request("http://test.invalid", input), 8),
  ).rejects.toBeInstanceOf(RangeError);
  expect(cancelled).toHaveBeenCalledOnce();
});
