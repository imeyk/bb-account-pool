import http, { type RequestListener } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createAccountPoolPlugin } from "./server.js";
import { HubTokenStore } from "./store.js";
import {
  ParentAvailability,
  PARENT_TOKEN_ENV,
  PARENT_URL_ENV,
} from "./parent-pool.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function listening(handler: RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test port.");
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
}

it("keeps parent credentials off redirect targets for availability, generation and retry checks", async () => {
  let leaked = 0;
  const target = await listening((_request, response) => {
    leaked++;
    response.end("unexpected redirect");
  });
  const parent = await listening((_request, response) => {
    response.writeHead(307, { location: `${target}/capture` });
    response.end();
  });
  const parentToken = "p".repeat(43);
  const availability = new ParentAvailability({
    parent: { baseUrl: parent, token: parentToken },
    fetch,
    now: Date.now,
  });
  expect(await availability.get()).toEqual({
    claude: false,
    codex: false,
    antigravity: false,
  });
  const host = createFakePluginHost({
    pluginId: "account-pool",
    sdk: {
      hosts: { list: async () => [{ id: "local-host", name: "Local" }] },
      system: {
        config: async () => ({
          generalSettings: { omitProviderClientBranding: true },
        }),
        providerStates: async () => ({ providers: [] }),
      },
    },
  });
  const tokens = new HubTokenStore(
    path.join(host.bb.storage.experimental_directory(), "accounts"),
  );
  await tokens.initialize();
  const token = await tokens.forHost("local-host");
  await createAccountPoolPlugin({
    fetch,
    env: { [PARENT_URL_ENV]: parent, [PARENT_TOKEN_ENV]: parentToken },
  })(host.bb);
  const service = host.harness.behavior.runService("hub");
  cleanups.push(async () => {
    service.controller.abort();
    await service.done;
    await host.harness.lifecycle.dispose();
  });
  const generation = await host.harness.behavior.fetchHttp(
    "POST",
    "/antigravity/generate",
    {
      headers: {
        authorization: `Bearer ${token}.thread-one`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "gemini-pro", request: { contents: [] } }),
    },
  );
  expect(generation.status).toBe(502);
  await generation.text();
  const retry = await host.harness.behavior.fetchHttp(
    "GET",
    "/retry-availability?provider=antigravity&family=antigravity:gemini-pro",
    { headers: { authorization: `Bearer ${token}` } },
  );
  expect(await retry.json()).toMatchObject({ kind: "unavailable" });
  expect(leaked).toBe(0);
});
