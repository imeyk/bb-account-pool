// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { useSdk } from "@get-bb/plugin-sdk/app";
import type {
  AccountPoolConfig,
  AccountSummary,
  LimitWindow,
  PoolStatus,
} from "./src/contracts.js";

const app = await loadPluginApp(() => import("./app"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const STATUS_CACHE_KEY = "account-pool:status";

function claudeWindow(
  slot: LimitWindow["slot"],
  utilization: number,
  overrides: Partial<LimitWindow> = {},
): LimitWindow {
  return {
    slot,
    windowMinutes: slot === "primary" ? 300 : 10_080,
    utilization,
    resetAt: null,
    status: null,
    observedAt: 1,
    source: "usage",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function measureAccountRows() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const handle = this.querySelector(
        'button[aria-roledescription="sortable"]',
      );
      const rows = Array.from(this.parentElement?.children ?? []);
      return new DOMRect(0, handle ? rows.indexOf(this) * 60 : 0, 600, 60);
    },
  );
}

async function keyboardMove(handle: HTMLElement, code = "ArrowDown") {
  handle.focus();
  fireEvent.keyDown(handle, { code: "Space" });
  await waitFor(() => expect(handle.getAttribute("aria-pressed")).toBe("true"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  fireEvent.keyDown(document, { code });
}

function account(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    kind: "oauth",
    label: "person@example.com",
    email: "person@example.com",
    accountUuid: null,
    subscriptionType: "Max",
    rateLimitTier: "default_claude_max_5x",
    enabled: true,
    priority: 100,
    createdAt: 1,
    lastUsedAt: 2,
    lastUsedHostId: "host-one",
    lastUsedHostName: "bee",
    proxy: null,
    proxyUnreadable: false,
    representativeClaim: null,
    familyWeekly: {
      fable: null,
      sonnet: null,
      opus: null,
      haiku: null,
      other: null,
    },
    limitWindows: [claudeWindow("primary", 0.21)],
    extraUsage: null,
    usageRestriction: null,
    observedAt: 1,
    heldUntil: null,
    error: null,
    inFlight: 0,
    status: "ready",
    ...overrides,
  };
}

function status(accounts: AccountSummary[] = [account()]): PoolStatus {
  return {
    route: "/api/v1/plugins/account-pool/http",
    enabledAccountCount: accounts.filter((item) => item.enabled).length,
    inFlight: 2,
    accepting: true,
    hosts: [
      { hostId: "host-one", hostName: "bee", mintedAt: 1, lastUsedAt: 2 },
    ],
    accounts,
    rotationMode: "weekly",
    routing: { claude: true, codex: true, antigravity: true },
    parent: null,
  };
}

function config(overrides: Partial<AccountPoolConfig> = {}): AccountPoolConfig {
  return {
    anthropicUpstreamBaseUrl: "https://api.anthropic.com",
    codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
    switchThreshold: 0.98,
    parentMode: "proxy",
    ...overrides,
  };
}

function render(
  accounts = [account()],
  extraRpc: Record<string, () => object | null | Promise<object | null>> = {},
  copyToClipboard?: () => Promise<boolean>,
) {
  return renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        "status.get": () => status(accounts),
        "config.get": () => config(),
        ...extraRpc,
      },
      openUrl: () => true,
      experimental_copyToClipboard: copyToClipboard,
    },
  );
}

