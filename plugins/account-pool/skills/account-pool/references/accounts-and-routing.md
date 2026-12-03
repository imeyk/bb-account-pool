The builtin Account Pooler plugin is disabled by default. Enable it, add a
Claude, Codex or Antigravity account, and inspect its proxy routes and quota:

```sh
bb plugin enable account-pool
bb pool account add --provider claude --login [--label <text>] [--priority <n>]
printf '%s\n' "$CLAUDE_AUTH_CODE" | bb pool account login-complete --session <id> --code-stdin
bb pool account add --provider codex --login [--label <text>] [--priority <n>]
bb pool account login-poll --session <id>
bb pool account add --provider antigravity --login [--label <text>] [--priority <n>]
printf '%s\n' "$ANTIGRAVITY_REDIRECT_URL" | bb pool account login-complete --provider antigravity --session <id> --code-stdin
bb pool account login <id>
printf '%s\n' "$ANTHROPIC_API_KEY" | bb pool account add --provider claude --api-key-stdin [--label <text>] [--priority <n>]
bb pool account add --provider claude --api-key <key> [--label <text>] [--priority <n>]
bb pool account list [--json]
bb pool account remove <id>
bb pool account logout <id>
bb pool account enable <id>
bb pool account disable <id>
bb pool account priority <id> <n>
bb pool account reorder <claude|codex|antigravity> <id>...
bb pool account refresh <id>
bb pool account proxy-check <id> [--proxy-stdin]
bb pool account proxy-exit <id>
bb pool rotation [weekly|sequential]
bb pool status [--json]
bb pool routing <claude|codex|antigravity> [--off]
bb pool config
bb pool config set <anthropicUpstreamBaseUrl|codexUpstreamBaseUrl|switchThreshold|parentMode> <value>
bb pool parent [proxy|isolate]
bb pool token rotate --machine <id-or-name>
bb pool bypass <thread-id> [--off]
```

Account rows show the public egress IP and country from Cloudflare via the saved proxy (`bb pool account proxy-exit <id>`). If lookup fails, the row shows the configured endpoint and reports the exit IP as unknown. When a request selects a proxied account, its retries stay on that account. A failed proxy or unreadable proxy file prevents delivery through another account for that request.

In the account actions menu, open **Set proxy…** and select **Проверить соединение**. A blank field checks the saved address. Enter a replacement to check it before saving. `bb pool account proxy-check <id>` and its `--proxy-stdin` option perform the same check. HTTP status and elapsed time describe an unauthenticated HTTPS connection to the provider. A failed check exits with code 1.

Each provider section has a routing switch. Each account row has a switch that
temporarily excludes the account without removing its saved credentials.
OAuth accounts offer **Sign out** in the actions menu and account details.
After confirmation, this removes the account and its saved pool credentials.
It does not revoke the Google, ChatGPT or Claude session outside the pool.
API key accounts retain **Remove**. `bb pool account logout <id>` is an alias
of `account remove` and performs the same local removal.

The account selector appears inside the model picker menu, above the model list.
Choosing an
account immediately selects its provider and reloads that provider's models.
The chosen account label appears in that menu. Enter and the
normal send button use that choice; there is no separate send step in the popup.
Changing provider clears a pending choice for another provider. In an existing
thread, choosing another provider prepares the normal new-thread handoff while
preserving the source thread's saved account. Draft choices last for the browser
page lifetime; after submission the account is saved on the destination thread.
The host must have the provider CLI installed. An account login in the pool does
not install the agent; unavailable providers fail selection explicitly.
Antigravity sends its pool token in `AGY_LLM_GATEWAY_HEADERS` as
`x-bb-account-pool-token`, preserving it through BB's authenticated machine
proxy even when that proxy replaces `Authorization`. The adapter removes this
internal header before contacting Google. Gateway headers are cleared together
with the other gateway variables when parent routing is neutralized.

Every command accepts `--json` and `--help`. `bb pool --help` lists the
commands; `bb pool <command> --help` prints that command's arguments, options,
and rules, including which flags cannot be combined. Unknown commands, unknown
flags, and stray arguments are rejected with the nearest suggestion rather than
ignored, and a failing invocation that carries `--json` also prints
`{"ok":false,"error":{"code","message","hint"}}` on stdout.

