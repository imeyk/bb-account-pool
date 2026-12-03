import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountSchema, type LoginTarget } from "./contracts.js";
import {
  AntigravityOAuthLogin,
  type AntigravityOAuthLoginOptions,
} from "./antigravity-oauth-login.js";

const oauthClient = {
  clientId: "synthetic-client-id",
  clientSecret: "synthetic-client-secret",
};

const target: LoginTarget = {
  kind: "add",
  label: null,
  priority: 1,
  proxy: "http://proxy.invalid:8080",
};
const account = accountSchema.parse({
  id: "11111111-1111-4111-8111-111111111111",
  provider: "antigravity",
  kind: "oauth",
  label: "test",
  email: "test@example.com",
  subscriptionType: null,
  rateLimitTier: null,
  enabled: true,
  priority: 1,
  createdAt: 1000,
});
const sessions: AntigravityOAuthLogin[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
});

function setup(
  project: unknown = {
    cloudaicompanionProject: { id: "actual-project" },
    paidTier: { id: "paid" },
  },
  clientOptions: Pick<AntigravityOAuthLoginOptions, "getOAuthClient"> = {
    getOAuthClient: async () => oauthClient,
  },
) {
  let time = 1000;
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).includes("/token"))
      return Response.json({
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        expires_in: 3600,
      });
    if (String(url).includes("userinfo"))
      return Response.json({
        email: "test@example.com",
        sub: "google-subject",
      });
    return Response.json(project);
  });
  const fetchForTarget = vi.fn(async (_target: LoginTarget) => fetcher);
  const saveLogin = vi.fn(async () => account);
  const forgetProxy = vi.fn();
  const onProjectDiscoveryFailure = vi.fn(async (_response: unknown) => {});
  const login = new AntigravityOAuthLogin({
    ...clientOptions,
    now: () => time,
    fetchForTarget,
    saveLogin,
    forgetProxy,
    onProjectDiscoveryFailure,
  });
  sessions.push(login);
  return {
    login,
    fetcher,
    saveLogin,
    fetchForTarget,
    forgetProxy,
    onProjectDiscoveryFailure,
    advance: (delta: number) => {
      time += delta;
    },
  };
}

function callback(authorizeUrl: string) {
  const authorize = new URL(authorizeUrl);
  const url = new URL(authorize.searchParams.get("redirect_uri")!);
  url.searchParams.set("state", authorize.searchParams.get("state")!);
  url.searchParams.set("code", "synthetic-code");
  return url.toString();
}

