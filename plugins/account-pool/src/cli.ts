import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { setTimeout as wait } from "node:timers/promises";
import {
  accountAddInputSchema,
  accountIdInputSchema,
  accountPriorityInputSchema,
  accountReorderInputSchema,
  accountSetProxyInputSchema,
  accountPoolConfigSetInputSchema,
  bypassInputSchema,
  codexLoginPollInputSchema,
  loginCompleteInputSchema,
  loginTargetSchema,
  parentModeSchema,
  proxyCheckInputSchema,
  rotationModeSchema,
  tokenRotateInputSchema,
  routingSetInputSchema,
  type AccountPoolConfig,
  type AccountPoolConfigController,
  type AccountPoolConfigSetInput,
  type AccountSummary,
  type FamilyQuota,
  type LimitWindow,
  type LoginTarget,
  type PoolProvider,
  type PoolStatus,
  type PoolStatusReport,
} from "./contracts.js";
import type { PoolOperations } from "./operations.js";
import type { ClaudeOAuthLogin } from "./oauth-login.js";
import type { CodexDeviceLogin } from "./codex-device-login.js";
import type { AntigravityOAuthLogin } from "./antigravity-oauth-login.js";
import {
  requireAntigravityOAuthClient,
  type AntigravityOAuthClient,
} from "./antigravity-oauth-client.js";

const DESCRIPTION = [
  "New automatic conversations prefer the lowest known weekly usage by default. Use bb pool rotation to show or change this choice.",
  "switchThreshold is a preference, not a cutoff: new conversations go to accounts below it first, existing conversations keep their account past it, and accounts at or above it keep serving until the provider refuses them. Status shows exhausted only for an account the provider refused.",
  "When this bb server runs inside another bb server's thread, parent proxy routes its pooled traffic through that parent; isolate neutralises the inherited routing.",
  "Reorder includes every account for the provider and changes the next failover sequence; existing conversations stay pinned.",
].join("\n");

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const PROXY_OPTION = {
  type: "string",
  stdin: true,
  description:
    "Account proxy URL (http://, https:// or socks5://). Use --proxy-stdin. Unsafe: exposes the proxy URL in process arguments, shell history, and agent transcripts when passed as an argument",
} as const;

const PROVIDER_OPTION = {
  type: "enum",
  values: ["claude", "codex", "antigravity"],
  required: true,
  aliases: ["vendor"],
  description: "Provider this account belongs to",
} as const;

const SESSION_OPTION = {
  type: "string",
  required: true,
  placeholder: "id",
  aliases: ["session-id", "sessionId"],
  description:
    "Session ID printed by `bb pool account add --login` or `bb pool account login`",
} as const;

const ACCOUNT_ID_POSITIONAL = {
  name: "id",
  description: "Account UUID from `bb pool account list`",
  required: true,
} as const;

function formatReset(value: number | null): string {
  return value === null ? "-" : new Date(value).toISOString();
}

function formatUtilization(value: number | null): string {
  return value === null ? "-" : `${Math.round(value * 100)}%`;
}

function familyLabel(family: string): string {
  const prefix = "antigravity:";
  return family.startsWith(prefix)
    ? family.slice(prefix.length)
    : family.charAt(0).toUpperCase() + family.slice(1);
}

