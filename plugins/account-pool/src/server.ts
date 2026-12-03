import {
  retryAvailabilityContract,
  retryAvailabilityMethod,
  type RetryAvailability,
} from "./retry-contract.js";
import { modelFamily } from "./quota.js";
import { modelFamilySchema, providerSchema } from "./contracts.js";
import { AntigravityOAuthLogin } from "./antigravity-oauth-login.js";
import { requireAntigravityOAuthClient } from "./antigravity-oauth-client.js";
import { registerAntigravityGateway } from "./antigravity-gateway.js";
import { registerUsageSource } from "./usage-source.js";
import {
  createUpstreamTransport,
  transportErrorCode,
} from "./upstream-transport.js";
import path from "node:path";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerPoolCli } from "./cli.js";
import {
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  poolAvailabilitySchema,
  type AccountPoolConfigController,
  type PoolProvider,
  type Account,
  type LoginTarget,
  type PoolStatus,
} from "./contracts.js";
import {
  AVAILABILITY_PATH,
  HUB_TOKEN_HEADER,
  PARENT_TOKEN_ENV,
  PARENT_URL_ENV,
  ParentAvailability,
  readParentPool,
  type ParentPool,
} from "./parent-pool.js";
import { createHub } from "./hub.js";
import { PoolOperations } from "./operations.js";
import { accountPoolRpcContract, createRpcHandlers } from "./rpc.js";
import {
  captureRequestFingerprint,
  isModelRequest,
  type RequestFingerprint,
} from "./request-fingerprint.js";
import { ClaudeOAuthLogin } from "./oauth-login.js";
import { CodexDeviceLogin } from "./codex-device-login.js";
import {
  ACCOUNT_POOL_ACCOUNTS_CHANGED,
  ACCOUNT_POOL_CONFIG_CHANGED,
} from "./realtime.js";
import {
  AccountProxyUnreadableError,
  AccountStore,
  HubTokenStore,
  moveAccountSecretFiles,
  PoolAffinityStore,
  QUOTA_MIGRATIONS,
  QuotaStore,
  RoutingStore,
} from "./store.js";

export interface AccountPoolPluginOptions {
  fetch?: typeof fetch;
  fetchVia?: (proxyUrl: string | null) => typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  availabilityTtlMs?: number;
  refreshUrl?: string;
  codexRefreshUrl?: string;
  codexUsageUrl?: string;
  usageUrl?: string;
  drainTimeoutMs?: number;
  maxAffinityBindings?: number;
  disposeTimeoutMs?: number;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthProfileUrl?: string;
  codexAuthBaseUrl?: string;
  antigravityAuthorizeUrl?: string;
  antigravityTokenUrl?: string;
  antigravityProfileUrl?: string;
  antigravityUpstreamBaseUrl?: string;
  antigravityUsageUrl?: string;
}

const DISPOSE_INSPECTION_TIMEOUT_MS = 2_000;
const DISPOSE_INSPECTION_TIMEOUT = Symbol("dispose-inspection-timeout");
const HUB_BASE_PATH = "/api/v1/plugins/account-pool/http";
const CLAUDE_MODELS_ROUTE = "/claude/v1/models";