Claude `--login` starts a PKCE session, prints a browser URL and session ID,
then exits. Pipe the manual callback code to `account login-complete` with that
session ID within ten minutes. Codex `--login` prints a device verification
URL, one-time code, session ID, and an `account login-poll` command that waits
for authorization. The Claude code stays out of process arguments, and either
browser may be on a different machine from the bb server. The plugin settings
page offers the same flows as **Sign in to Claude** and **Sign in to Codex**.

Antigravity requires private OAuth application settings on the BB server.
Create a private JSON file with `clientId` and `clientSecret`, then run:

```sh
bb pool antigravity-client set --credentials-stdin < /secure/path/antigravity-oauth-client.json
bb pool antigravity-client --json
```

The status command returns only `configured`. Both settings are secret fields
stored in 0600 files, outside the database and published source. The settings
view does not reveal either value. The OAuth authorization URL necessarily
contains the client ID; the client secret is used only on the server.
They can also be updated through the SDK plugin-settings API using
`antigravityClientId` and `antigravityClientSecret`. No real values are bundled.
Missing settings prevent sign-in and token refresh; existing account secrets
are preserved. Update both settings as a pair and do not pass real values in
command arguments or chat. CLI writes take effect without reloading the plugin.

Antigravity opens an independent Google PKCE login. In settings, choose
**Войти в Antigravity**. After Google redirects, copy the full URL from the
address bar, even if localhost displays a connection error. Paste it into the
sign-in dialog or pipe it through `--code-stdin` with `--provider antigravity`.
The URL must contain the matching OAuth state. Keep it out of command
arguments, shell history and chat.

Each account holds its own login. Anthropic and OpenAI refresh tokens are single
use and rotate, so two programs holding one login sign each other out at the
next refresh; the pool therefore never copies this machine's Claude Code or
Codex login, and signing in to the same account the machine uses gives the pool
a separate login. `bb pool account login <id>` (settings: **Sign in again**,
RPC `login.start`, `codexLogin.start` or `antigravityLogin.start` with `{ kind: "relogin", accountId }`)
renews an existing account in place: finish it with `login-complete` or
`login-poll` as above. The account keeps its id, label, priority, enabled
state, pinned conversations, and quota observations; its error clears, and a
disabled account stays disabled. A login for a different account (Claude
account UUID or email, ChatGPT workspace and email) is refused and the stored
login is kept. Use it when a login expires or is revoked, or for accounts
added with the removed `--import`, which shared the machine's login.
Newly added or enabled accounts are available without a plugin reload. With an
enabled account whose secret file remains readable and valid, matching Claude
Code or Codex sessions receive the pool route and a distinct secret token for
their machine. Claude Code also receives `ENABLE_TOOL_SEARCH=true`, so tool
search stays on through the pool, and
`_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1`, so Opus keeps its 1M context
window instead of the 200k fallback for custom base URLs.
Routed Claude Code also receives `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`, so it
neither reads nor refreshes this machine's Claude login. Features that need
that login (Claude in Chrome, claude.ai connectors, Remote Control) stay off in
routed threads; use `bb pool bypass <thread-id>` for a thread that needs them.
Claude Code removes `ANTHROPIC_AUTH_TOKEN` from tool subprocesses in this mode,
so route a nested `claude` explicitly with
`ANTHROPIC_AUTH_TOKEN="$BB_ACCOUNT_POOL_PARENT_TOKEN" claude ...`.
Claude Code skips its served model catalog behind the pool and lists only the
models it cached under a personal login, so the pool also contributes
`BB_CLAUDE_MODELS_URL`. The Claude Code model picker then lists the models
that pooled accounts can use from that hub route, newest first after Claude
Code's default, including newly released ones.
Codex receives `CODEX_OPENAI_BASE_URL` and the secret
`CODEX_POOL_AUTH_TOKEN`; bb applies them as in-memory app-server config.
Codex image generation and editing use the same authenticated pool route.
The native `acp-antigravity` agent uses `AGY_LLM_GATEWAY_URL` and the secret
`AGY_LLM_GATEWAY_API_KEY` with `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`.
Tokens are never printed. `status` prunes tokens for unenrolled machines and
shows token timestamps plus recently routed threads whose machines need a
local Claude login before the pool can be disabled safely. Rotation keeps the
prior token valid for ten minutes. Agents should pipe API keys to
`--api-key-stdin`;
`--api-key <key>` is an unsafe compatibility form that exposes the key in
process arguments, shell history, and agent transcripts. OAuth quota refreshes
on add, enable, or re-login of an enabled account and every five minutes while
an account is idle. Before a request falls back to an account at or above the
switch threshold, or is refused, the pool first refreshes the OAuth accounts at
or above the threshold for that request, at most once every 30 seconds per
account, so a plan upgrade or an early reset takes effect on the next turn. Use
`bb pool account refresh <id>` to request an immediate refresh for one account.
For an OAuth account in error, `refresh` also forces a new token with the stored
refresh token and clears the error when that succeeds, so a spurious error does
not require logging in again.
When the token endpoint rejects an OAuth refresh token (HTTP 400 or 401), the
pool stores a SHA-256 fingerprint of that token, never sends it again on its
own, even after a restart, and keeps serving the stored access token. The
account enters error once that access token expires or upstream rejects it; an
API key enters error when it is rejected. `bb pool account login <id>` replaces
the login and clears both the error and the stored fingerprint.
`bb pool account enable` clears the error, but an unchanged rejected refresh
token puts the account back in error as soon as its access token has expired;
`refresh` is the command that retries it. A 401
or 403 on a freshly refreshed OAuth token is treated as an upstream failure
instead: the request gets HTTP 503, and that token is held out of routing for
one minute.
Account tables add columns for observed model-family buckets; JSON status
exposes their utilization, reset, status, observation time, and source under
`familyWeekly`. Selection routes a request away from an account whose requested
family is at or above the switch threshold while retaining it for other
families. A present `metadata.user_id` account
UUID is aligned with the selected OAuth account. Use `bb pool config` to
inspect the full routing configuration and
`bb pool config set <key> <value>` to update one value. The upstream URL keys
are QA-only overrides; `switchThreshold` must be greater than 0 and at most 1.