function formatWindowLabel(window: LimitWindow): string {
  if (window.windowMinutes === null) return window.slot;
  if (window.windowMinutes % 1_440 === 0)
    return `${window.windowMinutes / 1_440}d`;
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60}h`;
  return `${window.windowMinutes}m`;
}

function formatLimitWindows(windows: readonly LimitWindow[]): string {
  if (windows.length === 0) return "-";
  return windows
    .map(
      (window) =>
        `${formatWindowLabel(window)}=${formatUtilization(window.utilization)} ${formatReset(window.resetAt)}`,
    )
    .join("; ");
}

function formatFamilyQuota(quota: FamilyQuota | null | undefined): string {
  if (quota == null) return "-";
  return [
    formatUtilization(quota.utilization),
    quota.status ?? "-",
    formatReset(quota.resetAt),
    quota.source,
  ].join(" ");
}

function formatAccounts(accounts: readonly AccountSummary[]): string {
  if (accounts.length === 0) return "No accounts configured.";
  const families = [
    ...new Set(
      accounts.flatMap((account) =>
        Object.entries(account.familyWeekly).flatMap(([family, quota]) =>
          quota == null ? [] : [family],
        ),
      ),
    ),
  ];
  return [
    [
      "ID",
      "Label",
      "Email",
      "Provider",
      "Kind",
      "Enabled",
      "Priority",
      "Proxy",
      "Windows",
      "Extra usage",
      ...families.map(familyLabel),
      "Status",
    ].join("\t"),
    ...accounts.map((account) =>
      [
        account.id,
        account.label,
        account.email ?? "-",
        account.provider,
        account.kind,
        String(account.enabled),
        String(account.priority),
        account.proxyUnreadable
          ? "unreadable"
          : account.proxy === null
            ? ""
            : `${account.proxy.scheme}://${account.proxy.host}`,
        formatLimitWindows(account.limitWindows),
        account.extraUsage?.status ?? "-",
        ...families.map((family) => {
          const quota = account.familyWeekly[family];
          return family.startsWith("antigravity:quota:") &&
            quota != null &&
            quota.utilization !== null
            ? `${formatUtilization(1 - quota.utilization)} remaining ${formatReset(quota.resetAt)}`
            : formatFamilyQuota(quota);
        }),
        account.status,
      ].join("\t"),
    ),
  ].join("\n");
}

function formatStatus(status: PoolStatusReport): string {
  return [
    `Route: ${status.route}`,
    `Accepting: ${status.accepting}`,
    `Routing: ${Object.entries(status.routing)
      .map(([provider, enabled]) => `${provider}=${enabled ? "on" : "off"}`)
      .join(", ")}`,
    `Enabled accounts: ${status.enabledAccountCount}`,
    `In flight: ${status.inFlight}`,
    "",
    "Machine tokens:",
    ...(status.hosts.length === 0
      ? ["None minted."]
      : status.hosts.map(
          (host) =>
            `${host.hostName ?? host.hostId}\t${new Date(host.mintedAt).toISOString()}\t${host.lastUsedAt === null ? "never" : new Date(host.lastUsedAt).toISOString()}`,
        )),
    "",
    "Recently routed threads without a local Claude login:",
    ...(status.routedThreadsWithoutLocalLogin.length === 0
      ? ["None."]
      : status.routedThreadsWithoutLocalLogin.map(
          (thread) =>
            `${thread.threadId}\t${thread.hostName ?? thread.hostId}\t${thread.localClaudeStatus}`,
        )),
    "",
    formatAccounts(status.accounts),
  ].join("\n");
}

function formatConfig(config: AccountPoolConfig): string {
  return [
    `anthropicUpstreamBaseUrl: ${config.anthropicUpstreamBaseUrl}`,
    `codexUpstreamBaseUrl: ${config.codexUpstreamBaseUrl}`,
    `switchThreshold: ${config.switchThreshold}`,
    `parentMode: ${config.parentMode}`,
  ].join("\n");
}

function formatParent(parent: PoolStatus["parent"]): string {
  if (parent === null) {
    return "No parent bb server Account Pooler was detected for this instance.";
  }
  return [
    `parent: ${parent.baseUrl}`,
    `mode: ${parent.mode}`,
    `parentServes.claude: ${parent.availability.claude}`,
    `parentServes.codex: ${parent.availability.codex}`,
    `parentServes.antigravity: ${parent.availability.antigravity ?? false}`,
  ].join("\n");
}