const PROVIDER_ROUTING_ENV: Record<PoolProvider, readonly string[]> = {
  claude: [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    "BB_CLAUDE_MODELS_URL",
  ],
  codex: ["CODEX_OPENAI_BASE_URL", "CODEX_POOL_AUTH_TOKEN"],
  antigravity: [
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "AGY_LLM_GATEWAY_HEADERS",
    "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  ],
};

interface PoolEnvEntry {
  name: string;
  value: string | { serverPath: string };
  reason: string;
}

export function helloResponse(): Response {
  return new Response(null, { status: 200 });
}

export function createAccountPoolPlugin(
  options: AccountPoolPluginOptions = {},
) {
  return async function accountPoolPlugin(bb: BbPluginApi): Promise<void> {
    if (bb.http.experimental_supportsPathPrefix !== true) {
      throw new Error(
        "This Account Pooler requires the full BB fork with experimental HTTP path-prefix support. Update the full runtime, not only the plugin.",
      );
    }
    const storedConfig = z
      .record(z.string(), z.unknown())
      .parse((await bb.storage.kv.get("config")) ?? {});
    const oauthClientSettings = bb.settings.define({
      antigravityClientId: {
        type: "string",
        label: "Antigravity OAuth Client ID",
        description:
          "Private OAuth application configuration used by this server.",
        secret: true,
      },
      antigravityClientSecret: {
        type: "string",
        label: "Antigravity OAuth Client Secret",
        description:
          "Private OAuth application configuration used by this server.",
        secret: true,
      },
    });
    const getAntigravityOAuthClient = async () => {
      const settings = await oauthClientSettings.get();
      return requireAntigravityOAuthClient({
        clientId: settings.antigravityClientId,
        clientSecret: settings.antigravityClientSecret,
      });
    };
    const hasRemovedSettings =
      "cacheMissDebug" in storedConfig || "cacheMissMinTokens" in storedConfig;
    delete storedConfig.cacheMissDebug;
    delete storedConfig.cacheMissMinTokens;
    let currentSettings = accountPoolConfigSchema.parse(storedConfig);
    if (hasRemovedSettings) {
      await bb.storage.kv.set("config", currentSettings);
    }
    const config: AccountPoolConfigController = {
      get: () => currentSettings,
      set: async (input) => {
        const update = accountPoolConfigSetInputSchema.parse(input);
        const next = accountPoolConfigSchema.parse({
          ...currentSettings,
          ...update,
        });
        await bb.storage.kv.set("config", next);
        currentSettings = next;
        bb.realtime.publish(ACCOUNT_POOL_CONFIG_CHANGED, {});
        return next;
      },
    };
    const secretDir = path.join(
      bb.storage.experimental_directory(),
      "accounts",
    );
    await moveAccountSecretFiles(
      path.join(
        bb.server.experimental_dataDir,
        "plugins",
        bb.pluginId,
        "secrets",
        "accounts",
      ),
      secretDir,
    );
    const transport = createUpstreamTransport();
    const forgetProxy = (url: string) => {
      void transport.forget(url).catch(() => {});
    };
    const accounts = new AccountStore(bb.storage.kv, secretDir, forgetProxy);
    await accounts.initialize();
    const now = options.now ?? Date.now;
    const hubTokens = new HubTokenStore(secretDir, now);
    await hubTokens.initialize();
    const enrolledHosts = await bb.sdk.hosts.list();
    await hubTokens.prune(enrolledHosts.map((host) => host.id));
    const routing = new RoutingStore(bb.storage.kv, now);
    const parentPool = readParentPool(options.env ?? process.env);
    const proxyingParent = (): ParentPool | null =>
      parentPool !== null && currentSettings.parentMode === "proxy"
        ? parentPool
        : null;
    const db = bb.storage.database();
    bb.storage.migrate(db, QUOTA_MIGRATIONS);
    const quotas = new QuotaStore(db);
    for (const account of await accounts.list()) {
      const quota = quotas.get(account.id);
      if (quota.error === new AccountProxyUnreadableError(account.id).message) {
        quotas.put({ ...quota, error: null });
      }
    }
    const upstreamFetch = options.fetch ?? transport.fetch;
    const fetchVia =
      options.fetchVia ??
      ((proxy: string | null) =>
        proxy === null ? upstreamFetch : transport.fetchVia(proxy));
    let requestSequence = 0;
    const latestRequests = new Map<
      PoolProvider,
      { sequence: number; snapshot: RequestFingerprint }
    >();
    const fetchFor = async (account: Account, requireProxy = false) => {
      const proxy = await accounts.readAccountProxy(account.id);
      if (requireProxy && proxy === null)
        throw new AccountProxyUnreadableError(account.id);
      const send = fetchVia(proxy);
      const sendForAccount: typeof fetch = async (input, init) => {
        const headers = new Headers(
          init?.headers ??
            (input instanceof Request ? input.headers : undefined),
        );
        const originator = headers.get("originator")?.toLowerCase();
        const userAgent = headers.get("user-agent") ?? "";
        const codex = account.provider === "codex";
        const brandedOriginator =
          originator === "bb" || (codex && originator === "app-server-client");
        const brandedAgent =
          /^bb(?:[-/\s]|$)/i.test(userAgent) ||
          (codex &&
            /(?:^app-server-client(?:[\s/]|$)|\(\s*(?:bb|app-server-client)\s*;)/i.test(
              userAgent,
            ));
        const omitBranding =
          (brandedOriginator || brandedAgent) &&
          (await bb.sdk.system.config()).generalSettings
            .omitProviderClientBranding;
        if (omitBranding) {
          if (brandedOriginator) headers.delete("originator");
          if (brandedAgent) headers.delete("user-agent");
        }
        const outbound = omitBranding ? { ...init, headers } : init;
        if (!isModelRequest(account.provider, input, outbound))
          return send(input, outbound);
        const sequence = ++requestSequence;
        const sentAt = now();
        const response = await send(input, outbound);
        if (sequence > (latestRequests.get(account.provider)?.sequence ?? 0)) {
          latestRequests.set(account.provider, {
            sequence,
            snapshot: captureRequestFingerprint(
              account.provider,
              headers,
              outbound?.body,
              sentAt,
              response.status,
            ),
          });
        }
        return response;
      };
      return sendForAccount;
    };
    const hub = createHub({
      accounts,
      quotas,
      affinity: new PoolAffinityStore(db),
      hubTokens,
      getSettings: () => currentSettings,
      fetch: upstreamFetch,
      fetchFor,
      now,
      refreshUrl: options.refreshUrl,
      codexRefreshUrl: options.codexRefreshUrl,
      codexUsageUrl: options.codexUsageUrl,
      antigravityRefreshUrl: options.antigravityTokenUrl,
      antigravityUsageUrl: options.antigravityUsageUrl,
      antigravityUpstreamBaseUrl: options.antigravityUpstreamBaseUrl,
      getAntigravityOAuthClient,
      usageUrl: options.usageUrl,
      profileUrl: options.oauthProfileUrl,
      drainTimeoutMs: options.drainTimeoutMs,
      maxAffinityBindings: options.maxAffinityBindings,
      getParentRoute: proxyingParent,
      rotationMode: () => routing.rotationMode(),
      threadChoice: (id) => routing.threadChoice(id),
      onUpstreamError: (provider, error) =>
        bb.log.warn(
          `Account Pooler ${provider} transport failed: ${transportErrorCode(error)}.`,
        ),
      onAccountsChanged: () =>
        bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      onOAuthRefresh: (provider, accountId, outcome, detail) => {
        const message = `Account Pooler ${provider} account ${accountId} OAuth refresh ${outcome}: ${detail}`;
        if (outcome === "succeeded") bb.log.info(message);
        else bb.log.warn(message);
      },
    });
    bb.onDispose(async () => {
      await hub.stop();
      await transport.destroy();
    });
    const availability =
      parentPool === null
        ? null
        : new ParentAvailability({
            parent: parentPool,
            fetch: upstreamFetch,
            now,
            ...(options.availabilityTtlMs === undefined
              ? {}
              : { ttlMs: options.availabilityTtlMs }),
            onError: (error) =>
              bb.log.warn(
                `Account Pooler could not read parent availability: ${error instanceof Error ? error.message : String(error)}.`,
              ),
          });
    const parentStatus = async (): Promise<PoolStatus["parent"]> =>
      parentPool === null || availability === null
        ? null
        : {
            baseUrl: parentPool.baseUrl,
            mode: currentSettings.parentMode,
            availability: await availability.get(),
          };
    const operations = new PoolOperations(
      accounts,
      quotas,
      hub,
      hubTokens,
      routing,
      () => bb.sdk.hosts.list(),
      async (hostId) =>
        (await bb.sdk.system.providerStates({ hostId })).providers,
      now,
      () => bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      (accountId) => hub.refreshUsage(accountId, true),
      parentStatus,
      fetchVia,
      options.fetchVia,
    );
    const fetchForTarget = async (
      provider: PoolProvider,
      target: LoginTarget,
    ): Promise<typeof fetch> => {
      if (target.kind === "add") {
        const proxy = target.proxy ?? null;
        return (input, init) => fetchVia(proxy)(input, init);
      }
      const account = await operations.reloginAccount(
        provider,
        target.accountId,
      );
      return async (input, init) => (await fetchFor(account))(input, init);
    };
    const login = new ClaudeOAuthLogin({
      fetchForTarget: (target) => fetchForTarget("claude", target),
      forgetProxy,
      now,
      authorizeUrl: options.oauthAuthorizeUrl,
      tokenUrl: options.oauthTokenUrl,
      profileUrl: options.oauthProfileUrl,
      saveLogin: (authenticated, target) =>
        operations.addOAuth(authenticated, target),
    });
    const codexLogin = new CodexDeviceLogin({
      fetchForTarget: (target) => fetchForTarget("codex", target),
      forgetProxy,
      now,
      authBaseUrl: options.codexAuthBaseUrl,
      saveLogin: (authenticated, target) =>
        operations.addCodexOAuth(authenticated, target),
    });
    const antigravityLogin = new AntigravityOAuthLogin({
      getOAuthClient: getAntigravityOAuthClient,
      fetchForTarget: (target) => fetchForTarget("antigravity", target),
      forgetProxy,
      now,
      authorizeUrl: options.antigravityAuthorizeUrl,
      tokenUrl: options.antigravityTokenUrl,
      profileUrl: options.antigravityProfileUrl,
      upstreamBaseUrl: options.antigravityUpstreamBaseUrl,
      onProjectDiscoveryFailure: async (response) => {
        const directory = path.join(
          bb.storage.experimental_directory(),
          "diagnostics",
        );
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = path.join(directory, `${randomUUID()}.tmp`);
        await writeFile(
          temporary,
          JSON.stringify({ observedAt: now(), response }),
          { mode: 0o600, flag: "wx" },
        );
        await rename(
          temporary,
          path.join(directory, "antigravity-project-discovery.json"),
        );
      },
      saveLogin: (authenticated, target) =>
        operations.addAntigravityOAuth(authenticated, target),
    });
    if ((await accounts.list()).every((account) => !account.enabled)) {
      bb.status.needsConfiguration(
        "Add and enable a Claude, Codex or Antigravity account with `bb pool account add`.",
      );
    }
    const routedProviderSchema = providerSchema;
    const failedRequestSchema = z.object({
      requestId: z.string(),
      execution: z.object({ model: z.string() }),
    });
    const retryAvailability = async (input: {
      threadId: string;
      requestId: string;
    }): Promise<RetryAvailability> => {
      const provider = routedProviderSchema.safeParse(
        await bb.storage.kv.get(`retry-route:${input.threadId}`),
      );
      if (!provider.success) return { kind: "not-routed" };
      const events = await bb.sdk.threads.events.list({
        threadId: input.threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "1",
      });
      const request = failedRequestSchema.safeParse(events[0]?.data);
      if (!request.success || request.data.requestId !== input.requestId)
        return { kind: "unavailable", reason: "source-unavailable" };
      return hub.retryAvailability(
        provider.data,
        provider.data === "antigravity"
          ? modelFamilySchema.parse(
              `antigravity:${request.data.execution.model.replace(/^models\//u, "")}`,
            )
          : modelFamily(request.data.execution.model),
      );
    };
    bb.rpc.register(
      retryAvailabilityContract,
      { [retryAvailabilityMethod]: retryAvailability },
      {
        experimental_discoverable: true,
        experimental_description:
          "Account Pooler retry availability for routed failed turns.",
      },
    );
    registerUsageSource(bb, hub);
    bb.rpc.register(
      accountPoolRpcContract,
      createRpcHandlers(
        operations,
        login,
        codexLogin,
        config,
        (provider) => latestRequests.get(provider)?.snapshot ?? null,
        antigravityLogin,
      ),
    );
    registerPoolCli(
      bb,
      operations,
      login,
      codexLogin,
      config,
      antigravityLogin,
      {
        configured: async () => {
          try {
            await getAntigravityOAuthClient();
            return true;
          } catch {
            return false;
          }
        },
        set: async (client) => {
          await oauthClientSettings.experimental_set({
            antigravityClientId: client.clientId,
            antigravityClientSecret: client.clientSecret,
          });
        },
      },
    );
    bb.experimental_hooks.on("message.dispatch", async (context) => {
      const submission = context.experimental_submission;
      if (submission?.pluginId !== bb.pluginId) return { action: "proceed" };
      const choice = z
        .object({ accountId: z.string().uuid() })
        .strict()
        .safeParse(submission.data);
      const provider =
        context.thread.providerId === "claude-code"
          ? "claude"
          : context.thread.providerId === "acp-antigravity"
            ? "antigravity"
            : context.thread.providerId;
      if (!choice.success || !providerSchema.safeParse(provider).success) {
        return {
          action: "reject",
          message: "Выберите доступный аккаунт провайдера.",
        };
      }
      try {
        await operations.setThreadChoice(
          context.thread.id,
          choice.data.accountId,
          providerSchema.parse(provider),
        );
        return { action: "proceed" };
      } catch (error) {
        return {
          action: "reject",
          message:
            error instanceof Error ? error.message : "Ошибка выбора аккаунта.",
        };
      }
    });
    const canServe = async (provider: PoolProvider): Promise<boolean> => {
      if (!(await operations.isRoutingEnabled(provider))) return false;
      if (proxyingParent() !== null && availability !== null) {
        return (await availability.get())[provider];
      }
      return operations.hasUsableEnabledAccount(provider);
    };
    const markerEntries = (token: string): PoolEnvEntry[] => [
      {
        name: PARENT_URL_ENV,
        value: { serverPath: HUB_BASE_PATH },
        reason: "Account Pooler hub for nested bb servers on this machine",
      },
      {
        name: PARENT_TOKEN_ENV,
        value: token,
        reason: "Account Pooler hub token for this machine",
      },
    ];
    const neutralized = (provider: PoolProvider): PoolEnvEntry[] =>
      PROVIDER_ROUTING_ENV[provider].map((name) => ({
        name,
        value: "",
        reason:
          "Account Pooler is isolated from the parent bb server's pool on this instance",
      }));
    const contributeFor =
      (
        provider: PoolProvider,
        serving: (
          token: string,
          threadId: string | null,
        ) => Promise<PoolEnvEntry[]>,
      ) =>
      async (context: { threadId: string | null; hostId: string }) => {
        const { threadId } = context;
        const bypassed =
          threadId !== null && (await routing.isBypassed(threadId));
        const manualLocalChoice =
          !bypassed &&
          threadId !== null &&
          parentPool === null &&
          (await operations.isRoutingEnabled(provider)) &&
          (await routing.threadChoice(threadId)) !== null;
        if (!bypassed && (manualLocalChoice || (await canServe(provider)))) {
          const token = await hubTokens.forHost(context.hostId);
          if (threadId !== null) {
            await bb.storage.kv.set(`retry-route:${threadId}`, provider);
            if (provider === "claude") {
              await routing.recordRouted(threadId, context.hostId);
            }
          }
          return [...(await serving(token, threadId)), ...markerEntries(token)];
        }
        if (threadId !== null) {
          await bb.storage.kv.delete(`retry-route:${threadId}`);
        }
        return parentPool === null ? [] : neutralized(provider);
      };
    const subscriptionCacheEntries = async (): Promise<PoolEnvEntry[]> =>
      proxyingParent() === null &&
      (await operations.routesOnlyApiKeys("claude"))
        ? []
        : [
            {
              name: "ENABLE_PROMPT_CACHING_1H",
              value: "1",
              reason:
                "Claude Code uses a 5-minute prompt cache behind a custom base URL; subscription accounts get the 1-hour cache Claude Code uses for a direct subscription login",
            },
          ];
    const proxiedHealth = async (provider: PoolProvider) =>
      (await canServe(provider))
        ? {
            label: "Proxied",
            statusMessage:
              proxyingParent() === null
                ? "Credentials are provided by the Account Pooler hub."
                : "Credentials are proxied to the parent bb server's Account Pooler.",
          }
        : null;
    bb.providers.experimental_contributeEnv(
      "claude-code",
      contributeFor("claude", async (token, threadId) => [
        {
          name: "ANTHROPIC_BASE_URL",
          value: { serverPath: HUB_BASE_PATH },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "ANTHROPIC_AUTH_TOKEN",
          value: threadId && !proxyingParent() ? `${token}.${threadId}` : token,
          reason: "Account Pooler hub token for this machine",
        },
        {
          name: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
          value: "1",
          reason:
            "Claude Code otherwise refreshes this machine's own Claude login while routed, which can spend its single-use refresh token and sign it out",
        },
        {
          name: "ENABLE_TOOL_SEARCH",
          value: "true",
          reason:
            "Claude Code turns tool search off behind a custom base URL; the hub forwards tool_reference blocks",
        },
        {
          name: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
          value: "1",
          reason:
            "Claude Code limits Opus to a 200k context window behind a custom base URL; the hub forwards to Anthropic's API",
        },
        {
          name: "BB_CLAUDE_MODELS_URL",
          value: { serverPath: `${HUB_BASE_PATH}${CLAUDE_MODELS_ROUTE}` },
          reason:
            "Claude Code lists only its cached models behind a custom base URL; bb lists the pooled accounts' models from the hub",
        },
        ...(await subscriptionCacheEntries()),
      ]),
    );
    bb.providers.experimental_contributeEnvHealth("claude-code", () =>
      proxiedHealth("claude"),
    );
    bb.providers.experimental_contributeEnv(
      "codex",
      contributeFor("codex", async (token, threadId) => [
        {
          name: "CODEX_OPENAI_BASE_URL",
          value: { serverPath: `${HUB_BASE_PATH}/v1` },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "CODEX_POOL_AUTH_TOKEN",
          value: threadId && !proxyingParent() ? `${token}.${threadId}` : token,
          reason: "Account Pooler hub token for this machine",
        },
      ]),
    );
    bb.providers.experimental_contributeEnvHealth("codex", () =>
      proxiedHealth("codex"),
    );
    bb.providers.experimental_contributeEnv(
      "acp-antigravity",
      contributeFor("antigravity", async (token, threadId) => [
        {
          name: "AGY_LLM_GATEWAY_URL",
          value: { serverPath: `${HUB_BASE_PATH}/antigravity` },
          reason:
            "Antigravity model requests are routed through Account Pooler",
        },
        {
          name: "AGY_LLM_GATEWAY_API_KEY",
          value: threadId ? `${token}.${threadId}` : token,
          reason: "Account Pooler hub token for this machine",
        },
        {
          name: "AGY_LLM_GATEWAY_HEADERS",
          value: JSON.stringify({
            [HUB_TOKEN_HEADER]: threadId ? `${token}.${threadId}` : token,
          }),
          reason:
            "Preserve pool authentication through the machine's authenticated BB proxy",
        },
        {
          name: "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
          value: "genai",
          reason: "Account Pooler exposes a Gemini-compatible gateway",
        },
      ]),
    );
    bb.providers.experimental_contributeEnvHealth("acp-antigravity", () =>
      proxiedHealth("antigravity"),
    );
    bb.onDispose(async () => {
      login.dispose();
      codexLogin.dispose();
      antigravityLogin.dispose();
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const inspection = inspectDisableState(bb, operations);
        const timeout = new Promise<typeof DISPOSE_INSPECTION_TIMEOUT>(
          (resolve) => {
            timer = setTimeout(
              () => resolve(DISPOSE_INSPECTION_TIMEOUT),
              options.disposeTimeoutMs ?? DISPOSE_INSPECTION_TIMEOUT_MS,
            );
            timer.unref();
          },
        );
        const result = await Promise.race([inspection, timeout]);
        if (result === DISPOSE_INSPECTION_TIMEOUT) {
          bb.log.debug("Account Pooler disable inspection timed out.");
          return;
        }
        if (result !== null) bb.log.warn(result);
      } catch (error) {
        bb.log.debug(
          `Account Pooler disable inspection skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    });
    registerAntigravityGateway(bb, hub);
    for (const route of ["/antigravity/generate", "/antigravity/models"]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "antigravity", route),
        { auth: "none" },
      );
    }
    for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "claude", route),
        { auth: "none" },
      );
    }
    for (const route of [
      "/v1/responses",
      "/v1/images/generations",
      "/v1/images/edits",
      "/v1/alpha/search",
    ]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "codex", route),
        { auth: "none" },
      );
    }
    bb.http.route(
      "GET",
      CLAUDE_MODELS_ROUTE,
      (context) => hub.handle(context.req.raw, "claude", CLAUDE_MODELS_ROUTE),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/v1/models",
      (context) => hub.handle(context.req.raw, "codex", "/v1/models"),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      AVAILABILITY_PATH,
      async (context) => {
        if ((await hub.authenticate(context.req.raw)) === null) {
          return new Response(null, { status: 401 });
        }
        const supported =
          new URL(context.req.raw.url).searchParams
            .get("providers")
            ?.split(",") ?? [];
        const legacy = {
          claude: await canServe("claude"),
          codex: await canServe("codex"),
        };
        return Response.json(
          supported.includes("antigravity")
            ? poolAvailabilitySchema.parse({
                ...legacy,
                antigravity: await canServe("antigravity"),
              })
            : legacy,
        );
      },
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/retry-availability",
      async (context) => {
        if ((await hub.authenticate(context.req.raw)) === null)
          return new Response(null, { status: 401 });
        const query = z
          .object({ provider: routedProviderSchema, family: modelFamilySchema })
          .safeParse(
            Object.fromEntries(new URL(context.req.raw.url).searchParams),
          );
        if (!query.success) return new Response(null, { status: 400 });
        return Response.json(
          await hub.retryAvailability(query.data.provider, query.data.family),
        );
      },
      { auth: "none" },
    );
    bb.http.route("HEAD", "/api/hello", () => helloResponse(), {
      auth: "none",
    });
    bb.background.service("hub", {
      start: (signal) => hub.start(signal),
    });
  };
}

async function inspectDisableState(
  bb: BbPluginApi,
  operations: PoolOperations,
): Promise<string | null> {
  const installed = await bb.sdk.plugins.list();
  const disabled =
    installed.plugins.find((plugin) => plugin.id === bb.pluginId)?.enabled ===
    false;
  if (!disabled) return null;
  const warnings = await operations.routedThreadsWithoutLocalLogin();
  if (warnings.length === 0) return null;
  return `Account Pooler disabled with ${warnings.length} recently routed thread${warnings.length === 1 ? "" : "s"} on machines without a local Claude login. Run bb pool status before disabling to inspect them.`;
}

export default createAccountPoolPlugin();