Antigravity checks the authoritative `retrieveUserQuotaSummary` endpoint using
the saved account and proxy. Settings show remaining quota for Gemini and
Claude/GPT, each with a five-hour and weekly window. Reset time is displayed
only when Google reports it. `bb pool account refresh <id>` refreshes the same
checker manually; the normal pool refresh loop updates it automatically.
Account rows use a compact two-row remaining-quota table with shared window
headings. Hover a percentage for its reset time, or open the account for details.
The chat account selector shows the consumed percentage for the same four
windows, including zero usage. Missing observations are shown as unknown.
JSON stores the four buckets under `familyWeekly` as
`antigravity:quota:gemini-5h`, `antigravity:quota:gemini-weekly`,
`antigravity:quota:3p-5h` and `antigravity:quota:3p-weekly`.
Values use utilization (consumed fraction), while the summary UI and CLI show
the remaining percentage. A summary fraction of one means 100% remaining.
When summary retrieval is unsupported, the checker falls back to observed
per-model quota. JSON carries these under `familyWeekly` as
`antigravity:<modelId>` with the observed reset time.
This name does not imply a weekly limit. In weekly rotation mode, Antigravity
prefers the lowest known usage for the requested model. A fully available
model is shown as unknown until its quota is corroborated; it can describe
availability instead of remaining usage. Missing observations become unknown,
and observations older than ten minutes cannot exclude an account.
The adapter supports the CloudCode protocol and
existing Antigravity projects. AICode-only accounts and project onboarding
are not supported. The native gateway was verified with `agy` 1.5.23.
Failure to discover a project does not establish that the account is AICode-only.
Discovery accepts the upstream project field variants and the `projects/` prefix.
On discovery failure, the raw discovery JSON is saved privately as
`plugins/account-pool/files/diagnostics/antigravity-project-discovery.json`
under the BB data directory. This file contains only the discovery response,
not the OAuth exchange or request headers. Do not paste it or login tokens
into chat. Inspect it locally to distinguish missing projects from a changed
response schema before considering project onboarding.
The general `omitProviderClientBranding` setting remains effective for ACP
clientInfo and optional BB branding. The adapter never forwards the gateway
token or opaque client fingerprint headers to Google.
The full fork's HTTP prefix-routing support is required; updating the plugin
alone on an older host is refused explicitly.

