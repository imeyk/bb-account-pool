import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAntigravityAdapter,
  antigravityQuotaFromUsage,
  antigravityQuotaFromSummary,
} from "./antigravity-adapter.js";
import {
  accountPoolConfigSchema,
  accountSchema,
  type AccountQuota,
} from "./contracts.js";
import {
  OAuthRefreshError,
  TransientOAuthRefreshError,
} from "./provider-adapter.js";
import { AccountStore, QuotaStore, QUOTA_MIGRATIONS } from "./store.js";
import { ANTIGRAVITY_USER_AGENT } from "./antigravity-protocol.js";
import {
  ANTIGRAVITY_QUOTA_TTL_MS,
  isQuotaExhausted,
  blockingResetAt,
  isPastThreshold,
} from "./quota.js";

const account = accountSchema.parse({
  id: "11111111-1111-4111-8111-111111111111",
  provider: "antigravity",
  kind: "oauth",
  label: "test",
  email: "test@example.com",
  googleAccountId: "google-subject",
  antigravityProjectId: "actual-project",
  subscriptionType: null,
  rateLimitTier: null,
  enabled: true,
  priority: 1,
  createdAt: 1000,
});
const secret = {
  kind: "oauth" as const,
  accessToken: "synthetic-access",
  refreshToken: "synthetic-refresh",
  expiresAt: 1000,
};
const settings = accountPoolConfigSchema.parse({});
const adapter = createAntigravityAdapter();
const oauthClient = {
  clientId: "synthetic-client-id",
  clientSecret: "synthetic-client-secret",
};
const refreshAdapter = createAntigravityAdapter({
  getOAuthClient: async () => oauthClient,
});
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function stores() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "antigravity-adapter-"));
  const host = createFakePluginHost({ pluginId: "account-pool", dataDir: dir });
  const database = host.bb.storage.database();
  host.bb.storage.migrate(database, QUOTA_MIGRATIONS);
  const accounts = new AccountStore(
    host.bb.storage.kv,
    path.join(dir, "secrets"),
  );
  await accounts.initialize();
  const saved = await accounts.add({ ...account }, secret);
  cleanups.push(async () => {
    database.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return {
    accounts,
    quotas: new QuotaStore(database),
    account: saved,
    secret,
    now: () => 10_000,
    forceRefresh: true,
  };
}

describe("Antigravity native subscription boundary", () => {
  it("reads authoritative weekly and five-hour buckets including a full unused quota", async () => {
    const context = await stores();
    const payload = {
      groups: [
        {
          buckets: [
            {
              bucketId: "gemini-weekly",
              window: "weekly",
              remainingFraction: 0.95995,
              resetTime: "2026-12-10T11:41:32Z",
            },
            {
              bucketId: "gemini-5h",
              window: "5h",
              remainingFraction: 0.87282,
              resetTime: "2026-12-03T16:41:32Z",
            },
          ],
        },
        {
          buckets: [
            { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
            { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
          ],
        },
      ],
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(String(url)).toBe(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      );
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(JSON.parse(String(init?.body))).toEqual({
        project: "actual-project",
      });
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer synthetic-access",
      );
      return Response.json(payload);
    });
    expect(
      await adapter.refreshUsage({
        ...context,
        freshSecret: async () => secret,
        fetch,
      }),
    ).toEqual({ kind: "done" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const result = context.quotas.get(context.account.id);
    expect(
      result.familyWeekly["antigravity:quota:gemini-5h"]?.utilization,
    ).toBeCloseTo(0.12718);
    expect(
      result.familyWeekly["antigravity:quota:gemini-weekly"]?.utilization,
    ).toBeCloseTo(0.04005);
    expect(result.familyWeekly["antigravity:quota:3p-weekly"]).toMatchObject({
      utilization: 0,
      resetAt: null,
      observedAt: 10000,
      source: "usage",
    });
    expect(result.familyWeekly["antigravity:quota:3p-5h"]?.utilization).toBe(0);
  });

  it("ignores malformed buckets individually and clears omitted summary observations", async () => {
    const context = await stores();
    const previous = antigravityQuotaFromSummary(
      {
        groups: [
          {
            buckets: [
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                remainingFraction: 0,
              },
            ],
          },
        ],
      },
      context.quotas.get(context.account.id),
      1000,
    )!;
    expect(isQuotaExhausted(previous, "antigravity:gemini-4-neon", 1001)).toBe(
      true,
    );
    const next = antigravityQuotaFromSummary(
      {
        groups: [
          null,
          {
            buckets: [
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                remainingFraction: 2,
              },
              { bucketId: "gemini-5h", window: "5h" },
              { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
              { bucketId: "unsupported", window: "5h", remainingFraction: 0 },
            ],
          },
        ],
      },
      previous,
      2000,
    )!;
    expect(next.familyWeekly["antigravity:quota:gemini-weekly"]).toBeNull();
    expect(next.familyWeekly["antigravity:quota:gemini-5h"]).toBeUndefined();
    expect(Object.keys(next.familyWeekly)).not.toContain(
      "antigravity:quota:unsupported",
    );
    expect(isQuotaExhausted(next, "antigravity:gemini-4-neon", 2001)).toBe(
      false,
    );
    expect(antigravityQuotaFromSummary({ groups: [] }, next, 3000)).toBeNull();
    expect(
      antigravityQuotaFromSummary(
        {
          groups: [
            {
              buckets: [
                { bucketId: "3p-weekly", window: "5h", remainingFraction: 0 },
              ],
            },
          ],
        },
        next,
        3000,
      ),
    ).toBeNull();
  });

  it("checks both group windows without blocking unrelated models or enforcing stale observations", async () => {
    const context = await stores();
    const observed = antigravityQuotaFromSummary(
      {
        groups: [
          {
            buckets: [
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                remainingFraction: 0,
                resetTime: "2026-12-10T00:00:00Z",
              },
              {
                bucketId: "gemini-5h",
                window: "5h",
                resetTime: "2026-12-04T00:00:00Z",
              },
              { bucketId: "3p-5h", window: "5h", remainingFraction: 0.01 },
            ],
          },
        ],
      },
      context.quotas.get(context.account.id),
      1000,
    )!;
    expect(isQuotaExhausted(observed, "antigravity:gemini-4-neon", 1001)).toBe(
      true,
    );
    expect(blockingResetAt(observed, "antigravity:gemini-4-neon", 1001)).toBe(
      Date.parse("2026-12-10T00:00:00Z"),
    );
    expect(
      isQuotaExhausted(observed, "antigravity:claude-opus-5-5", 1001),
    ).toBe(false);
    expect(isPastThreshold(observed, "antigravity:gpt-5", 0.98, 1001)).toBe(
      true,
    );
    expect(isQuotaExhausted(observed, "antigravity:unknown-model", 1001)).toBe(
      false,
    );
    expect(
      isQuotaExhausted(
        observed,
        "antigravity:gemini-4-neon",
        1000 + ANTIGRAVITY_QUOTA_TTL_MS,
      ),
    ).toBe(false);
  });

  it("falls back to measured model quotas when the summary endpoint is unsupported", async () => {
    const context = await stores();
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).endsWith(":retrieveUserQuotaSummary")
        ? new Response(null, { status: 404 })
        : Response.json({
            models: { "gemini-pro": { quotaInfo: { remainingFraction: 0.4 } } },
          }),
    );
    expect(
      await adapter.refreshUsage({
        ...context,
        freshSecret: async () => secret,
        fetch,
      }),
    ).toEqual({ kind: "done" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]![0])).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    );
    expect(
      context.quotas.get(context.account.id).familyWeekly[
        "antigravity:gemini-pro"
      ]?.utilization,
    ).toBe(0.6);
  });

  it("does not issue fallback requests after quota rate limiting", async () => {
    const context = await stores();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(null, { status: 429, headers: { "retry-after": "5" } }),
    );
    expect(
      await adapter.refreshUsage({
        ...context,
        freshSecret: async () => secret,
        fetch,
      }),
    ).toEqual({ kind: "failed", retryAt: 15000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not enforce missing model observations from an older catalog indefinitely", async () => {
    const context = await stores();
    const initial = antigravityQuotaFromUsage(
      { models: { first: { quotaInfo: { remainingFraction: 0 } } } },
      context.quotas.get(context.account.id),
      10000,
    )!;
    expect(isQuotaExhausted(initial, "antigravity:first", 10001)).toBe(true);
    expect(
      isQuotaExhausted(
        initial,
        "antigravity:first",
        10000 + ANTIGRAVITY_QUOTA_TTL_MS,
      ),
    ).toBe(false);
    const next = antigravityQuotaFromUsage(
      {
        models: {
          first: {},
          second: { quotaInfo: { remainingFraction: 0.5 } },
          unverifiedFull: { quotaInfo: { remainingFraction: 1 } },
        },
      },
      initial,
      20000,
    )!;
    expect(next.familyWeekly["antigravity:first"]).toBeNull();
    expect(next.familyWeekly["antigravity:unverifiedFull"]).toBeUndefined();
    expect(isQuotaExhausted(next, "antigravity:first", 20000)).toBe(false);
    context.quotas.put(initial);
    const result = await adapter.refreshUsage({
      ...context,
      freshSecret: async () => secret,
      fetch: async () =>
        Response.json({
          models: { first: { quotaInfo: { remainingFraction: 1 } } },
        }),
    });
    expect(result.kind).toBe("failed");
    expect(
      context.quotas.get(context.account.id).familyWeekly["antigravity:first"],
    ).toBeNull();
  });
  it("preserves parts, tools and signatures while binding the selected account project", () => {
    const request = {
      contents: [
        {
          role: "model",
          parts: [
            {
              thought: true,
              text: "thinking",
              thoughtSignature: "opaque/signature==",
            },
            {
              functionCall: { name: "tool", args: { a: 1 } },
              thoughtSignature: "tool-signature",
            },
          ],
        },
      ],
      tools: [{ functionDeclarations: [{ name: "tool" }] }],
      generationConfig: { thinkingConfig: { includeThoughts: true } },
    };
    const parsed = adapter.parseRequest(
      encode({
        model: "gemini-variant-high",
        request,
        project: "foreign-project",
      }),
      new Headers({ "x-bb-antigravity-session": "thread-123" }),
    );
    expect(parsed.family).toBe("antigravity:gemini-variant-high");
    expect(parsed.affinityId).toBe("thread-123");
    const body = JSON.parse(
      new TextDecoder().decode(parsed.forAccount(account)),
    );
    expect(body).toMatchObject({
      model: "gemini-variant-high",
      request,
      project: "actual-project",
      userAgent: "antigravity",
      requestType: "agent",
    });
    expect(body.requestId).toMatch(/^agent\//u);
    expect(() =>
      parsed.forAccount({ ...account, antigravityProjectId: undefined }),
    ).toThrow("project");
    expect(() => parsed.forAccount({ ...account, provider: "codex" })).toThrow(
      "OAuth",
    );
  });

  it("accepts only an empty catalog or a valid generation envelope", () => {
    const parsed = adapter.parseRequest(encode({}), new Headers());
    expect(parsed.family).toBe("other");
    expect(
      JSON.parse(new TextDecoder().decode(parsed.forAccount(account))),
    ).toEqual({ project: "actual-project" });
    for (const payload of [
      [],
      null,
      { model: "x" },
      { model: "x", request: [] },
      { model: "x?path", request: {} },
      { project: "foreign" },
    ]) {
      expect(() =>
        adapter.parseRequest(encode(payload), new Headers()),
      ).toThrow();
    }
  });

  it.each([
    ["/antigravity/generate", "/v1internal:streamGenerateContent?alt=sse"],
    ["/antigravity/generate?stream=false", "/v1internal:generateContent"],
    [
      "/antigravity/generate?stream=true",
      "/v1internal:streamGenerateContent?alt=sse",
    ],
    ["/antigravity/models", "/v1internal:fetchAvailableModels"],
    [
      "/api/v1/plugins/account-pool/http/antigravity/models",
      "/v1internal:fetchAvailableModels",
    ],
  ])("maps fixed route %s", (route, upstream) => {
    expect(
      adapter.upstreamUrl(new Request(`https://pool.invalid${route}`), settings)
        .href,
    ).toBe(`https://daily-cloudcode-pa.googleapis.com${upstream}`);
  });

  it.each([
    "/antigravity/anything",
    "/antigravity/generate?url=https://evil.invalid",
    "/antigravity/models?stream=false",
    "/antigravity/generate?stream=foo",
    "/antigravity/generate?stream=false&stream=true",
  ])("rejects route %s", (route) => {
    expect(() =>
      adapter.upstreamUrl(
        new Request(`https://pool.invalid${route}`),
        settings,
      ),
    ).toThrow();
  });

  it("never forwards pool, provider or native fingerprint headers", () => {
    const headers = adapter.requestHeaders(
      new Headers({
        authorization: "Bearer pool-token",
        "x-api-key": "key",
        "chatgpt-account-id": "foreign",
        "x-goog-user-project": "foreign",
        "x-goog-ext-123-bin": "opaque",
        "x-bb-antigravity-session": "thread",
        "user-agent": "fingerprint",
        accept: "text/event-stream",
      }),
      account,
      secret,
    );
    expect(Object.fromEntries(headers)).toEqual({
      authorization: "Bearer synthetic-access",
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": ANTIGRAVITY_USER_AGENT,
    });
    expect(() =>
      adapter.requestHeaders(new Headers(), account, {
        kind: "api-key",
        apiKey: "synthetic",
      }),
    ).toThrow("OAuth");
  });
});