it("shows the weekly usage in the composer and saves the chosen Codex account", async () => {
  const codex = account({
    provider: "codex",
    limitWindows: [claudeWindow("secondary", 0.22)],
    proxy: { scheme: "socks5", host: "proxy.invalid:1080" },
  });
  const choose = vi.fn(async () => codex.id);
  const action = app.composerCustomizations[0]!.experimental_popups![0]!;
  const slot = renderSlot(
    action,
    {},
    {
      composer: {
        scope: {
          kind: "thread",
          threadId: "one",
          projectId: "project",
          environmentId: null,
        },
        selection: { providerId: "codex" },
      },
      sdk: {
        threads: {
          get: async () => makeThreadResponse({ providerId: "codex" }),
        },
      },
      rpc: {
        "status.get": () =>
          status([
            codex,
            account({
              id: "22222222-2222-4222-8222-222222222222",
              label: "Direct account",
            }),
          ]),
        "account.proxyExit": () => ({ country: "DE", ip: "192.0.2.1" }),
        "thread.choice": () => null,
        "thread.choose": choose,
      },
    },
  );
  const flag = await slot.findByRole("img", {
    name: "Страна прокси: Германия",
  });
  expect(flag.tagName).toBe("IMG");
  expect(flag.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  expect(flag.closest("button")).toBe(
    slot.getByRole("button", { name: /22%/ }),
  );
  expect(
    slot
      .getByRole("button", { name: "Direct account" })
      .querySelector('img[alt^="Страна прокси"]'),
  ).toBeNull();
  expect(
    slot.rpcCalls.filter((call) => call.method === "account.proxyExit"),
  ).toEqual([{ method: "account.proxyExit", input: { id: codex.id } }]);
  fireEvent.click(slot.getByRole("button", { name: /22%/ }));
  await waitFor(() =>
    expect(choose).toHaveBeenCalledWith({
      threadId: "one",
      accountId: codex.id,
    }),
  );
});

it.each(["thread", "new-thread"] as const)(
  "shows Antigravity usage in the %s account selector",
  async (kind) => {
    const observed = {
      utilization: 0,
      resetAt: null,
      status: null,
      observedAt: Date.now(),
      source: "usage" as const,
    };
    const google = account({
      provider: "antigravity",
      limitWindows: [],
      familyWeekly: {
        ...account().familyWeekly,
        "antigravity:quota:gemini-5h": { ...observed, utilization: 0.18 },
        "antigravity:quota:gemini-weekly": { ...observed, utilization: 0.05 },
        "antigravity:quota:3p-5h": observed,
        "antigravity:quota:3p-weekly": { ...observed, utilization: 1 },
      },
    });
    const choose = vi.fn(async () => google.id);
    const slot = renderSlot(
      app.composerCustomizations[0]!.experimental_popups![0]!,
      {},
      {
        composer: {
          scope:
            kind === "thread"
              ? {
                  kind,
                  threadId: "one",
                  projectId: "project",
                  environmentId: null,
                }
              : { kind, projectId: null },
          selection: { providerId: "acp-antigravity" },
        },
        sdk: {
          threads: {
            get: async () =>
              makeThreadResponse({ providerId: "acp-antigravity" }),
          },
        },
        rpc: {
          "status.get": () => status([google]),
          "thread.choice": () => null,
          "thread.choose": choose,
        },
      },
    );
    const usage = await slot.findByLabelText("Расход Antigravity");
    expect(usage.textContent).toContain("Gemini · 5 ч18% исп.");
    expect(usage.textContent).toContain("Gemini · 7 д5% исп.");
    expect(usage.textContent).toContain("Claude/GPT · 5 ч0% исп.");
    expect(usage.textContent).toContain("Claude/GPT · 7 д100% исп.");
    fireEvent.click(usage.closest("button")!);
    if (kind === "thread")
      await waitFor(() =>
        expect(choose).toHaveBeenCalledWith({
          threadId: "one",
          accountId: google.id,
        }),
      );
    else
      await waitFor(() =>
        expect(slot.inspection.composer.submissionData).toEqual({
          accountId: google.id,
        }),
      );
  },
);

it("keeps missing Antigravity usage distinct from zero usage", async () => {
  const slot = renderSlot(
    app.composerCustomizations[0]!.experimental_popups![0]!,
    {},
    {
      composer: { selection: { providerId: "acp-antigravity" } },
      rpc: {
        "status.get": () =>
          status([account({ provider: "antigravity", limitWindows: [] })]),
      },
    },
  );
  expect(await slot.findByText("Лимиты пока неизвестны")).toBeTruthy();
  expect(slot.queryByText("0% исп.")).toBeNull();
});

it("shows the chosen draft account before models without submitting the draft", async () => {
  const codex = account({ provider: "codex" });
  const registration = app.composerCustomizations[0]!;
  const popup = registration.experimental_popups![0]!;
  const Choice = popup.component;
  const Account = registration.actions![0]!.component;
  expect(registration.scopes).toContain("new-thread");
  const slot = renderSlot(
    {
      ...popup,
      component: () => (
        <>
          <Account />
          <Choice />
        </>
      ),
    },
    {},
    {
      composer: {
        scope: { kind: "new-thread", projectId: null },
        selection: { providerId: "codex" },
        text: "hello",
      },
      rpc: { "status.get": () => status([codex]) },
    },
  );
  expect(registration.plusMenu![0]!.label).toBe("Аккаунт");
  fireEvent.click(
    await slot.findByRole("button", { name: new RegExp(codex.label) }),
  );
  expect(
    await slot.findByRole("button", { name: `Аккаунт: ${codex.label}` }),
  ).toBeTruthy();
  expect(slot.inspection.composer.submits).toEqual([]);
  expect(slot.inspection.composer.text).toBe("hello");
  expect(slot.inspection.composer.submissionData).toEqual({
    accountId: codex.id,
  });
  fireEvent.click(slot.getByRole("button", { name: "Авто" }));
  expect(
    await slot.findByRole("button", { name: "Аккаунт: Авто" }),
  ).toBeTruthy();
  expect(slot.inspection.composer.submissionData).toBeNull();
});

it.each([
  ["claude", "claude-code"],
  ["antigravity", "acp-antigravity"],
] as const)(
  "immediately selects a %s account and keeps the original chat binding",
  async (provider, providerId) => {
    const selected = account({ provider });
    const registration = app.composerCustomizations[0]!;
    const popup = registration.experimental_popups![0]!;
    const Choice = popup.component;
    const Account = registration.actions![0]!.component;
    const slot = renderSlot(
      {
        ...popup,
        component: () => (
          <>
            <Account />
            <Choice />
          </>
        ),
      },
      {},
      {
        composer: {
          scope: {
            kind: "thread",
            threadId: "source",
            projectId: "project",
            environmentId: null,
          },
          selection: { providerId: "codex", model: "test-model" },
          text: "continue",
        },
        sdk: {
          threads: {
            get: async () => makeThreadResponse({ providerId: "codex" }),
          },
        },
        rpc: {
          "status.get": () => status([selected]),
          "thread.choice": () => null,
        },
      },
    );
    fireEvent.click(
      await slot.findByRole("button", { name: new RegExp(selected.label) }),
    );
    await waitFor(() =>
      expect(slot.inspection.composer.selection?.providerId).toBe(providerId),
    );
    expect(
      await slot.findByRole("button", { name: `Аккаунт: ${selected.label}` }),
    ).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "thread.choose")).toBe(
      false,
    );
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(slot.inspection.composer.submissionData).toEqual({
      accountId: selected.id,
    });
    expect(slot.inspection.composer.selections).toEqual([{ providerId }]);
  },
);

describe("Account Pool parent banner", () => {
  const PARENT_URL = "http://127.0.0.1:25231/api/v1/plugins/account-pool/http";

  function renderWithParent(parent: PoolStatus["parent"]) {
    return renderSlot(
      app.settingsSections[0]!,
      {},
      {
        rpc: {
          "status.get": () => ({ ...status(), parent }),
          "config.get": () => config(),
        },
        openUrl: () => true,
      },
    );
  }

  it("says nothing about a parent when this server has none", async () => {
    const slot = renderWithParent(null);
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.queryByText(/Account Pooler available/i)).toBeNull();
  });

  it("invites pooling through the parent while isolated, without leaking the api path", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "isolate",
      availability: { claude: true, codex: true, antigravity: true },
    });
    expect(
      await slot.findByText("Parent Account Pooler available"),
    ).toBeTruthy();
    expect(
      slot.getByText(/started from a thread on 127\.0\.0\.1:25231/),
    ).toBeTruthy();
    expect(slot.queryByText(/api\/v1\/plugins/)).toBeNull();
  });

  it("names all available providers when proxying", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "proxy",
      availability: { claude: true, codex: true, antigravity: true },
    });
    expect(
      await slot.findByText("Using the parent Account Pooler"),
    ).toBeTruthy();
    expect(
      slot.getByText(
        /Claude, Codex, and Antigravity requests are sent to the pool on 127\.0\.0\.1:25231\. Accounts on this server are not used/,
      ),
    ).toBeTruthy();
  });

  it("calls out a provider the parent cannot serve", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "proxy",
      availability: { claude: true, codex: false, antigravity: true },
    });
    expect(
      await slot.findByText(
        /Claude and Antigravity requests are sent to the pool on .*Codex has no accounts there, so those requests fall back/,
      ),
    ).toBeTruthy();
  });

  it("says nothing is routed when the parent has no accounts at all", async () => {
    const slot = renderWithParent({
      baseUrl: PARENT_URL,
      mode: "proxy",
      availability: { claude: false, codex: false, antigravity: false },
    });
    expect(
      await slot.findByText(/has no accounts available right now/),
    ).toBeTruthy();
  });
});