Use `bb pool rotation weekly` (default) to prefer the lowest observed weekly usage within the eligible accounts of the requested provider. Known current weekly windows come first. Ties or missing data use the sequential order. Manual choices and conversation pins take precedence. Open **Advanced** → **Режим ротации** in Account Pooler settings or run `bb pool rotation` to inspect the mode.

With `bb pool rotation sequential`, lower priority numbers come first, with ties
following the order accounts were added. New conversations use the current
account until it reaches the switch threshold or fails; the pool then advances
to the next eligible account and wraps at the end. It keeps using that fallback
even when an earlier account recovers. Existing conversations stay pinned, even
past the switch threshold, until the provider refuses their account; a
conversation that inherits its parent's pin follows the same rule. Short temporary rate limits wait on the same
account once; longer holds return Retry-After for pinned conversations while new
conversations can advance. A model-family limit detours only requests for that
family without moving the session's main pin or the provider cursor.

An HTTP 408, 500, 502, 503, 504 or 529 response, or a connection failure,
before a successful response starts, retries a pinned conversation or a request using an account proxy on its own account
first: up to twice, after 1 and then 2 seconds, or after the response's
`Retry-After` when that is at most 20 seconds. Prompt caches stay with the
account, so a move would rewrite the whole cached context. When the retries
fail, or the wait is longer, a proxied request returns an error. Requests without an account proxy can fail over to the next account, and
the session's pin moves to the account that served it, where its context is now
cached. Conversations without a pin or an account proxy fail over at once. Once a response is streaming to the client, the pool reports an interruption without replaying the request. The cursor
and session pins survive hub restarts. Session pins expire after 30 idle minutes,
and the pool retains the 4,096 most recently used pins.

The switch threshold is a preference, not a cutoff. New conversations go to
accounts below it first, and existing conversations keep their account past it.
When no account below it is available, accounts at or above it keep serving
until the provider refuses them; refused accounts with extra usage or Codex
credits come after those.
Where the provider reports a window status, `rejected` decides whether it
refused the window; a window without a status counts as refused from 100
percent utilization. The pool answers with its own HTTP 429 only when no
account can serve. Its `Retry-After`, the time in its message, and
`provider-retry.v1.availability` count only refused windows, and `account list`
and `status` report `exhausted` only for an account the provider refused.

Claude accounts with an exhausted subscription window remain eligible as a
fallback when Anthropic reports extra usage enabled with remaining allowance,
or an allowed overage response header. Accounts the provider still accepts are
preferred, including for conversations pinned to an extra-usage fallback; those
conversations return to subscription quota when it recovers. Before using
extra usage, the pool rechecks OAuth accounts at or above the switch threshold (at
most every 30 seconds).
Disabled, spent, or unobserved extra usage does not override subscription limits.
This does not enable extra usage or change spending limits on Claude.
`account list` and `status` show an Extra usage column; JSON and the corresponding
plugin RPCs expose `extraUsage` with status, observation time, and source.
This state survives hub restarts. Model entitlement differences between plans
are not inferred from missing quota buckets.

Codex credits use the same fallback policy and availability pill. The pool reads
`credits.has_credits` and `credits.unlimited` from usage responses and the
corresponding `x-codex-credits-*` headers. Credit-only updates are accepted;
omitted fields preserve prior observations. Workspace hard stops (the
`workspace_{owner,member}_{credits_depleted,usage_limit_reached}` limit types) block routing even below the subscription switch
threshold and survive restarts. A reached spend control blocks credit fallback. Included requests can still route when a current plan window shows capacity and no applicable window is exhausted. Other limit types, including unknown ones, do
not restrict the account. A refreshed allowance or spending-control observation can
clear the matching restriction. JSON account/status responses expose
`usageRestriction` (reason and optional reset time); the pool does not change
workspace spending controls or purchase credits. Availability is not current
billing activity.

