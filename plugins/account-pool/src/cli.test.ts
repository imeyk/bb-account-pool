import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { accountSchema, loginStartSchema } from "./contracts.js";
import { createAccountPoolPlugin } from "./server.js";

it("adds and reauthenticates Antigravity through the provider-aware CLI", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-account-pool-cli-"));
  const host = createFakePluginHost({
    pluginId: "account-pool",
    dataDir,
    sdk: {
      hosts: { list: async () => [] },
      system: { config: async () => ({ generalSettings: {} }) },
      plugins: { list: async () => [{ id: "account-pool", enabled: true }] },
    },
  });
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/token") {
      return Response.json({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/profile") {
      return Response.json({
        email: "fixture@example.com",
        sub: "fixture-google-id",
      });
    }
    if (url.pathname === "/v1internal:loadCodeAssist") {
      return Response.json({ cloudaicompanionProject: "fixture-project" });
    }
    return Response.json({});
  });
  try {
    await createAccountPoolPlugin({
      fetch: fetcher,
      env: {},
      antigravityAuthorizeUrl: "https://login.invalid/authorize",
      antigravityTokenUrl: "https://login.invalid/token",
      antigravityProfileUrl: "https://login.invalid/profile",
      antigravityUpstreamBaseUrl: "https://upstream.invalid",
    })(host.bb);
    const { runCli } = host.harness.behavior;
    const add = ["account", "add", "--provider", "antigravity", "--login"];
    expect(
      JSON.parse((await runCli(["antigravity-client", "--json"])).stdout),
    ).toEqual({ configured: false });
    const missingClient = await runCli(add);
    expect(missingClient.exitCode).toBe(1);
    expect(missingClient.stderr).toContain(
      "antigravity-client set --credentials-stdin",
    );
    expect(fetcher).not.toHaveBeenCalled();
    const invalidClient = await runCli([
      "antigravity-client",
      "set",
      "--credentials",
      '{"clientSecret":"invalid-fixture',
    ]);
    expect(invalidClient.exitCode).toBe(1);
    expect(invalidClient.stderr).not.toContain("invalid-fixture");
    const configured = await runCli([
      "antigravity-client",
      "set",
      "--credentials",
      JSON.stringify({
        clientId: "fixture-client",
        clientSecret: "fixture-client-secret",
      }),
      "--json",
    ]);
    expect(configured.exitCode).toBe(0);
    expect(JSON.parse(configured.stdout)).toEqual({ configured: true });
    expect(configured.stdout + configured.stderr).not.toContain(
      "fixture-client",
    );
    expect(
      JSON.parse((await runCli(["antigravity-client", "--json"])).stdout),
    ).toEqual({ configured: true });
    const startText = await runCli(add);
    expect(startText.exitCode).toBe(0);
    expect(startText.stdout).toMatch(
      /bb pool account login-complete --provider antigravity --session [\w-]+ --code-stdin/,
    );
    expect(startText.stdout).toContain("localhost");

    const start = async (command = add) => {
      const result = await runCli([...command, "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      const { sessionId, authorizeUrl } = loginStartSchema.parse(
        JSON.parse(result.stdout).login,
      );
      const authorize = new URL(authorizeUrl);
      expect(authorize.searchParams.get("client_id")).toBe("fixture-client");
      const redirect = new URL(authorize.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "fixture-code");
      redirect.searchParams.set("state", authorize.searchParams.get("state")!);
      return { sessionId, redirect };
    };
    const complete = (sessionId: string, value: string) =>
      runCli([
        "account",
        "login-complete",
        "--provider",
        "antigravity",
        "--session",
        sessionId,
        "--code",
        value,
        "--json",
      ]);

    const bare = await start();
    const rejectedCode = await complete(bare.sessionId, "fixture-code");
    expect(rejectedCode.exitCode).not.toBe(0);
    expect(rejectedCode.stderr + rejectedCode.stdout).toContain(
      "full Antigravity callback URL",
    );
    expect(rejectedCode.stderr + rejectedCode.stdout).not.toContain(
      "fixture-code",
    );
    const wrongState = await start();
    wrongState.redirect.searchParams.set("state", "unrelated-state");
    const rejectedState = await complete(
      wrongState.sessionId,
      wrongState.redirect.toString(),
    );
    expect(rejectedState.exitCode).not.toBe(0);
    expect(rejectedState.stderr + rejectedState.stdout).toContain(
      "OAuth state mismatch",
    );
    expect(fetcher).not.toHaveBeenCalled();

    const login = await start();
    const result = await complete(login.sessionId, login.redirect.toString());
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/fixture-(?:code|access|refresh)/);
    const account = accountSchema.parse(JSON.parse(result.stdout).account);
    expect(account).toMatchObject({
      provider: "antigravity",
      email: "fixture@example.com",
    });

    const relogin = await runCli(["account", "login", account.id]);
    expect(relogin.exitCode).toBe(0);
    expect(relogin.stdout).toMatch(
      /login-complete --provider antigravity --session [\w-]+ --code-stdin/,
    );
    const renewal = await start(["account", "login", account.id]);
    const renewed = await complete(
      renewal.sessionId,
      renewal.redirect.toString(),
    );
    expect(renewed.exitCode, renewed.stderr).toBe(0);
    expect(JSON.parse(renewed.stdout).account).toMatchObject({
      id: account.id,
      provider: "antigravity",
    });
    const reordered = await runCli([
      "account",
      "reorder",
      "antigravity",
      account.id,
    ]);
    expect(reordered.exitCode, reordered.stderr).toBe(0);
    const disabled = await runCli([
      "routing",
      "antigravity",
      "--off",
      "--json",
    ]);
    expect(JSON.parse(disabled.stdout)).toMatchObject({
      provider: "antigravity",
      enabled: false,
    });
    const key = await runCli([
      "account",
      "add",
      "--provider",
      "antigravity",
      "--api-key",
      "fixture-key",
    ]);
    expect(key.exitCode).not.toBe(0);
    expect(key.stderr).toContain(
      "Anthropic API keys require --provider claude",
    );
    for (const [command, enabled] of [
      ["disable", false],
      ["enable", true],
    ] as const) {
      const changed = await runCli(["account", command, account.id, "--json"]);
      expect(changed.exitCode, changed.stderr).toBe(0);
      const listed = await runCli(["account", "list", "--json"]);
      expect(JSON.parse(listed.stdout).accounts).toEqual([
        expect.objectContaining({ id: account.id, enabled }),
      ]);
    }
    const logout = await runCli(["account", "logout", account.id, "--json"]);
    expect(logout.exitCode, logout.stderr).toBe(0);
    const afterLogout = await runCli(["account", "list", "--json"]);
    expect(JSON.parse(afterLogout.stdout).accounts).toEqual([]);
  } finally {
    await host.harness.lifecycle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