describe("Account Pool settings", () => {
  it("shows only measured values after the last pooled request is available", async () => {
    const latest = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        sentAt: 1_800_000_000_000,
        status: 200,
        values: {
          originator: "codex_exec",
          "User-Agent":
            "codex_exec/0.172.0 (Ubuntu 24.4.0; x86_64) unknown (codex_exec; 0.172.0)",
        },
      })
      .mockResolvedValueOnce({
        sentAt: 1_800_000_001_000,
        status: 200,
        values: { originator: null, "User-Agent": null },
      });
    const slot = render([account({ provider: "codex" })], {
      "request.latest": latest,
    });
    expect(latest).not.toHaveBeenCalled();
    fireEvent.click(
      await slot.findByRole("button", { name: "Параметры запроса Codex" }),
    );
    expect(
      await slot.findByText(/Измеренного запроса через этот пул ещё нет/),
    ).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Обновить" }));
    expect(await slot.findByText(/^codex_exec\/0\.172\.0/)).toBeTruthy();
    expect(
      slot.getByText(/Последний запрос через этот пул.*HTTP 200/),
    ).toBeTruthy();
    expect(slot.queryByText("<ID сессии Codex>")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Обновить" }));
    expect(
      await slot.findByText(/Значение по умолчанию HTTP-клиента пула/),
    ).toBeTruthy();
    expect(slot.getByText("Не задано в запросе пула")).toBeTruthy();
  });

  it("opens the global branding switch in Advanced and preserves unrelated settings", async () => {
    const system: Awaited<
      ReturnType<ReturnType<typeof useSdk>["system"]["config"]>
    > = {
      serverId: "server-test",
      routes: [],
      serverAccess: {
        providers: [],
        effectiveUrl: null,
        urlSource: null,
        localNetwork: {
          bindHost: "127.0.0.1",
          addresses: [],
          listenerError: null,
        },
      },
      generalSettings: {
        showKeyboardHints: true,
        steerActiveThreadOnEnter: true,
        terminalCopyOnSelect: true,
        confirmThreadArchive: true,
        confirmDesktopQuit: true,
        showDiagnosticEvents: false,
        keepHistoryAfterContextClear: false,
        summarizeShellCommands: true,
        resumeThreadsAfterRestart: false,
        providerOrder: [],
        defaultProviderId: null,
        providerCompletedTurnDisplay: {},
        streamerMode: false,
        omitProviderClientBranding: true,
        allowFastServiceTier: true,
        telemetryEnabled: true,
        managedBranchPrefix: "bb/",
        idleProviderSessionTimeoutMinutes: 30,
        machineServerUrl: null,
        machineGitCredentialsEnabled: true,
        serverAccessOrder: [],
        localNetworkEnabled: false,
        onboardingCompletedAt: null,
        earlyAdopter: false,
      },
      keybindings: [],
      defaultKeybindings: [],
      keybindingOverrides: [],
      experiments: {
        compactExpiredCache: false,
        serverMove: false,
        performanceDiagnostics: false,
        pluginUpdates: false,
        serverRoutes: false,
      },
      performanceDiagnosticsAvailable: false,
      appearance: {
        themeId: "default",
        customCss: null,
        faviconColor: "default",
        resolvedCodeTheme: { dark: "default", light: "default", files: {} },
      },
      customThemes: [],
      pluginThemes: [],
      featureFlags: {
        placeholder: false,
        initiatorTelemetry: true,
        timelineWindowEventBudget: 1500,
      },
      hostDaemonPort: null,
      localHelperPorts: [],
      serverUrl: "http://localhost:38886",
      primaryHostId: null,
      primaryHostPlatform: null,
      voiceTranscriptionEnabled: false,
      dataDir: "/tmp/bb-test",
    };
    const update = vi.fn(async () => ({
      ...system.generalSettings,
      omitProviderClientBranding: false,
    }));
    const slot = renderSlot(
      app.settingsSections[0]!,
      {},
      {
        sdk: {
          system: { config: async () => system, updateGeneralSettings: update },
        },
        rpc: {
          "status.get": () => status([]),
          "config.get": () => config(),
          "request.latest": (provider: unknown) =>
            provider === "antigravity"
              ? {
                  sentAt: 1_800_000_000_000,
                  status: 200,
                  values: { "X-Goog-Api-Client": "observed-client" },
                }
              : null,
        },
      },
    );
    const name = "Не передавать имя BB";
    for (const provider of ["Claude", "Codex", "Antigravity"]) {
      const trigger = await slot.findByRole("button", {
        name: `Параметры запроса ${provider}`,
      });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    }
    expect(slot.queryByText("originator")).toBeNull();
    for (const provider of ["Claude", "Codex", "Antigravity"]) {
      fireEvent.click(
        slot.getByRole("button", {
          name: `Параметры запроса ${provider}`,
        }),
      );
    }
    expect(
      await slot.findByText(/Для старого клиента пул опускает originator/),
    ).toBeTruthy();
    expect(slot.getByText(/claude-cli.*sdk-ts/)).toBeTruthy();
    expect(slot.getByText("<ID выбранного аккаунта ChatGPT>")).toBeTruthy();
    expect(slot.getByText("2023-06-01")).toBeTruthy();
    expect(slot.getByText("x-stainless-runtime-version")).toBeTruthy();
    expect(slot.getByText("system: cc_entrypoint")).toBeTruthy();
    expect(slot.getByText("sdk-ts")).toBeTruthy();
    expect(slot.getByText("metadata.user_id")).toBeTruthy();
    expect(slot.getByRole("heading", { name: "Antigravity" })).toBeTruthy();
    expect(slot.getByText("Не передаётся")).toBeTruthy();
    expect(await slot.findByText("observed-client")).toBeTruthy();
    expect(slot.rpcCalls).toContainEqual({
      method: "request.latest",
      input: "antigravity",
    });
    expect(slot.queryByRole("switch", { name })).toBeNull();
    fireEvent.click(await slot.findByText("Advanced"));
    expect(
      slot.getAllByText(/Параметры показаны для новых сессий/),
    ).toHaveLength(1);
    const control = await slot.findByRole("switch", { name });
    await waitFor(() =>
      expect(control.getAttribute("aria-checked")).toBe("true"),
    );
    fireEvent.click(control);
    await waitFor(() =>
      expect(control.getAttribute("aria-checked")).toBe("false"),
    );
    expect(slot.getByText("bb")).toBeTruthy();
    expect(slot.getByText(/bb\/<версия CLI>/)).toBeTruthy();
    expect(slot.getByText(/claude-cli.*sdk-cli/)).toBeTruthy();
    expect(slot.getByText("sdk-cli")).toBeTruthy();
    expect(slot.getByText('name="bb", version="1.0.0"')).toBeTruthy();
    expect(update).toHaveBeenCalledWith({
      ...system.generalSettings,
      omitProviderClientBranding: false,
    });
  });

  it("renders cached accounts as refreshing until live status arrives, then caches it", async () => {
    window.localStorage.setItem(
      STATUS_CACHE_KEY,
      JSON.stringify(
        status([account({ limitWindows: [claudeWindow("primary", 0.21)] })]),
      ),
    );
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    expect(slot.getByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("21%")).toBeTruthy();
    expect(slot.getByText("refreshing usage…")).toBeTruthy();
    expect(slot.getByText(/· refreshing…$/)).toBeTruthy();
    expect(slot.queryByText("Loading…")).toBeNull();
    expect(slot.queryByText("No accounts in the pool")).toBeNull();
    live.resolve(
      status([account({ limitWindows: [claudeWindow("primary", 0.6)] })]),
    );
    expect(await slot.findByText("60%")).toBeTruthy();
    expect(slot.queryByText("refreshing usage…")).toBeNull();
    expect(slot.queryByText(/· refreshing…$/)).toBeNull();
    const cached = JSON.parse(
      window.localStorage.getItem(STATUS_CACHE_KEY) ?? "null",
    ) as PoolStatus;
    expect(cached.accounts[0]?.limitWindows[0]?.utilization).toBe(0.6);
  });

  it("ignores a malformed status cache and shows the loading state", async () => {
    window.localStorage.setItem(STATUS_CACHE_KEY, '{"accounts":"nope"}');
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    expect(slot.getAllByText("Loading…")).toHaveLength(3);
    live.resolve(status());
    expect(await slot.findByText("person@example.com")).toBeTruthy();
  });

  it("marks a row as refreshing while its usage refresh is in flight", async () => {
    const refresh = deferred<{ account: null }>();
    const slot = render([account()], {
      "account.refreshUsage": () => refresh.promise,
    });
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "person@example.com actions" }),
    );
    fireEvent.click(await slot.findByText("Refresh usage"));
    expect(await slot.findByText("refreshing usage…")).toBeTruthy();
    refresh.resolve({ account: null });
    await waitFor(() =>
      expect(slot.queryByText("refreshing usage…")).toBeNull(),
    );
  });

  it("renders only the windows a Claude account reports and an unobserved Fable slot as an em dash", async () => {
    const slot = render([
      account({ limitWindows: [claudeWindow("secondary", 0.3)] }),
    ]);
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("7D")).toBeTruthy();
    expect(slot.getByText("30%")).toBeTruthy();
    expect(slot.queryByText("5H")).toBeNull();
    expect(slot.getByText("FABLE")).toBeTruthy();
    expect(slot.getAllByText("—")).toHaveLength(1);
    expect(
      slot.getByText("Hub accepting · 2 in flight · used by bee"),
    ).toBeTruthy();
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("7 day")).toBeTruthy();
    expect(slot.queryByText("Weekly")).toBeNull();
    expect(slot.queryByText("5 hour")).toBeNull();
  });

  it("renders a Claude account with no observed windows as empty 5H and 7D slots", async () => {
    const slot = render([account({ limitWindows: [] })]);
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("5H")).toBeTruthy();
    expect(slot.getByText("7D")).toBeTruthy();
    expect(slot.queryByText("LIMIT")).toBeNull();
    expect(slot.getAllByText("—")).toHaveLength(3);
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("5 hour")).toBeTruthy();
    expect(slot.getByText("7 day")).toBeTruthy();
    expect(slot.queryByText("No usage limits observed yet.")).toBeNull();
  });

  it("keeps the quota slots visible at mobile widths", async () => {
    const slot = render();
    const group = (await slot.findByText("5H")).parentElement?.parentElement;
    expect(group).toBeTruthy();
    expect(group?.className).not.toMatch(/(^|\s)hidden(\s|$)/u);
  });

  it("counts down each reported reset independently until the deadline", async () => {
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      vi.setSystemTime(now);
      const slot = render([
        account({
          limitWindows: [
            claudeWindow("primary", 0.2, { resetAt: now + 60_000 }),
            claudeWindow("secondary", 0.4, { resetAt: now + 49 * 3_600_000 }),
          ],
        }),
      ]);
      expect(await slot.findByText("До сброса")).toBeTruthy();
      expect(slot.getByText("1 мин").parentElement?.textContent).toMatch(/5H/);
      expect(slot.getByText("2 д 1 ч").parentElement?.textContent).toMatch(
        /7D/,
      );
      act(() => vi.advanceTimersByTime(60_000));
      expect(slot.getByText("0 мин")).toBeTruthy();
      expect(slot.getByText("2 д 0 ч")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dates an exhausted account by its refused window, not one past the threshold", async () => {
    const slot = render([
      account({
        status: "exhausted",
        limitWindows: [
          claudeWindow("primary", 1, {
            status: "rejected",
            resetAt: Date.now() + 2 * 60 * 60 * 1_000,
          }),
          claudeWindow("secondary", 0.99, {
            status: "allowed",
            resetAt: Date.now() + 6 * 24 * 60 * 60 * 1_000,
          }),
        ],
      }),
    ]);
    expect(await slot.findByText("Exhausted · resets in 2h 0m")).toBeTruthy();
  });

  it("renders only the windows a Codex account reports and no Fable slot", async () => {
    const blockingResetAt = Date.now() + 6 * 24 * 60 * 60 * 1_000;
    const slot = render([
      account({
        id: "22222222-2222-4222-8222-222222222222",
        provider: "codex",
        label: "pro@example.com",
        codexAccountId: "chatgpt-account",
        status: "exhausted",
        limitWindows: [
          {
            slot: "primary",
            windowMinutes: 10_080,
            utilization: 1,
            resetAt: blockingResetAt,
            status: "rejected",
            observedAt: 1,
            source: "usage",
          },
        ],
      }),
    ]);
    expect(await slot.findByText("pro@example.com")).toBeTruthy();
    expect(slot.getByText("7D")).toBeTruthy();
    expect(slot.getByText("100%")).toBeTruthy();
    expect(slot.getByText("6 д 0 ч").parentElement?.textContent).toMatch(/7D/);
    expect(slot.queryByText("5H")).toBeNull();
    expect(slot.queryByText("FABLE")).toBeNull();
    expect(
      slot.getByText(
        `Exhausted · resets ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(blockingResetAt)}`,
      ),
    ).toBeTruthy();
    fireEvent.click(
      await slot.findByRole("button", { name: "Open pro@example.com details" }),
    );
    expect(await slot.findByText("Weekly")).toBeTruthy();
    expect(slot.queryByText("5 hour")).toBeNull();
    expect(slot.queryByText("7 day")).toBeNull();
  });

  it.each([
    {
      action: "Disable",
      method: "account.disable",
      input: { id: account().id },
    },
    {
      action: "Refresh usage",
      method: "account.refreshUsage",
      input: { accountId: account().id },
    },
  ])(
    "dispatches $action to its RPC contract",
    async ({ action, method, input }) => {
      const slot = render([account()], {
        [method]: () => ({ account: null }),
      });
      fireEvent.pointerDown(
        await slot.findByRole("button", { name: "person@example.com actions" }),
      );
      fireEvent.click(await slot.findByText(action));
      expect(slot.rpcCalls).toContainEqual({ method, input });
    },
  );

  it.each(["claude", "codex", "antigravity"] as const)(
    "toggles a %s account from its row without opening details",
    async (provider) => {
      const current = account({ provider });
      const slot = render([current], {
        "account.disable": () => {
          current.enabled = false;
          return current;
        },
        "account.enable": () => {
          current.enabled = true;
          return current;
        },
      });
      const toggle = await slot.findByRole("switch", {
        name: `Use account ${current.label}`,
      });
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(toggle.getAttribute("aria-checked")).toBe("false"),
      );
      fireEvent.click(toggle);
      await waitFor(() =>
        expect(toggle.getAttribute("aria-checked")).toBe("true"),
      );
      expect(slot.rpcCalls).toContainEqual({
        method: "account.disable",
        input: { id: current.id },
      });
      expect(slot.rpcCalls).toContainEqual({
        method: "account.enable",
        input: { id: current.id },
      });
      expect(slot.queryByRole("dialog")).toBeNull();
    },
  );

  it("shows the public proxy address in account details and saves a replacement", async () => {
    const current = account({
      proxy: {
        scheme: "socks5",
        host: "proxy.invalid:1080",
        authenticated: true,
      },
    });
    const slot = render([current], {
      "account.setProxy": () => current,
      "account.saveProxyFields": () => current,
      "account.proxyExit": () => ({ ip: "192.0.2.1", country: "NL" }),
      "account.checkProxyFields": () => ({
        connected: true,
        status: 403,
        elapsedMs: 15,
        message: "Ответ получен.",
      }),
    });
    const country = await slot.findByText("Нидерланды");
    expect(country.querySelector("img")?.getAttribute("src")).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(country.parentElement?.textContent).toBe(
      "Прокси · Нидерланды · 192.0.2.1",
    );
    expect(
      slot.rpcCalls.filter((call) => call.method === "account.proxyExit"),
    ).toHaveLength(1);
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("socks5://proxy.invalid:1080")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "person@example.com actions" }),
    );
    fireEvent.click(await slot.findByText("Set proxy…"));
    const host = await slot.findByLabelText("IP или хост");
    expect(host).toHaveProperty("value", "proxy.invalid");
    expect(slot.getByLabelText("Порт")).toHaveProperty("value", "1080");
    expect(slot.getByLabelText("Пароль")).toHaveProperty(
      "placeholder",
      "••••••••",
    );
    expect(slot.getByLabelText("Логин")).toHaveProperty("type", "password");
    fireEvent.click(slot.getByRole("button", { name: "Проверить соединение" }));
    expect(await slot.findByText(/Ответ получен.*HTTP 403/u)).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Пароль"), {
      target: { value: "new pass" },
    });
    expect(slot.queryByText(/Ответ получен/u)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    expect(slot.rpcCalls).toContainEqual({
      method: "account.saveProxyFields",
      input: {
        id: current.id,
        fields: {
          scheme: "socks5",
          host: "proxy.invalid",
          port: "1080",
          user: null,
          password: "new pass",
        },
      },
    });
    await waitFor(() =>
      expect(slot.queryByRole("dialog", { name: "Set proxy" })).toBeNull(),
    );
  });

  it("shows an unreadable proxy and removes it from the compact drawer", async () => {
    mockCompactViewport(true);
    const current = account({ proxyUnreadable: true });
    const slot = render([current], { "account.setProxy": () => account() });
    const details = await slot.findByRole("button", {
      name: "Open person@example.com details",
    });
    fireEvent.click(details);
    expect(await slot.findByText("unreadable")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    const actions = await slot.findByRole("button", {
      name: "person@example.com actions",
    });
    fireEvent.click(actions);
    fireEvent.click(await slot.findByText("Set proxy…"));
    expect(await slot.findByLabelText("IP или хост")).toHaveProperty(
      "value",
      "",
    );
    expect(actions.closest('[inert], [aria-hidden="true"]')).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Remove proxy" }));
    expect(slot.rpcCalls).toContainEqual({
      method: "account.setProxy",
      input: { id: current.id, proxy: null },
    });
  });

  it.each([
    {
      provider: "claude",
      kind: "oauth",
      action: "Sign out",
      title: "Sign out of",
    },
    {
      provider: "codex",
      kind: "oauth",
      action: "Sign out",
      title: "Sign out of",
    },
    {
      provider: "antigravity",
      kind: "oauth",
      action: "Sign out",
      title: "Sign out of",
    },
    { provider: "claude", kind: "api-key", action: "Remove", title: "Remove" },
  ] as const)(
    "confirms $action for $provider $kind before removing credentials",
    async ({ provider, kind, action, title }) => {
      const slot = render([account({ provider, kind })], {
        "account.remove": () => ({ removed: true }),
      });
      fireEvent.pointerDown(
        await slot.findByRole("button", { name: "person@example.com actions" }),
      );
      fireEvent.click(await slot.findByText(action));
      expect(
        await slot.findByText(`${title} person@example.com?`),
      ).toBeTruthy();
      expect(
        slot.rpcCalls.some((call) => call.method === "account.remove"),
      ).toBe(false);
      fireEvent.click(slot.getByRole("button", { name: action }));
      expect(slot.rpcCalls).toContainEqual({
        method: "account.remove",
        input: { id: account().id },
      });
    },
  );

  it("opens the correct provider sign-in flow from each Add account menu", async () => {
    const slot = render([], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize",
      }),
      "codexLogin.start": () => ({
        sessionId: "33333333-3333-4333-8333-333333333333",
        verificationUri: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresAt: Date.now() + 600_000,
        intervalMs: 60_000,
      }),
    });
    const addButtons = await slot.findAllByRole("button", {
      name: "Add account",
    });
    fireEvent.pointerDown(addButtons[0]!);
    fireEvent.click(
      await slot.findByText("Sign in to Claude", { selector: "span.block" }),
    );
    for (const [label, value] of [
      ["IP или хост", "proxy.invalid"],
      ["Порт", "3128"],
      ["Логин", "user"],
      ["Пароль", "pass"],
    ] as const) {
      fireEvent.change(await slot.findByLabelText(label), {
        target: { value },
      });
    }
    fireEvent.click(slot.getByRole("button", { name: "Continue" }));
    expect(slot.rpcCalls).toContainEqual({
      method: "login.start",
      input: {
        kind: "add",
        label: null,
        priority: 100,
        proxy: "http://user:pass@proxy.invalid:3128",
      },
    });
    expect(
      await slot.findByLabelText("Claude authorization code"),
    ).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    fireEvent.pointerDown(addButtons[1]!);
    fireEvent.click(
      await slot.findByText("Sign in to Codex", { selector: "span.block" }),
    );
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    expect(
      (await slot.findByLabelText("Codex user code")).textContent,
    ).toContain("ABCD-1234");
  });

  it("signs an existing account in again in place and completes into it", async () => {
    const slot = render([account({ label: "Reserve", enabled: false })], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize?state=state",
      }),
      "login.complete": () => account({ label: "Reserve", enabled: false }),
    });
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "Reserve actions" }),
    );
    fireEvent.click(await slot.findByText("Sign in again…"));
    expect(
      await slot.findByRole("dialog", { name: "Sign in again to Reserve" }),
    ).toBeTruthy();
    expect(slot.rpcCalls).toContainEqual({
      method: "login.start",
      input: { kind: "relogin", accountId: account().id },
    });
    fireEvent.change(slot.getByLabelText("Claude authorization code"), {
      target: { value: "code#state" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Complete" }));
    expect(await slot.findByText("Signed in again to Reserve")).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Add another" })).toBeNull();
  });

  it("uses the Google sign-in flow from the Antigravity account menu", async () => {
    const added = account({ provider: "antigravity", label: "Google account" });
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const redirect = "http://localhost:1234/callback?code=example&state=state";
    const slot = render([account()], {
      "antigravityLogin.start": () => ({
        sessionId,
        authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      }),
      "antigravityLogin.complete": () => added,
    });
    const heading = await slot.findByRole("heading", { name: "Antigravity" });
    const section = within(heading.closest("section")!);
    fireEvent.pointerDown(section.getByRole("button", { name: "Add account" }));
    fireEvent.click(
      await slot.findByText("Войти в Antigravity", { selector: "span.block" }),
    );
    expect(slot.queryByText("Add API key…")).toBeNull();
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    const input = await slot.findByLabelText("URL перенаправления Antigravity");
    expect(
      slot.getByText(/На localhost может появиться ошибка подключения/),
    ).toBeTruthy();
    fireEvent.change(input, { target: { value: redirect } });
    fireEvent.click(slot.getByRole("button", { name: "Завершить вход" }));
    expect(
      await slot.findByText(
        "Аккаунт добавлен. Данные о квотах обновятся автоматически.",
      ),
    ).toBeTruthy();
    expect(slot.rpcCalls).toContainEqual({
      method: "antigravityLogin.start",
      input: { kind: "add", label: null, priority: 100 },
    });
    expect(slot.rpcCalls).toContainEqual({
      method: "antigravityLogin.complete",
      input: { sessionId, pasted: redirect },
    });
  });

  it("shows a refused Claude re-login inside the sign-in dialog", async () => {
    const refusal =
      "This login is for spouse@example.com, not person@example.com.";
    const slot = render([account()], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize?state=state",
      }),
      "login.complete": () => {
        throw new Error(refusal);
      },
    });
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "person@example.com actions" }),
    );
    fireEvent.click(await slot.findByText("Sign in again…"));
    fireEvent.change(await slot.findByLabelText("Claude authorization code"), {
      target: { value: "code#state" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Complete" }));
    const dialog = await slot.findByRole("dialog", {
      name: "Sign in again to person@example.com",
    });
    await waitFor(() => expect(dialog.textContent).toContain(refusal));
    expect(
      slot.getByRole("button", { name: "Complete" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(slot.getByRole("button", { name: "Start again" })).toBeTruthy();
  });

  it.each([
    ["claude", "Claude"],
    ["codex", "Codex"],
    ["antigravity", "Antigravity"],
  ] as const)(
    "persists %s routing from the section switch",
    async (provider, title) => {
      const slot = render([account()], {
        "routing.set": () => ({ provider, enabled: false }),
      });
      fireEvent.click(
        await slot.findByRole("switch", { name: `Route ${title} threads` }),
      );
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "routing.set",
          input: { provider, enabled: false },
        }),
      );
    },
  );

  it("edits Advanced config fields and shows URL validation inline", async () => {
    const nextConfig = config({
      anthropicUpstreamBaseUrl: "https://proxy.example.com",
    });
    const slot = render([account()], {
      "config.set": () => nextConfig,
    });
    expect(slot.queryByRole("combobox", { name: "Режим ротации" })).toBeNull();
    fireEvent.click(await slot.findByRole("button", { name: "Advanced" }));
    expect(
      await slot.findByRole("combobox", { name: "Режим ротации" }),
    ).toBeTruthy();
    const anthropic = await slot.findByLabelText("Anthropic upstream base URL");
    if (!(anthropic instanceof HTMLInputElement)) {
      throw new Error("Expected the Anthropic config field to be an input.");
    }
    await waitFor(() =>
      expect(anthropic.value).toBe("https://api.anthropic.com"),
    );
    expect(slot.getByLabelText("Codex upstream base URL")).toBeTruthy();
    expect(slot.getByLabelText("Quota switch threshold")).toBeTruthy();

    fireEvent.change(anthropic, { target: { value: "ftp://invalid.example" } });
    fireEvent.blur(anthropic);
    expect(await slot.findByText("Must be an HTTP or HTTPS URL.")).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "config.set")).toBe(
      false,
    );

    fireEvent.change(anthropic, {
      target: { value: "https://proxy.example.com" },
    });
    fireEvent.blur(anthropic);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { anthropicUpstreamBaseUrl: "https://proxy.example.com" },
      }),
    );
  });

  it("shows every observed family bucket in the detail dialog", async () => {
    const fable = {
      utilization: 0.91,
      resetAt: Date.now() + 3_600_000,
      status: null,
      observedAt: 1,
      source: "usage" as const,
    };
    const slot = render([
      account({
        familyWeekly: {
          fable,
          sonnet: null,
          opus: { ...fable, utilization: 0.2 },
          haiku: null,
          other: null,
        },
      }),
    ]);
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Open person@example.com details",
      }),
    );
    expect(await slot.findByText("Fable 7 day")).toBeTruthy();
    expect(slot.getByText("Opus 7 day")).toBeTruthy();
  });

  it("shows the authoritative Antigravity summary with remaining percentages and resets", async () => {
    const observed = {
      utilization: 0,
      resetAt: null,
      status: null,
      observedAt: Date.now(),
      source: "usage" as const,
    };
    const slot = render([
      account({
        provider: "antigravity",
        limitWindows: [],
        familyWeekly: {
          ...account().familyWeekly,
          "antigravity:quota:gemini-5h": {
            ...observed,
            utilization: 0.12718,
            resetAt: Date.now() + 3600000,
          },
          "antigravity:quota:gemini-weekly": {
            ...observed,
            utilization: 0.04005,
            resetAt: Date.now() + 86400000,
          },
          "antigravity:quota:3p-5h": observed,
          "antigravity:quota:3p-weekly": observed,
        },
      }),
    ]);
    const row = await slot.findByRole("button", {
      name: "Open person@example.com",
    });
    const summary = within(
      within(row).getByRole("table", { name: "Остаток квоты Antigravity" }),
    );
    expect(summary.getAllByRole("row")).toHaveLength(3);
    expect(summary.getByRole("columnheader", { name: "Остаток" })).toBeTruthy();
    expect(
      summary.getByRole("cell", { name: "Gemini · 5 ч: 87% осталось" })
        .textContent,
    ).toBe("87%");
    expect(
      summary.getByRole("cell", { name: "Gemini · 7 д: 96% осталось" })
        .textContent,
    ).toBe("96%");
    expect(
      summary.getByRole("cell", { name: "Claude/GPT · 5 ч: 100% осталось" })
        .title,
    ).toBe("Сброс не указан");
    expect(summary.getAllByText("100%")).toHaveLength(2);
    fireEvent.click(row);
    const dialog = within(await slot.findByRole("dialog"));
    expect(dialog.getByText("Claude/GPT · 5 ч")).toBeTruthy();
    expect(dialog.getByText("Claude/GPT · 7 д")).toBeTruthy();
    expect(dialog.getAllByText(/100% осталось/)).toHaveLength(2);
  });

  it("shows separate Antigravity quotas for exact models", async () => {
    const observation = {
      utilization: 0.41,
      resetAt: null,
      status: null,
      observedAt: 1,
      source: "usage" as const,
    };
    const slot = render([
      account({
        provider: "antigravity",
        limitWindows: [],
        familyWeekly: {
          ...account().familyWeekly,
          "antigravity:gemini-3-pro-high": observation,
          "antigravity:gemini-3-pro-low": { ...observation, utilization: 0.72 },
          "antigravity:gemini-3-flash": null,
        },
      }),
    ]);
    const row = await slot.findByRole("button", {
      name: "Open person@example.com",
    });
    expect(within(row).getByText("gemini-3-pro-high")).toBeTruthy();
    fireEvent.click(row);
    const dialog = within(await slot.findByRole("dialog"));
    for (const [model, usage] of [
      ["gemini-3-pro-high", "41%"],
      ["gemini-3-pro-low", "72%"],
    ]) {
      expect(dialog.getByText(model!).parentElement?.textContent).toContain(
        usage,
      );
    }
    expect(dialog.queryByText(/7 day|5 hour|fable|gemini-3-flash/i)).toBeNull();
  });

  it("shows the email beside a display-name label in the row and detail dialog", async () => {
    const slot = render([
      account({ label: "Person Example", email: "person@example.com" }),
      account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Claude API key",
        email: null,
      }),
    ]);
    expect(await slot.findByText("Person Example")).toBeTruthy();
    expect(slot.getAllByText("person@example.com")).toHaveLength(1);
    fireEvent.click(
      slot.getByRole("button", { name: "Open Person Example details" }),
    );
    expect(await slot.findByText("Email")).toBeTruthy();
    expect(slot.getAllByText("person@example.com")).toHaveLength(2);
  });

  function codexLoginStart() {
    return {
      sessionId: "33333333-3333-4333-8333-333333333333",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      expiresAt: Date.now() + 600_000,
      intervalMs: 60_000,
    };
  }

  function mockCompactViewport(matches: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 767px)" && matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
  }

  it("names the sign-in dialog once and keeps the step instructions", async () => {
    const slot = render([], { "codexLogin.start": codexLoginStart });
    fireEvent.click(
      await slot.findByRole("button", { name: "Sign in to Codex" }),
    );
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    const dialog = await slot.findByRole("dialog", {
      name: "Sign in to Codex",
    });
    expect(
      slot.getAllByRole("heading", { name: "Sign in to Codex" }),
    ).toHaveLength(1);
    expect(dialog.textContent).toContain(
      "Open the verification page, sign in to ChatGPT, and enter this code.",
    );
    expect(
      (await slot.findByLabelText("Codex user code")).textContent,
    ).toContain("ABCD-1234");
    expect(slot.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it.each([false, true])(
    "cancels the pending sign-in from the header close with compact viewport %s",
    async (compact) => {
      mockCompactViewport(compact);
      const slot = render([], {
        "codexLogin.start": codexLoginStart,
        "codexLogin.poll": () => ({ status: "pending" }),
        "codexLogin.cancel": () => ({ cancelled: true }),
      });
      fireEvent.click(
        await slot.findByRole("button", { name: "Sign in to Codex" }),
      );
      fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
      await slot.findByLabelText("Codex user code");
      fireEvent.click(slot.getByRole("button", { name: "Close" }));
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "codexLogin.cancel",
          input: { sessionId: codexLoginStart().sessionId },
        }),
      );
      await waitFor(() =>
        expect(slot.queryByRole("dialog", { name: "Sign in to Codex" })).toBe(
          null,
        ),
      );
      const polls = () =>
        slot.rpcCalls.filter((call) => call.method === "codexLogin.poll")
          .length;
      const settled = polls();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(polls()).toBe(settled);
    },
  );

  it("does not claim success when copying the device code fails", async () => {
    const copy = deferred<boolean>();
    const slot = render(
      [],
      { "codexLogin.start": codexLoginStart },
      () => copy.promise,
    );
    fireEvent.click(
      await slot.findByRole("button", { name: "Sign in to Codex" }),
    );
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    const button = await slot.findByRole("button", {
      name: "Copy Codex sign-in code",
    });
    fireEvent.click(button);
    expect(slot.inspection.experimental_clipboardWrites).toEqual([
      { text: "ABCD-1234" },
    ]);
    await act(async () => copy.resolve(false));
    expect(window.getSelection()?.toString()).toBe("ABCD-1234");
    expect(slot.queryByText("Sign-in code copied")).toBeNull();
    expect(button.querySelector('[data-icon="Check"]')).toBeNull();
  });

  it("does not claim success when copying the authorization URL fails", async () => {
    const copy = deferred<boolean>();
    const slot = render(
      [],
      { "codexLogin.start": codexLoginStart },
      () => copy.promise,
    );
    fireEvent.click(
      await slot.findByRole("button", { name: "Sign in to Codex" }),
    );
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    const button = await slot.findByRole("button", {
      name: "Copy Codex authorization URL",
    });
    fireEvent.click(button);
    expect(slot.inspection.experimental_clipboardWrites).toEqual([
      { text: "https://auth.openai.com/codex/device" },
    ]);
    await act(async () => copy.resolve(false));
    const input = slot.getByRole("textbox", {
      name: "Codex authorization URL",
    }) as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(button.textContent).not.toContain("Copied");
    expect(slot.queryByText("Authorization URL copied")).toBeNull();
  });

  it("keeps polling and the close action working after copying the code", async () => {
    const copy = deferred<boolean>();
    const slot = render(
      [],
      {
        "codexLogin.start": codexLoginStart,
        "codexLogin.poll": () => ({ status: "pending" }),
        "codexLogin.cancel": () => ({ cancelled: true }),
      },
      () => copy.promise,
    );
    fireEvent.click(
      await slot.findByRole("button", { name: "Sign in to Codex" }),
    );
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Copy Codex sign-in code" }),
    );
    expect(slot.inspection.experimental_clipboardWrites).toEqual([
      { text: "ABCD-1234" },
    ]);
    await act(async () => copy.resolve(true));
    expect(
      (await slot.findByRole("dialog", { name: "Sign in to Codex" }))
        .textContent,
    ).toContain("Waiting for you to authorize");
    fireEvent.click(slot.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "codexLogin.cancel",
        input: { sessionId: codexLoginStart().sessionId },
      }),
    );
  });

  it("offers a fresh Codex login after device-code polling fails", async () => {
    let starts = 0;
    const slot = render([], {
      "codexLogin.start": () => {
        starts += 1;
        return {
          sessionId: "33333333-3333-4333-8333-333333333333",
          verificationUri: "https://auth.openai.com/codex/device",
          userCode: "ABCD-1234",
          expiresAt: Date.now() + 600_000,
          intervalMs: 1,
        };
      },
      "codexLogin.poll": () => ({ status: "error", message: "Code expired." }),
    });
    fireEvent.click(
      await slot.findByRole("button", { name: "Sign in to Codex" }),
    );
    fireEvent.click(await slot.findByRole("button", { name: "Continue" }));
    fireEvent.click(await slot.findByRole("button", { name: "Start again" }));
    await waitFor(() => expect(starts).toBe(2));
  });
  it.each(["claude", "codex"] as const)(
    "reorders %s accounts with the keyboard and persists the displayed order",
    async (provider) => {
      measureAccountRows();
      const first = account({ label: "First", provider });
      const second = account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Second",
        provider,
      });
      const other = account({
        id: "33333333-3333-4333-8333-333333333333",
        provider: provider === "claude" ? "codex" : "claude",
        label: "Other",
      });
      const accounts = [first, second, other];
      let finishSave = () => {};
      const slot = render(accounts, {
        "account.reorder": () =>
          new Promise<null>((resolve) => {
            finishSave = () => {
              accounts.splice(0, 2, second, first);
              resolve(null);
            };
          }),
      });
      const handle = await slot.findByRole("button", { name: "Reorder First" });
      await keyboardMove(handle);
      fireEvent.keyDown(document, { code: "Space" });
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "account.reorder",
          input: { provider, accountIds: [second.id, first.id] },
        }),
      );
      const providerOrder = () =>
        slot
          .getAllByRole("button", { name: /Reorder (First|Second)/ })
          .map((button) => button.getAttribute("aria-label"));
      expect(providerOrder()).toEqual(["Reorder Second", "Reorder First"]);
      expect(handle.hasAttribute("disabled")).toBe(true);
      finishSave();
      await waitFor(() => expect(handle.hasAttribute("disabled")).toBe(false));
      expect(providerOrder()).toEqual(["Reorder Second", "Reorder First"]);
      expect(
        slot
          .getByRole("button", { name: "Reorder Other" })
          .hasAttribute("disabled"),
      ).toBe(true);
    },
  );

  it("restores the displayed order and reports a rejected reorder", async () => {
    measureAccountRows();
    const slot = render(
      [
        account({ label: "First" }),
        account({
          id: "22222222-2222-4222-8222-222222222222",
          label: "Second",
        }),
      ],
      {
        "account.reorder": () => {
          throw new Error("Refresh the account list and try again.");
        },
      },
    );
    const handle = await slot.findByRole("button", { name: "Reorder First" });
    await keyboardMove(handle);
    fireEvent.keyDown(document, { code: "Space" });
    expect(
      await slot.findByText("Refresh the account list and try again."),
    ).toBeTruthy();
    expect(
      slot
        .getAllByRole("button", { name: /Reorder/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Reorder First", "Reorder Second"]);
    expect(handle.hasAttribute("disabled")).toBe(false);
  });

  it.each(["cancel", "unchanged"])(
    "does not save a %s drag",
    async (action) => {
      measureAccountRows();
      const slot = render([
        account({ label: "First" }),
        account({
          id: "22222222-2222-4222-8222-222222222222",
          label: "Second",
        }),
      ]);
      const handle = await slot.findByRole("button", { name: "Reorder First" });
      await keyboardMove(handle, action === "cancel" ? "ArrowDown" : "ArrowUp");
      fireEvent.keyDown(document, {
        code: action === "cancel" ? "Escape" : "Space",
      });
      await waitFor(() =>
        expect(handle.getAttribute("aria-pressed")).toBeNull(),
      );
      expect(
        slot.rpcCalls.filter((call) => call.method === "account.reorder"),
      ).toEqual([]);
      expect(
        slot
          .getAllByRole("button", { name: /Reorder/ })
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual(["Reorder First", "Reorder Second"]);
    },
  );
});
