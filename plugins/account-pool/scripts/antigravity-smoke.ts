import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createAccountPoolPlugin } from "../src/server.js";
import { AccountStore } from "../src/store.js";

const args = parseArgs({
  options: { binary: { type: "string" }, output: { type: "string" } },
});
if (!args.values.binary || !args.values.output)
  throw new Error(
    "Usage: tsx scripts/antigravity-smoke.ts --binary <agy> --output <report.json>",
  );
const executable = path.resolve(args.values.binary);
const results: object[] = [];

for (const omit of [true, false]) {
  const directory = await mkdtemp(path.join(tmpdir(), "bb-antigravity-smoke-"));
  await mkdir(path.join(directory, "workspace"));
  const outgoing: {
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }[] = [];
  const host = createFakePluginHost({
    pluginId: "account-pool",
    sdk: {
      hosts: { list: async () => [{ id: "smoke-host", name: "Smoke" }] },
      system: {
        config: async () => ({
          generalSettings: { omitProviderClientBranding: omit },
        }),
        providerStates: async () => ({ providers: [] }),
      },
    },
  });
  const model = "gemini-2.5-pro";
  const fetcher: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    assert.ok(url.startsWith("https://fake-google.invalid/"));
    if (url.endsWith("fetchAvailableModels"))
      return Response.json({
        models: {
          [model]: {
            displayName: "Local smoke model",
            maxTokens: 100000,
            maxOutputTokens: 8192,
            quotaInfo: { remainingFraction: 0.75 },
          },
        },
      });
    assert.ok(url.includes("streamGenerateContent"));
    assert.ok(init?.body instanceof ArrayBuffer);
    outgoing.push({
      headers: Object.fromEntries(new Headers(init.headers)),
      body: JSON.parse(Buffer.from(init.body).toString()),
    });
    return new Response(
      `data: ${JSON.stringify({
        response: {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "OK" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 1,
            candidatesTokenCount: 1,
            totalTokenCount: 2,
          },
        },
      })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  await createAccountPoolPlugin({
    fetch: fetcher,
    env: {},
    antigravityUpstreamBaseUrl: "https://fake-google.invalid",
  })(host.bb);
  const accounts = new AccountStore(
    host.bb.storage.kv,
    path.join(host.bb.storage.experimental_directory(), "accounts"),
  );
  await accounts.initialize();
  await accounts.add(
    {
      provider: "antigravity",
      kind: "oauth",
      label: "Smoke",
      email: "smoke@example.com",
      googleAccountId: "smoke",
      antigravityProjectId: "smoke-project",
      accountUuid: null,
      subscriptionType: "test",
      rateLimitTier: null,
      enabled: true,
      priority: 100,
    },
    {
      kind: "oauth",
      accessToken: "fake-google-token",
      refreshToken: "fake-refresh",
      expiresAt: Date.now() + 3600000,
    },
  );
  const service = host.harness.behavior.runService("hub");
  const server = http.createServer(async (request, response) => {
    try {
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(Buffer.from(chunk));
      const bytes = Buffer.concat(body);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined)
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const requestUrl = new URL(`http://127.0.0.1${request.url}`);
      const prefix = "/api/v1/plugins/account-pool/http";
      assert.ok(requestUrl.pathname.startsWith(`${prefix}/`));
      const result = await host.harness.behavior.fetchHttp(
        request.method ?? "GET",
        `${requestUrl.pathname.slice(prefix.length)}${requestUrl.search}`,
        {
          headers,
          ...(bytes.length ? { body: new Uint8Array(bytes).buffer } : {}),
        },
      );
      response.writeHead(result.status, Object.fromEntries(result.headers));
      const reader = result.body?.getReader();
      if (reader) {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          response.write(item.value);
        }
      }
      response.end();
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const entries = await host.harness.behavior.resolveProviderEnv(
    "acp-antigravity",
    {
      threadId: "smoke-thread",
      projectId: "smoke-project",
      hostId: "smoke-host",
    },
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: path.join(directory, "config"),
  };
  for (const entry of entries) {
    if (!entry.name.startsWith("AGY_LLM_GATEWAY_")) continue;
    env[entry.name] =
      typeof entry.value === "string"
        ? entry.value
        : `${origin}${entry.value.serverPath}`;
  }
  const child = spawn(
    executable,
    [
      "acp",
      "--gemini-dir",
      path.join(directory, "gemini"),
      "--app-data-dir",
      "data",
      "--disable-telemetry",
      "--cloud_code_endpoint",
      origin,
    ],
    {
      cwd: path.join(directory, "workspace"),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const text: string[] = [];
  const lines = createInterface({ input: child.stdout });
  let sequence = 0;
  lines.on("line", (line) => {
    const event = JSON.parse(line);
    const handler = pending.get(event.id);
    if (handler) {
      pending.delete(event.id);
      if (event.error) handler.reject(new Error(JSON.stringify(event.error)));
      else handler.resolve(event.result);
    }
    const update = event.params?.update;
    if (
      update?.sessionUpdate === "agent_message_chunk" &&
      update.content?.type === "text"
    )
      text.push(update.content.text);
  });
  child.stderr.resume();
  const exited = new Promise<void>((resolve) =>
    child.on("exit", () => {
      for (const handler of pending.values())
        handler.reject(new Error("Native agy exited before replying."));
      pending.clear();
      resolve();
    }),
  );
  child.on("error", (error) => {
    for (const handler of pending.values()) handler.reject(error);
  });
  const call = (method: string, params: object) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, 15000);
      pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  try {
    const initialized = await call("initialize", {
      protocolVersion: 1,
      ...(omit ? {} : { clientInfo: { name: "bb", version: "1.0.0" } }),
      clientCapabilities: {},
    });
    const session = await call("session/new", {
      cwd: path.join(directory, "workspace"),
      mcpServers: [],
    });
    assert.ok(
      session &&
        typeof session === "object" &&
        "sessionId" in session &&
        typeof session.sessionId === "string",
    );
    await call("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Reply OK" }],
    });
    assert.equal(text.join(""), "OK");
    assert.ok(outgoing.length >= 1);
    for (const actual of outgoing) {
      assert.equal(actual.headers.authorization, "Bearer fake-google-token");
      assert.equal(actual.headers.originator, undefined);
      assert.equal(actual.headers["x-goog-ext-525006001-bin"], undefined);
      assert.ok(
        !Object.values(actual.headers).some((value) =>
          /\bbb(?:[\s/;)]|$)/iu.test(value),
        ),
      );
      assert.equal(actual.body.project, "smoke-project");
    }
    const actual = outgoing[0]!;
    results.push({
      omitProviderClientBranding: omit,
      native: initialized,
      text: text.join(""),
      upstreamCalls: outgoing.length,
      headerNames: Object.keys(actual.headers),
      userAgent: actual.headers["user-agent"],
      optionalBbBrandingAbsent: true,
    });
  } finally {
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    } else child.kill();
    await exited;
    lines.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    service.controller.abort();
    await service.done;
    await host.harness.lifecycle.dispose();
  }
}
await writeFile(
  path.resolve(args.values.output),
  `${JSON.stringify({ dispatcher: "sdk-harness", poolGoogleRequests: false, results }, null, 2)}\n`,
);
console.log(
  `Native Antigravity gateway smoke passed for both branding settings. Report: ${path.resolve(args.values.output)}`,
);