function parseConfigUpdate(
  key: string,
  value: string,
): AccountPoolConfigSetInput {
  if (key === "anthropicUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      anthropicUpstreamBaseUrl: value,
    });
  }
  if (key === "codexUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      codexUpstreamBaseUrl: value,
    });
  }
  if (key === "switchThreshold") {
    return accountPoolConfigSetInputSchema.parse({
      switchThreshold: Number(value),
    });
  }
  if (key === "parentMode") {
    return accountPoolConfigSetInputSchema.parse({ parentMode: value });
  }
  throw new PluginCliError(
    "Config key must be anthropicUpstreamBaseUrl, codexUpstreamBaseUrl, switchThreshold, or parentMode.",
    { code: "invalid_value" },
  );
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function registerPoolCli(
  bb: Pick<BbPluginApi, "cli">,
  operations: PoolOperations,
  login: ClaudeOAuthLogin,
  codexLogin: CodexDeviceLogin,
  config: AccountPoolConfigController,
  antigravityLogin?: AntigravityOAuthLogin,
  antigravityClient?: {
    configured: () => Promise<boolean>;
    set: (client: AntigravityOAuthClient) => Promise<void>;
  },
): void {
  function browserLogin(provider: "claude" | "antigravity") {
    if (provider === "claude") return login;
    if (antigravityLogin === undefined) {
      throw new PluginCliError("Antigravity sign-in is unavailable.", {
        code: "antigravity_login_unavailable",
      });
    }
    return antigravityLogin;
  }

  async function startLogin(
    provider: PoolProvider,
    target: LoginTarget,
    asJson: boolean,
  ): Promise<PluginCliResult> {
    if (provider === "codex") {
      const started = await codexLogin.start(target);
      return {
        exitCode: 0,
        stdout: asJson
          ? json({ ok: true, login: started })
          : `${[
              "Open this URL to sign in to Codex:",
              started.verificationUri,
              "",
              `Enter this code: ${started.userCode}`,
              `Session ID: ${started.sessionId}`,
              "",
              "After authorizing, wait for the login to be saved with:",
              `bb pool account login-poll --session ${started.sessionId}`,
            ].join("\n")}\n`,
      };
    }
    if (provider === "antigravity") {
      const { authorizeUrl, sessionId } =
        await browserLogin(provider).start(target);
      return {
        exitCode: 0,
        stdout: asJson
          ? json({ ok: true, login: { authorizeUrl, sessionId } })
          : [
              "Open this URL to sign in to Antigravity with Google:",
              authorizeUrl,
              "",
              "Copy the full redirect URL from the address bar, even if localhost displays a connection error. Pipe it to:",
              `printf '%s\\n' "$ANTIGRAVITY_REDIRECT_URL" | bb pool account login-complete --provider antigravity --session ${sessionId} --code-stdin`,
              "",
            ].join("\n"),
      };
    }
    const started = await login.start(target);
    return {
      exitCode: 0,
      stdout: asJson
        ? json({ ok: true, login: started })
        : `${[
            "Open this URL to sign in to Claude:",
            started.authorizeUrl,
            "",
            `Session ID: ${started.sessionId}`,
            "",
            "After signing in, pipe the code shown on the final page into:",
            `printf '%s\\n' \"$CLAUDE_AUTH_CODE\" | bb pool account login-complete --session ${started.sessionId} --code-stdin`,
          ].join("\n")}\n`,
    };
  }
  bb.cli.register(
    defineCli({
      name: "pool",
      summary:
        "Manage Claude, Codex and Antigravity accounts and inspect the Account Pooler hub",
      description: DESCRIPTION,
      commands: {
        "antigravity-client": cliCommand({
          summary:
            "Show whether private Antigravity OAuth application settings are configured",
          options: { json: JSON_OPTION },
          run: async (input) => {
            const configured = (await antigravityClient?.configured()) ?? false;
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ configured })
                : `${configured ? "configured" : "not configured"}\n`,
            };
          },
        }),
        "antigravity-client set": cliCommand({
          summary:
            "Save private Antigravity OAuth application settings on this server",
          description:
            "Pipe JSON with clientId and clientSecret through --credentials-stdin. Values are stored as private plugin settings and never returned. Passing --credentials directly exposes values in process arguments and shell history.",
          options: {
            credentials: {
              type: "string",
              required: true,
              stdin: true,
              description: "Private OAuth client JSON. Use --credentials-stdin",
            },
            json: JSON_OPTION,
          },
          run: async (input) => {
            if (!antigravityClient)
              throw new Error(
                "Antigravity client configuration is unavailable.",
              );
            let payload: unknown;
            try {
              payload = JSON.parse(String(input.options.credentials));
            } catch {
              throw new Error("Expected JSON with clientId and clientSecret.");
            }
            const client = requireAntigravityOAuthClient(payload);
            await antigravityClient.set(client);
            if (!(await antigravityClient.configured()))
              throw new Error(
                "Antigravity OAuth client settings were not saved.",
              );
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ configured: true })
                : "Antigravity OAuth client configured.\n",
            };
          },
        }),
        "account add": cliCommand({
          summary:
            "Sign in to Claude, Codex or Antigravity, or add an Anthropic API key",
          description:
            "--login prints the browser or device step and exits. Finish with `bb pool account login-complete` (Claude or Antigravity) or `bb pool account login-poll` (Codex).\nThe pool keeps its own login, separate from the machine's provider login.\nUse --proxy-stdin with --login. When using --api-key-stdin, add the proxy separately with `bb pool account proxy <id> --proxy-stdin`; stdin accepts one secret per command.",
          unexpectedPositionalHint:
            "the provider belongs in --provider <claude|codex|antigravity>, not a bare argument",
          options: {
            provider: PROVIDER_OPTION,
            login: {
              type: "boolean",
              aliases: ["signin", "sign-in"],
              description:
                "Start a browser (Claude or Antigravity) or device-code (Codex) login and print the next command",
            },
            "api-key": {
              type: "string",
              placeholder: "key",
              stdin: true,
              aliases: ["apikey", "key"],
              description:
                "Anthropic API key, --provider claude only. Unsafe: exposes the key in process arguments, shell history, and agent transcripts",
            },
            proxy: PROXY_OPTION,
            label: {
              type: "string",
              placeholder: "text",
              aliases: ["name"],
              description:
                "Label shown in listings; defaults to a provider-derived label",
            },
            priority: {
              type: "integer",
              min: -1_000_000,
              max: 1_000_000,
              default: 100,
              placeholder: "n",
              aliases: ["order"],
              description:
                "Failover position; lower numbers run first, ties keep the order added",
            },
            json: JSON_OPTION,
          },
          constraints: [{ kind: "exactly-one", options: ["login", "api-key"] }],
          run: async (input) => {
            const provider = input.options.provider;
            if (input.options.login) {
              return startLogin(
                provider,
                loginTargetSchema.parse({
                  kind: "add",
                  proxy: input.options.proxy,
                  label: input.options.label ?? null,
                  priority: input.options.priority,
                }),
                input.options.json === true,
              );
            }
            if (provider !== "claude") {
              throw new PluginCliError(
                "Anthropic API keys require --provider claude.",
                { code: "invalid_value" },
              );
            }
            const parsed = accountAddInputSchema.parse({
              provider,
              proxy: input.options.proxy,
              apiKey: input.options["api-key"],
              label: input.options.label ?? null,
              priority: input.options.priority,
            });
            const account = await operations.add(parsed);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : `Added ${account.label} (${account.id}).\n`,
            };
          },
        }),
        "account proxy-exit": cliCommand({
          summary:
            "Show the public IP and country observed through the saved account proxy",
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const { id } = accountIdInputSchema.parse({
              id: input.positionals.id,
            });
            const exit = await operations.proxyExit(id);
            return {
              exitCode: exit ? 0 : 1,
              stdout: input.options.json
                ? json({ exit })
                : exit
                  ? `${exit.country} ${exit.ip}\n`
                  : "Выходной IP неизвестен.\n",
            };
          },
        }),
        "account proxy-check": cliCommand({
          summary:
            "Check the saved account proxy or test a new proxy before saving",
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { proxy: PROXY_OPTION, json: JSON_OPTION },
          run: async (input) => {
            const { id, proxy } = proxyCheckInputSchema.parse({
              id: input.positionals.id,
              proxy: input.options.proxy,
            });
            const result = await operations.checkProxy(id, proxy);
            return {
              exitCode: result.connected ? 0 : 1,
              stdout: input.options.json
                ? json(result)
                : `${result.message}${result.status === null ? "" : ` HTTP ${result.status}.`} ${result.elapsedMs} мс.\n`,
            };
          },
        }),
        "account proxy": cliCommand({
          summary: "Set or remove an account's outbound proxy",
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: {
            proxy: PROXY_OPTION,
            off: { type: "boolean", description: "Remove the account proxy" },
            json: JSON_OPTION,
          },
          constraints: [{ kind: "exactly-one", options: ["proxy", "off"] }],
          run: async (input) => {
            const { id, proxy } = accountSetProxyInputSchema.parse({
              id: input.positionals.id,
              proxy: input.options.off ? null : input.options.proxy,
            });
            const account = await operations.setProxy(id, proxy);
            if (account === null)
              throw new PluginCliError(`Account ${id} does not exist.`, {
                code: "account_not_found",
              });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : `${proxy === null ? "Removed the proxy for" : "Set the proxy for"} ${account.label}.\n`,
            };
          },
        }),
        "account login": cliCommand({
          summary:
            "Sign in again to an existing account, keeping its id, priority, enabled state, and pinned conversations",
          description:
            "Use this when a login expired, was revoked, or was shared with another program. Finish with `bb pool account login-complete` (Claude or Antigravity) or `bb pool account login-poll` (Codex). The new login must belong to the same account.",
          aliases: ["account relogin", "account reauth"],
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const { id } = accountIdInputSchema.parse({
              id: input.positionals.id,
            });
            const account = (await operations.list()).find(
              (candidate) => candidate.id === id,
            );
            if (account === undefined) {
              throw new PluginCliError(`Account ${id} does not exist.`, {
                code: "account_not_found",
              });
            }
            return startLogin(
              account.provider,
              { kind: "relogin", accountId: id },
              input.options.json === true,
            );
          },
        }),
        "account login-poll": cliCommand({
          summary: "Wait for a Codex device-code login to complete",
          description:
            "Blocks until the Codex authorization finishes, fails, or the invocation is cancelled.",
          options: { session: SESSION_OPTION, json: JSON_OPTION },
          run: async (input, ctx) => {
            const parsed = codexLoginPollInputSchema.parse({
              sessionId: input.options.session,
            });
            const signal = ctx.signal;
            const cancel = () => codexLogin.cancel(parsed);
            signal?.addEventListener("abort", cancel, { once: true });
            try {
              if (signal?.aborted) {
                cancel();
                throw signal.reason ?? new Error("Codex login was cancelled.");
              }
              while (true) {
                await wait(
                  codexLogin.nextPollDelayMs(parsed.sessionId),
                  undefined,
                  { signal },
                );
                const result = await codexLogin.poll(parsed);
                if (signal?.aborted) {
                  throw (
                    signal.reason ?? new Error("Codex login was cancelled.")
                  );
                }
                if (result.status === "complete") {
                  return {
                    exitCode: 0,
                    stdout: input.options.json
                      ? json({ ok: true, account: result.account })
                      : `Signed in ${result.account.label} (${result.account.id}).\n`,
                  };
                }
                if (result.status === "error") {
                  throw new PluginCliError(result.message, {
                    code: "codex_login_failed",
                  });
                }
              }
            } catch (error) {
              if (signal?.aborted) codexLogin.cancel(parsed);
              throw error;
            } finally {
              signal?.removeEventListener("abort", cancel);
            }
          },
        }),
        "account login-complete": cliCommand({
          summary: "Complete a Claude or Antigravity browser login",
          description:
            "Use --code-stdin with the Claude authorization code or the full Antigravity redirect URL. For Antigravity add --provider antigravity.",
          options: {
            session: SESSION_OPTION,
            provider: {
              type: "enum",
              values: ["claude", "antigravity"],
              default: "claude",
              description: "Provider that started this browser login",
            },
            code: {
              type: "string",
              required: true,
              placeholder: "code",
              stdin: true,
              aliases: ["pasted", "auth-code"],
              description:
                "Use --code-stdin for the authorization code or redirect URL to keep it out of process arguments",
            },
            json: JSON_OPTION,
          },
          run: async (input) => {
            const parsed = loginCompleteInputSchema.parse({
              sessionId: input.options.session,
              pasted: input.options.code,
            });
            const account = await browserLogin(input.options.provider).complete(
              parsed,
            );
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : `Signed in ${account.label} (${account.id}).\n`,
            };
          },
        }),
        "account list": cliCommand({
          summary: "List pool accounts and observed quota",
          aliases: ["account ls"],
          suggestFor: ["accounts", "list", "ls"],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const accounts = await operations.list();
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ accounts })
                : `${formatAccounts(accounts)}\n`,
            };
          },
        }),
        "account remove": cliCommand({
          summary: "Remove an account and its secret token file",
          aliases: ["account rm", "account delete", "account logout"],
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const { id } = accountIdInputSchema.parse({
              id: input.positionals.id,
            });
            if (!(await operations.remove(id))) {
              throw new PluginCliError(`Account ${id} does not exist.`, {
                code: "account_not_found",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, removed: id })
                : `Removed ${id}.\n`,
            };
          },
        }),
        "account enable": cliCommand({
          summary: "Enable an account",
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const { id } = accountIdInputSchema.parse({
              id: input.positionals.id,
            });
            const account = await operations.enable(id);
            if (account === null) {
              throw new PluginCliError(`Account ${id} does not exist.`, {
                code: "account_not_found",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : `Enabled ${id}.\n`,
            };
          },
        }),
        "account disable": cliCommand({
          summary: "Disable an account",
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const { id } = accountIdInputSchema.parse({
              id: input.positionals.id,
            });
            const account = await operations.disable(id);
            if (account === null) {
              throw new PluginCliError(`Account ${id} does not exist.`, {
                code: "account_not_found",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : `Disabled ${id}.\n`,
            };
          },
        }),
        "account priority": cliCommand({
          summary: "Set an account's position in the failover priority order",
          positionals: [
            ACCOUNT_ID_POSITIONAL,
            {
              name: "priority",
              description: "Whole number; lower numbers run first",
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const raw = input.positionals.priority;
            if (!/^-?\d+$/.test(raw.trim())) {
              throw new PluginCliError(
                `invalid value '${raw}' for <priority>. Expected a whole number`,
                { code: "invalid_value" },
              );
            }
            const parsed = accountPriorityInputSchema.parse({
              accountId: input.positionals.id,
              priority: Number(raw),
            });
            const account = await operations.setPriority(
              parsed.accountId,
              parsed.priority,
            );
            if (account === null) {
              throw new PluginCliError("Account not found.", {
                code: "account_not_found",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : `Set ${account.label} priority to ${account.priority}.\n`,
            };
          },
        }),
        "account reorder": cliCommand({
          summary: "Set the complete failover order for one provider",
          description:
            "List every account for the provider, including disabled ones, in the order they should be tried.",
          positionals: [
            {
              name: "provider",
              description: "claude, codex or antigravity",
              required: true,
            },
            {
              name: "account-id",
              description: "Every account UUID for that provider, in order",
              required: true,
              variadic: true,
            },
          ],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const parsed = accountReorderInputSchema.parse({
              provider: input.positionals.provider,
              accountIds: input.positionals["account-id"],
            });
            await operations.reorder(parsed.provider, parsed.accountIds);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({
                    ok: true,
                    provider: parsed.provider,
                    accountIds: parsed.accountIds,
                  })
                : `Updated ${parsed.provider} account order.\n`,
            };
          },
        }),
        "account refresh": cliCommand({
          summary:
            "Refresh one account's observed usage; retries an errored OAuth login and clears the error on success",
          positionals: [ACCOUNT_ID_POSITIONAL],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const { id } = accountIdInputSchema.parse({
              id: input.positionals.id,
            });
            const account = await operations.refreshUsage(id);
            if (account === null) {
              throw new PluginCliError("Account not found.", {
                code: "account_not_found",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, account })
                : account.error === null
                  ? `Refreshed usage for ${id}.\n`
                  : `Account ${id} is still in error: ${account.error}\n`,
            };
          },
        }),
        status: cliCommand({
          summary: "Show hub, machine token, routing, and account status",
          suggestFor: ["info", "hub"],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const [poolStatus, routedThreadsWithoutLocalLogin] =
              await Promise.all([
                operations.status(),
                operations.routedThreadsWithoutLocalLogin(),
              ]);
            const status: PoolStatusReport = {
              ...poolStatus,
              routedThreadsWithoutLocalLogin,
            };
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json(status)
                : `${formatStatus(status)}\n`,
            };
          },
        }),
        routing: cliCommand({
          summary: "Enable or disable pooled routing for one provider",
          positionals: [
            {
              name: "provider",
              description: "claude, codex or antigravity",
              required: true,
            },
          ],
          options: {
            off: {
              type: "boolean",
              aliases: ["disable"],
              description: "Disable pooled routing instead of enabling it",
            },
            json: JSON_OPTION,
          },
          run: async (input) => {
            const parsed = routingSetInputSchema.parse({
              provider: input.positionals.provider,
              enabled: !input.options.off,
            });
            await operations.setRouting(parsed.provider, parsed.enabled);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({
                    ok: true,
                    provider: parsed.provider,
                    enabled: parsed.enabled,
                  })
                : `${parsed.enabled ? "Enabled" : "Disabled"} ${parsed.provider} Account Pooler routing.\n`,
            };
          },
        }),
        rotation: cliCommand({
          summary:
            "Show or select the account rotation mode for automatic conversations",
          positionals: [
            {
              name: "mode",
              description:
                "weekly (lowest weekly usage) or sequential (priority order)",
            },
          ],
          options: { json: JSON_OPTION },
          run: async (input) => {
            if (input.positionals.mode !== undefined)
              await operations.setRotationMode(
                rotationModeSchema.parse(input.positionals.mode),
              );
            const mode = await operations.rotationMode();
            return {
              exitCode: 0,
              stdout: input.options.json ? json({ mode }) : `${mode}\n`,
            };
          },
        }),
        config: cliCommand({
          summary: "Show Account Pooler routing configuration",
          options: { json: JSON_OPTION },
          run: async (input) => {
            const current = config.get();
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, config: current })
                : `${formatConfig(current)}\n`,
            };
          },
        }),
        "config set": cliCommand({
          summary: "Update one Account Pooler routing configuration value",
          positionals: [
            {
              name: "key",
              description:
                "anthropicUpstreamBaseUrl, codexUpstreamBaseUrl, switchThreshold, or parentMode",
              required: true,
            },
            {
              name: "value",
              description:
                "HTTP(S) URL for the upstream keys, a number above 0 and at most 1 for switchThreshold (the quota fraction from which other accounts are preferred), proxy or isolate for parentMode",
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const next = await config.set(
              parseConfigUpdate(input.positionals.key, input.positionals.value),
            );
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, config: next })
                : `${formatConfig(next)}\n`,
            };
          },
        }),
        parent: cliCommand({
          summary:
            "Show or set how this instance uses a parent bb server's Account Pooler",
          positionals: [
            {
              name: "mode",
              description:
                "proxy routes pooled traffic through the parent; isolate neutralises the inherited routing. Omit to report the detected parent",
            },
          ],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const mode = input.positionals.mode;
            if (mode === undefined) {
              const status = await operations.status();
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? json({ ok: true, parent: status.parent })
                  : `${formatParent(status.parent)}\n`,
              };
            }
            const parentMode = parentModeSchema.parse(mode);
            const next = await config.set({ parentMode });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, parentMode: next.parentMode })
                : `Set the Account Pooler parent mode to ${next.parentMode}.\n`,
            };
          },
        }),
        "token rotate": cliCommand({
          summary: "Rotate one machine's Account Pooler bearer token",
          description:
            "The previous token keeps working for ten minutes. Tokens are never printed.",
          suggestFor: ["rotate", "token"],
          options: {
            machine: {
              type: "string",
              required: true,
              placeholder: "id-or-name",
              aliases: ["host", "host-id", "machine-id"],
              description:
                "Enrolled machine name or host ID from `bb pool status`",
            },
            json: JSON_OPTION,
          },
          run: async (input) => {
            const { machine } = tokenRotateInputSchema.parse({
              machine: input.options.machine,
            });
            const token = await operations.rotateToken(machine);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ ok: true, token })
                : `Rotated the Account Pooler token for ${token.hostName ?? token.hostId}.\n`,
            };
          },
        }),
        "thread choose": cliCommand({
          summary: "Choose a pooled account for a thread, or restore auto",
          positionals: [
            { name: "thread-id", description: "BB thread" },
            { name: "account", description: "Account id or auto" },
          ],
          options: { json: JSON_OPTION },
          run: async (input) => {
            const threadId = input.positionals["thread-id"];
            const account = input.positionals.account;
            if (!threadId || !account)
              throw new Error(
                "Usage: bb pool thread choose <thread-id> <account-id|auto>",
              );
            const selected = await operations.setThreadChoice(
              threadId,
              account === "auto" ? null : account,
            );
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({ threadId, accountId: selected })
                : (selected ?? "auto") + "\n",
            };
          },
        }),
        bypass: cliCommand({
          summary: "Bypass Account Pooler routing for one thread",
          positionals: [
            {
              name: "thread-id",
              description:
                "Thread that should use its own provider credentials",
            },
          ],
          options: {
            off: {
              type: "boolean",
              aliases: ["disable"],
              description: "Restore pooled routing for the thread",
            },
            json: JSON_OPTION,
          },
          run: async (input, ctx) => {
            const threadId = input.positionals["thread-id"];
            if (threadId === undefined) {
              throw new PluginCliError(
                "missing required arguments: <thread-id>",
                {
                  code: "missing_required",
                  ...(ctx.threadId === undefined
                    ? {}
                    : {
                        hint: `This thread is ${ctx.threadId}; re-run with bb pool bypass ${ctx.threadId}`,
                      }),
                },
              );
            }
            const parsed = bypassInputSchema.parse({
              threadId,
              bypassed: !input.options.off,
            });
            const result = await operations.setBypass(
              parsed.threadId,
              parsed.bypassed,
            );
            return {
              exitCode: 0,
              stdout: input.options.json
                ? json({
                    ok: true,
                    threadId: result.threadId,
                    bypassed: result.bypassed,
                  })
                : `${result.bypassed ? "Enabled" : "Disabled"} Account Pooler bypass for ${result.threadId}.\n`,
            };
          },
        }),
      },
    }),
  );
}