describe("Antigravity OAuth and quotas", () => {
  it("scopes native session identity by account and trusted conversation", () => {
    const body = encode({
      model: "gemini-high",
      request: { sessionId: "untrusted" },
    });
    const headers = new Headers({ "x-bb-antigravity-session": "thread-1" });
    const read = (owner = account, inbound = headers) =>
      JSON.parse(
        new TextDecoder().decode(
          adapter.parseRequest(body, inbound).forAccount(owner),
        ),
      ).request.sessionId;
    expect(read()).toMatch(/^\d+$/u);
    expect(read()).toBe(read());
    expect(
      read({ ...account, id: "22222222-2222-4222-8222-222222222222" }),
    ).not.toBe(read());
    expect(
      read(account, new Headers({ "x-bb-antigravity-session": "thread-2" })),
    ).not.toBe(read());
  });

  it("bounds hanging refresh and usage fetches even when fetch ignores abort", async () => {
    const context = await stores();
    const realTimeout = globalThis.setTimeout;
    const timer = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((callback: () => void) =>
        realTimeout(callback, 10)) as typeof setTimeout);
    try {
      const hanging: typeof fetch = async () => new Promise<Response>(() => {});
      const refresh = refreshAdapter.refreshSecret({
        ...context,
        fetch: hanging,
      });
      const rejected = expect(refresh).rejects.toBeInstanceOf(
        TransientOAuthRefreshError,
      );
      await rejected;
      const usage = adapter.refreshUsage({
        ...context,
        freshSecret: async () => secret,
        fetch: hanging,
      });
      expect(await usage).toEqual({ kind: "failed", retryAt: null });
    } finally {
      timer.mockRestore();
    }
  });

  it("rejects oversized and hanging token response bodies", async () => {
    const context = await stores();
    await expect(
      refreshAdapter.refreshSecret({
        ...context,
        fetch: async () => new Response("x".repeat(1_048_577)),
      }),
    ).rejects.toBeInstanceOf(TransientOAuthRefreshError);
    const realTimeout = globalThis.setTimeout;
    const timer = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((callback: () => void) =>
        realTimeout(callback, 10)) as typeof setTimeout);
    try {
      const cancelled = vi.fn();
      const pending = refreshAdapter.refreshSecret({
        ...context,
        fetch: async () =>
          new Response(new ReadableStream({ cancel: cancelled })),
      });
      const rejected = expect(pending).rejects.toBeInstanceOf(
        TransientOAuthRefreshError,
      );
      await rejected;
      expect(cancelled).toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });
  it("refreshes using form encoding and persists the rotated token", async () => {
    const context = await stores();
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.headers).toMatchObject({
        "content-type": "application/x-www-form-urlencoded",
      });
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("refresh_token")).toBe(secret.refreshToken);
      expect(form.get("client_id")).toBe(oauthClient.clientId);
      expect(form.get("client_secret")).toBe(oauthClient.clientSecret);
      return Response.json({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
      });
    });
    const result = await refreshAdapter.refreshSecret({
      ...context,
      fetch: fetcher,
    });
    expect(result).toEqual({
      refreshed: true,
      secret: {
        ...secret,
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresAt: 3_610_000,
      },
    });
    expect(await context.accounts.readSecret(context.account.id)).toEqual(
      result.secret,
    );
  });

  it.each([
    ["missing", adapter],
    [
      "invalid",
      createAntigravityAdapter({
        getOAuthClient: async () => ({ ...oauthClient, clientId: "" }),
      }),
    ],
    [
      "rejected",
      createAntigravityAdapter({
        getOAuthClient: async () => {
          throw new Error(oauthClient.clientSecret);
        },
      }),
    ],
  ] as const)(
    "treats %s OAuth configuration as a transient refresh failure",
    async (_configuration, adapter) => {
      const context = await stores();
      const fetcher = vi.fn<typeof fetch>();
      const pending = adapter.refreshSecret({ ...context, fetch: fetcher });
      await expect(pending).rejects.toBeInstanceOf(TransientOAuthRefreshError);
      await expect(pending).rejects.toThrow(
        "Antigravity OAuth client is not configured. Run bb pool antigravity-client set --credentials-stdin.",
      );
      expect(fetcher).not.toHaveBeenCalled();
      expect(await context.accounts.readSecret(context.account.id)).toEqual(
        secret,
      );
    },
  );

  it("does not require OAuth configuration when the access token is still fresh", async () => {
    const context = await stores();
    const freshSecret = { ...secret, expiresAt: context.now() + 3_600_000 };
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      adapter.refreshSecret({
        ...context,
        secret: freshSecret,
        forceRefresh: false,
        fetch: fetcher,
      }),
    ).resolves.toEqual({ refreshed: false, secret: freshSecret });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([400, 401, 429, 500])(
    "classifies refresh failure %s without exposing bodies",
    async (status) => {
      const context = await stores();
      const pending = refreshAdapter.refreshSecret({
        ...context,
        fetch: async () =>
          new Response("secret upstream body", {
            status,
            headers: { "retry-after": "2" },
          }),
      });
      await expect(pending).rejects.toBeInstanceOf(
        status < 429 ? OAuthRefreshError : TransientOAuthRefreshError,
      );
      await expect(pending).rejects.not.toThrow("secret upstream body");
      expect(await context.accounts.readSecret(context.account.id)).toEqual(
        secret,
      );
    },
  );

  it("rejects malformed refresh success and transport errors as transient", async () => {
    const context = await stores();
    await expect(
      refreshAdapter.refreshSecret({
        ...context,
        fetch: async () => Response.json({ access_token: "leak" }),
      }),
    ).rejects.toBeInstanceOf(TransientOAuthRefreshError);
    await expect(
      refreshAdapter.refreshSecret({
        ...context,
        fetch: async () => {
          throw new Error("private-proxy-url");
        },
      }),
    ).rejects.toThrow("network error");
    await expect(
      adapter.refreshSecret({
        ...context,
        secret: { kind: "api-key", apiKey: "synthetic" },
        fetch,
      }),
    ).rejects.toThrow("OAuth");
  });

  it("keeps exact per-model observations and only observed reset times", async () => {
    const context = await stores();
    const previous: AccountQuota = context.quotas.get(context.account.id);
    const payload = {
      models: {
        "gemini-high": {
          quotaInfo: {
            remainingFraction: 0.25,
            resetTime: "2026-12-04T00:00:00Z",
          },
        },
        "gemini-low": { quotaInfo: { remainingFraction: 1 } },
        "no-observation": {},
      },
    };
    const quota = antigravityQuotaFromUsage(payload, previous, 1000);
    expect(quota?.familyWeekly["antigravity:gemini-high"]).toMatchObject({
      utilization: 0.75,
      resetAt: Date.parse("2026-12-04T00:00:00Z"),
      observedAt: 1000,
    });
    expect(quota?.familyWeekly["antigravity:gemini-low"]).toBeUndefined();
    expect(quota?.limitWindows).toEqual([]);
    expect(
      antigravityQuotaFromUsage(
        { models: { invalid: { quotaInfo: { remainingFraction: 2 } } } },
        previous,
        1000,
      ),
    ).toBeNull();
    expect(
      antigravityQuotaFromUsage({ quotaSummary: {} }, previous, 1000),
    ).toBeNull();
    const result = await adapter.refreshUsage({
      ...context,
      freshSecret: async () => secret,
      fetch: async (_url, init) => {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          project: "actual-project",
        });
        return Response.json(payload);
      },
    });
    expect(result).toEqual({ kind: "done" });
    expect(
      context.quotas.get(context.account.id).familyWeekly[
        "antigravity:gemini-high"
      ]?.utilization,
    ).toBe(0.75);
  });

  it("recognizes proto3 exhausted buckets but refuses uncorroborated all-full availability", async () => {
    const context = await stores();
    const previous = context.quotas.get(context.account.id);
    const observed = antigravityQuotaFromUsage(
      {
        models: {
          exhausted: { quotaInfo: { resetTime: "2026-12-04T00:00:00Z" } },
          absent: { quotaInfo: {} },
        },
      },
      previous,
      1000,
    );
    expect(observed?.familyWeekly["antigravity:exhausted"]?.utilization).toBe(
      1,
    );
    expect(observed?.familyWeekly["antigravity:absent"]).toBeUndefined();
    expect(
      antigravityQuotaFromUsage(
        {
          models: {
            available: {
              quotaInfo: {
                remainingFraction: 1,
                resetTime: "2026-12-04T00:00:00Z",
              },
            },
          },
        },
        previous,
        1000,
      ),
    ).toBeNull();
    expect(
      antigravityQuotaFromUsage(
        { models: { absent: { quotaInfo: {} } } },
        previous,
        1000,
      ),
    ).toBeNull();
    expect(
      antigravityQuotaFromUsage(
        { models: { invalid: { quotaInfo: { resetTime: "not-a-date" } } } },
        previous,
        1000,
      ),
    ).toBeNull();
  });
});
