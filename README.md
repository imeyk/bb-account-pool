# Account Pooler (Fork)

Choose which Claude Code, Codex or Antigravity account handles a conversation in bb. Pick an account from the model menu, or let the pool choose one based on its available quota. Each account can have its own outbound proxy.

The plugin lives in [plugins/account-pool](plugins/account-pool). This is a full fork of [bb 0.51.0](https://github.com/get-bb/bb/tree/desktop-v0.51.0), including the core and provider changes required for account selection, native Antigravity routing and optional client-branding removal.

## Use the pool

1. In a bb instance running this fork, open **Settings → Plugins → Account Pooler (Fork)**, enable the plugin and the desired provider, and add an account. Antigravity uses a separate Google sign-in
2. In a thread, open the provider and model menu, then **Аккаунт**. Pick an account for the next request or select **Авто**. Choosing an account from another provider switches the model list and continues the conversation in a new thread when needed. **+ → Аккаунт** also opens the picker
3. To change how **Авто** chooses an account, open **Advanced → Режим ротации** in the plugin settings. The default prefers the eligible account with the lowest known weekly usage for a new conversation. Existing conversations keep their account while it remains available

## Per-account proxies

Open the account's menu and choose **Set proxy…** to configure an HTTP, HTTPS or SOCKS5 proxy. Use **Проверить соединение** to test the saved address or a replacement before saving. The settings page shows the exit IP and country observed through that proxy. The account picker shows the same country's flag.

If the connection drops before a response starts, the pool can retry twice through the same proxied account. If the proxy stays down, the request fails without falling back to a direct connection. Once streaming has started, an interruption is reported to the client.

See the [routing and CLI guide](plugins/account-pool/skills/account-pool/references/accounts-and-routing.md) for sign-in, account priorities, quota windows and proxy commands.

## Antigravity

Install the native Antigravity CLI (`agy`) on each machine that runs the agent. Account Pooler routes the native agent through its gateway using the chosen Google account. An existing CloudCode project is required; AICode-only accounts and project onboarding are not supported.

OAuth application parameters are configured privately on the server and are not bundled in the source. Save a private JSON file containing `clientId` and `clientSecret`, then pipe it to `bb pool antigravity-client set --credentials-stdin`. Check configuration with `bb pool antigravity-client --json`; it returns only whether the pair is configured. Both fields are stored as private plugin settings with file permissions 0600. Configure them before adding an account or refreshing its token.

Settings show remaining quota in a compact table for Gemini and Claude/GPT, each with five-hour and weekly windows. Reset times appear in percentage tooltips and account details. The chat account picker shows consumed percentages for the same windows. Missing quota data remains unknown. Quotas refresh automatically or through `bb pool account refresh <id>`.

## Run from source

Use Node.js 22.19 or newer and the repository's pinned pnpm 9.15. Run these commands from a machine with Git and Corepack:

```sh
git clone --depth 1 --branch account-pool https://github.com/imeyk/bb-account-pool.git
cd bb-account-pool
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by the launcher. This starts a development instance with its own bb data directory and account settings.

To check the plugin and build its bundled runtime, run from the repository root:

```sh
pnpm exec turbo run typecheck test prepare:bundled --filter=bb-plugin-account-pool
```

The build output is `plugins/account-pool/.bundled-runtime/`. The plugin uses bb's workspace SDK, shared UI and build tools.

## License

[MIT](LICENSE). The bundled country flags include their own [artwork license](plugins/account-pool/skills/account-pool/references/flag-artwork-license.txt).