describe("Independent Google PKCE login", () => {
  it("uses the account-bound fetch for every request and only hands tokens to saveLogin", async () => {
    const test = setup();
    const start = await test.login.start(target);
    const authorize = new URL(start.authorizeUrl);
    expect(authorize.searchParams.get("client_id")).toBe(oauthClient.clientId);
    expect(start.authorizeUrl).not.toContain(oauthClient.clientSecret);
    expect(test.fetcher).not.toHaveBeenCalled();
    expect(test.fetchForTarget).toHaveBeenCalledWith(target);
    expect(
      await test.login.complete({
        sessionId: start.sessionId,
        pasted: callback(start.authorizeUrl),
      }),
    ).toEqual(account);
    expect(test.fetcher).toHaveBeenCalledTimes(3);
    const init = test.fetcher.mock.calls[0]![1];
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("client_id")).toBe(oauthClient.clientId);
    expect(form.get("client_secret")).toBe(oauthClient.clientSecret);
    expect(
      createHash("sha256")
        .update(form.get("code_verifier")!)
        .digest("base64url"),
    ).toBe(new URL(start.authorizeUrl).searchParams.get("code_challenge"));
    expect(test.saveLogin).toHaveBeenCalledWith(
      {
        email: "test@example.com",
        googleAccountId: "google-subject",
        projectId: "actual-project",
        subscriptionType: "paid",
        accessToken: "synthetic-access",
        refreshToken: "synthetic-refresh",
        expiresAt: 3_601_000,
      },
      target,
    );
    expect(test.forgetProxy).not.toHaveBeenCalled();
    await expect(
      test.login.complete({
        sessionId: start.sessionId,
        pasted: callback(start.authorizeUrl),
      }),
    ).rejects.toThrow("not found");
  });

  it("uses the client captured at startup after the configuration changes", async () => {
    const configured = { ...oauthClient };
    const getOAuthClient = vi.fn(async () => configured);
    const test = setup(undefined, { getOAuthClient });
    const start = await test.login.start(target);
    configured.clientId = "rotated-client-id";
    configured.clientSecret = "rotated-client-secret";
    await test.login.complete({
      sessionId: start.sessionId,
      pasted: callback(start.authorizeUrl),
    });
    const form = new URLSearchParams(
      String(test.fetcher.mock.calls[0]![1]?.body),
    );
    expect(form.get("client_id")).toBe(oauthClient.clientId);
    expect(form.get("client_secret")).toBe(oauthClient.clientSecret);
    expect(getOAuthClient).toHaveBeenCalledTimes(1);
  });

  it.each<Pick<AntigravityOAuthLoginOptions, "getOAuthClient">>([
    {},
    { getOAuthClient: async () => ({ ...oauthClient, clientSecret: " " }) },
    {
      getOAuthClient: async () => {
        throw new Error(oauthClient.clientSecret);
      },
    },
  ])(
    "rejects unavailable OAuth configuration before obtaining the account-bound fetch",
    async (clientOptions) => {
      const test = setup(undefined, clientOptions);
      await expect(test.login.start(target)).rejects.toThrow(
        "Antigravity OAuth client is not configured. Run bb pool antigravity-client set --credentials-stdin.",
      );
      expect(test.fetchForTarget).not.toHaveBeenCalled();
      expect(test.fetcher).not.toHaveBeenCalled();
    },
  );

  it.each([
    "code-only",
    "http://localhost:51121/oauth-callback?code=x",
    "http://localhost:51121/oauth-callback?code=x&state=wrong",
    "https://evil.invalid/?code=x&state=wrong",
  ])("requires full callback and strict state: %s", async (pasted) => {
    const test = setup();
    const start = await test.login.start(target);
    await expect(
      test.login.complete({ sessionId: start.sessionId, pasted }),
    ).rejects.toThrow();
    expect(test.fetcher).not.toHaveBeenCalled();
    expect(test.forgetProxy).toHaveBeenCalledWith(
      target.kind === "add" ? target.proxy : "",
    );
  });

  it("rejects a relogin target before token fetch", async () => {
    const test = setup();
    test.fetchForTarget.mockRejectedValueOnce(new Error("Account removed"));
    await expect(
      test.login.start({ kind: "relogin", accountId: account.id }),
    ).rejects.toThrow("Account removed");
    expect(test.fetcher).not.toHaveBeenCalled();
  });

  it("expires after ten minutes and bounds pending sessions to one", async () => {
    const test = setup();
    const first = await test.login.start(target);
    const second = await test.login.start(target);
    await expect(
      test.login.complete({
        sessionId: first.sessionId,
        pasted: callback(first.authorizeUrl),
      }),
    ).rejects.toThrow("not found");
    test.advance(600_000);
    await expect(
      test.login.complete({
        sessionId: second.sessionId,
        pasted: callback(second.authorizeUrl),
      }),
    ).rejects.toThrow("expired");
    expect(test.fetcher).not.toHaveBeenCalled();
  });

  it("fails when no real project is discovered without onboarding", async () => {
    const test = setup({ allowedTiers: [{ id: "free", isDefault: true }] });
    const start = await test.login.start(target);
    await expect(
      test.login.complete({
        sessionId: start.sessionId,
        pasted: callback(start.authorizeUrl),
      }),
    ).rejects.toThrow(
      "Google did not return a usable existing Antigravity project",
    );
    expect(test.fetcher).toHaveBeenCalledTimes(3);
    expect(test.saveLogin).not.toHaveBeenCalled();
    expect(test.onProjectDiscoveryFailure).toHaveBeenCalledWith({
      allowedTiers: [{ id: "free", isDefault: true }],
    });
  });

  it.each([
    { cloudaicompanionProject: "projects/actual-project" },
    { cloudaicompanion_project: { id: "actual-project" } },
    { projectId: "actual-project", paidTier: {} },
    { project: { id: "projects/actual-project" }, currentTier: {} },
    { cloudaicompanionProject: null, projectId: "actual-project" },
  ])(
    "recognizes existing project formats without onboarding: %j",
    async (response) => {
      const test = setup(response);
      const start = await test.login.start(target);
      await test.login.complete({
        sessionId: start.sessionId,
        pasted: callback(start.authorizeUrl),
      });
      expect(test.saveLogin).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "actual-project" }),
        target,
      );
      expect(test.fetcher).toHaveBeenCalledTimes(3);
      expect(test.onProjectDiscoveryFailure).not.toHaveBeenCalled();
    },
  );

  it.each([
    "outside-of-project",
    "default-cli-project",
    "agy-sobi-project",
    "projects/../other",
    "bad\r\nproject",
  ])("does not save a placeholder or invalid project: %s", async (id) => {
    const response = { cloudaicompanionProject: id };
    const test = setup(response);
    const start = await test.login.start(target);
    await expect(
      test.login.complete({
        sessionId: start.sessionId,
        pasted: callback(start.authorizeUrl),
      }),
    ).rejects.toThrow("Google did not return");
    expect(test.saveLogin).not.toHaveBeenCalled();
    expect(test.onProjectDiscoveryFailure).toHaveBeenCalledWith(response);
  });

  it("hides transport details and upstream error bodies", async () => {
    const test = setup();
    const start = await test.login.start(target);
    test.fetcher.mockResolvedValueOnce(
      new Response("sensitive upstream body", { status: 400 }),
    );
    await expect(
      test.login.complete({
        sessionId: start.sessionId,
        pasted: callback(start.authorizeUrl),
      }),
    ).rejects.toThrow(/^Antigravity token exchange failed\. Start again\.$/u);
    expect(test.saveLogin).not.toHaveBeenCalled();
  });
});