Drag an account’s handle in Account Pooler settings (or focus the handle and use
Space, arrow keys, and Space again), or
`bb pool account reorder <claude|codex|antigravity> <id>...`, to set the complete order for
one provider. Include disabled accounts too. Reordering changes the next failover
sequence without moving the current account. `bb pool account priority <id> <n>`
sets an individual priority; the same operations are available through the
`account.reorder` and `account.setPriority` plugin RPCs.

## Account proxies

Use **Set proxy…** in account settings, the `account.setProxy` RPC, or pipe
the proxy URL as one line to the CLI:

```sh
printf '%s\n' "$ACCOUNT_PROXY_URL" | bb pool account proxy <id> --proxy-stdin
bb pool account proxy <id> --off
printf '%s\n' "$ACCOUNT_PROXY_URL" | bb pool account add --provider claude --login --proxy-stdin
```

The sign-in command also accepts `--provider codex` and `--provider antigravity`. For an Anthropic API key,
add the account with `--api-key-stdin` and set its proxy in a second command.
The CLI accepts one stdin secret per command. Keep proxy URLs and their
credentials out of command arguments and chat. In settings, either sign-in
flow and API-key add have a **Proxy (optional)** field. Supply the proxy
username and password together if the proxy requires credentials.

Account proxy URLs support `http://`, `https://`, `socks5://`, and `socks5h://`.
Both SOCKS5 schemes use undici's experimental `Socks5ProxyAgent` and send
destination hostnames to the proxy for DNS resolution. Node emits an
`ExperimentalWarning` on the first use of the agent in each process.

The account proxy overrides proxy environment variables for that account's
provider requests, token refresh, usage, profile, and sign-in requests made
by bb. The browser sign-in page opens in your browser. The proxy stays set
through token refresh and sign-in again. Account list and status show only
the scheme and host (including a non-default port). If the saved proxy file
is unreadable, the pool skips the account during routing, refresh, and usage
checks, and shows `unreadable`. Routing resumes when the file becomes readable.
A rollback to a build without per-account proxies ignores the setting and sends
traffic directly. Before rolling back, remove per-account proxies with
`bb pool account proxy <id> --off`.

## Nested bb servers

A bb server started from inside another bb server's thread inherits that parent's
pooler routing through its environment. The parent contributes
`BB_ACCOUNT_POOL_PARENT_URL` and `BB_ACCOUNT_POOL_PARENT_TOKEN` alongside the
provider routing variables, and the nested server enables the pooler on first run
when it sees them.

`bb pool parent` reports the detected parent, the current mode, and which
providers the parent can serve. `bb pool parent proxy` and `bb pool parent
isolate` set the mode; `bb pool config` shows it as `parentMode`.

In `proxy` mode the nested server runs its own hub and mints its own machine
tokens, forwarding pooled traffic upstream with the parent's token, so the
parent's token is never handed to the nested server's agents. It reads the
parent's `/availability` endpoint and contributes routing only for providers the
parent can actually serve; if the parent is unreachable it contributes nothing
and neutralises the inherited values rather than pointing agents at a dead hub.

In `isolate` mode the nested server contributes empty routing variables, which
overrides the inherited values so threads fall back to that instance's own
accounts or to each provider's own credentials.

Proxied traffic authenticates as the parent machine's token, so `bb pool status`
on the parent attributes it to the parent host rather than to the nested
instance.

## Automatic retries

Provider Retry discovers Account Pooler’s `provider-retry.v1.availability` RPC. It accepts `{ threadId, requestId }` and reports `not-routed`, `ready`, `blocked` with `retryAt` in epoch milliseconds, or `unavailable` with a reason. Pool routing must have been recorded when the provider environment was prepared. The request must still be the thread’s latest request; its recorded model determines which quota windows apply. The pool uses the same recovery calculation for its HTTP 429 response and this RPC. Parent pools expose the authenticated `/retry-availability?provider=claude|codex&family=<family>` endpoint.

The retry plugin remains responsible for queueing, maximum waits, and attempt limits. Inspect a skipped decision with `bb provider-retry explain <thread-id>` and pending work with `bb provider-retry status <thread-id>`.
