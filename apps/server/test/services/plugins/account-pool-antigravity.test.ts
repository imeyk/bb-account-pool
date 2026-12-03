import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAppSettings, setAppSettings } from "@bb/db";
import { getRequestListener } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createTestAppHarness } from "../../helpers/test-app.js";

const binary = process.env.BB_TEST_ANTIGRAVITY_BIN;
const repository = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);
const googleToken = "antigravity-test-google-access";
const project = "antigravity-test-project";
const record = z.record(z.string(), z.unknown());

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing TCP address");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function stop(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const exited = once(child, "exit");
  process.kill(-child.pid, "SIGTERM");
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
  }, 2_000);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(!binary)(
  "native Antigravity through the BB plugin HTTP dispatcher",
  () => {
    it.each([true, false])(
      "routes a native ACP prompt with omitProviderClientBranding=%s",
      async (omit) => {
        const harness = await createTestAppHarness();
        const providerRequests: {
          path: string;
          headers: Record<string, string | string[] | undefined>;
          body: Record<string, unknown>;
        }[] = [];
        const inbound: {
          path: string;
          headers: Record<string, string | string[] | undefined>;
          status: number;
        }[] = [];
        const unexpected: string[] = [];
        const payload = {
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
        };
        const google = createServer(async (req, res) => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const text = Buffer.concat(chunks).toString();
          const path = req.url ?? "/";
          const json = (body: object) => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(body));
          };
          if (path === "/token")
            return json({
              access_token: googleToken,
              refresh_token: "antigravity-test-refresh",
              expires_in: 7200,
            });
          if (path === "/profile")
            return json({
              email: "native-test@example.com",
              sub: "antigravity-test-sub",
            });
          if (path === "/v1internal:loadCodeAssist")
            return json({
              cloudaicompanionProject: project,
              paidTier: { id: "pro" },
            });
          if (path.startsWith("/v1internal:fetchAvailableModels"))
            return json({
              models: {
                "gemini-2.5-pro": {
                  displayName: "Test Pro",
                  maxTokens: 200000,
                  maxOutputTokens: 8192,
                  quotaInfo: { remainingFraction: 1 },
                },
                "gemini-2.5-flash": {
                  displayName: "Test Flash",
                  maxTokens: 200000,
                  maxOutputTokens: 8192,
                  quotaInfo: { remainingFraction: 1 },
                },
              },
            });
          if (
            /^\/v1internal:(streamGenerateContent|generateContent)(\?|$)/u.test(
              path,
            )
          ) {
            providerRequests.push({
              path,
              headers: req.headers,
              body: record.parse(JSON.parse(text)),
            });
            if (path.startsWith("/v1internal:generateContent"))
              return json({ response: payload });
            res.setHeader("content-type", "text/event-stream");
            return res.end(
              `data: ${JSON.stringify({ response: payload })}\n\n`,
            );
          }
          unexpected.push(path);
          res.statusCode = 404;
          res.end("Unexpected fake Google endpoint");
        });
        const listener = getRequestListener(harness.app.fetch);
        const server = createServer((req, res) => {
          if (
            req.method === "POST" &&
            req.url?.includes("/http/antigravity/v1beta/models/")
          ) {
            const request = { path: req.url, headers: req.headers, status: 0 };
            inbound.push(request);
            res.once("finish", () => {
              request.status = res.statusCode;
            });
          }
          void listener(req, res);
        });
        let child: ChildProcess | undefined;
        try {
          const googleUrl = await listen(google);
          const baseUrl = await listen(server);
          harness.config.serverPort = Number(new URL(baseUrl).port);
          harness.pluginService.bindSdk({ baseUrl });
          setAppSettings(harness.db, {
            ...getAppSettings(harness.db),
            omitProviderClientBranding: omit,
          });
          const root = join(harness.config.dataDir, "antigravity-fixture");
          await mkdir(root);
          await writeFile(
            join(root, "package.json"),
            JSON.stringify({
              name: "bb-plugin-antigravity-smoke-pool",
              version: "0.0.0",
              bb: {
                name: "Antigravity native test",
                description: "Local native dispatcher test",
                branding: { icon: "Zap" },
                server: "./server.ts",
              },
            }),
          );
          const factory = pathToFileURL(
            join(repository, "plugins/account-pool/src/server.ts"),
          ).href;
          const zod = pathToFileURL(
            createRequire(import.meta.url).resolve("zod"),
          ).href;
          await writeFile(
            join(root, "server.ts"),
            `
        import { createAccountPoolPlugin } from ${JSON.stringify(factory)};
        import { z } from ${JSON.stringify(zod)};
        export default async function(bb) {
          let resolver;
          const contribute = bb.providers.experimental_contributeEnv.bind(bb.providers);
          bb.providers.experimental_contributeEnv = (id, resolve) => {
            if (id === "acp-antigravity") resolver = resolve;
            return contribute(id, resolve);
          };
          const localFetch = (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input.toString());
            if (url.origin !== ${JSON.stringify(googleUrl)}) throw new Error("Nonlocal fetch rejected: " + url.origin);
            return fetch(input, init);
          };
          await createAccountPoolPlugin({
            env: {}, fetch: localFetch,
            antigravityAuthorizeUrl: ${JSON.stringify(`${googleUrl}/authorize`)},
            antigravityTokenUrl: ${JSON.stringify(`${googleUrl}/token`)},
            antigravityProfileUrl: ${JSON.stringify(`${googleUrl}/profile`)},
            antigravityUpstreamBaseUrl: ${JSON.stringify(googleUrl)},
            antigravityUsageUrl: ${JSON.stringify(`${googleUrl}/v1internal:fetchAvailableModels`)},
          })(bb);
          bb.rpc.register({ "antigravitySmoke.env": { input: z.null(), output: z.array(z.object({
            name: z.string(), value: z.union([z.string(), z.object({ serverPath: z.string() })]), reason: z.string(),
          })) } }, { "antigravitySmoke.env": () => resolver({ hostId: "antigravity-test-host", threadId: "antigravity-test-thread", projectId: null }) });
        }
      `,
          );
          const entry = await harness.pluginService.installPath(root);
          expect(entry.status, entry.statusDetail ?? "fixture must start").toBe(
            "needs-configuration",
          );
          const rpc = async (
            method: string,
            input: unknown,
          ): Promise<unknown> => {
            const response = await harness.app.request(
              `${baseUrl}/api/v1/plugins/antigravity-smoke-pool/rpc/${method}`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
              },
            );
            const envelope = z
              .object({
                ok: z.boolean(),
                result: z.unknown().optional(),
                error: z.unknown().optional(),
              })
              .parse(await response.json());
            expect(envelope, method).toMatchObject({ ok: true });
            return envelope.result;
          };
          const login = z
            .object({ sessionId: z.string(), authorizeUrl: z.string() })
            .parse(
              await rpc("antigravityLogin.start", {
                kind: "add",
                label: "Native test",
                priority: 100,
              }),
            );
          const callback = new URL("http://localhost:51121/oauth-callback");
          callback.searchParams.set("code", "antigravity-test-code");
          callback.searchParams.set(
            "state",
            new URL(login.authorizeUrl).searchParams.get("state")!,
          );
          expect(
            await rpc("antigravityLogin.complete", {
              sessionId: login.sessionId,
              pasted: callback.href,
            }),
          ).toMatchObject({
            email: "native-test@example.com",
            antigravityProjectId: project,
          });
          await rpc("routing.set", { provider: "antigravity", enabled: true });
          const entries = z
            .array(
              z.object({
                name: z.string(),
                value: z.union([
                  z.string(),
                  z.object({ serverPath: z.string() }),
                ]),
              }),
            )
            .parse(await rpc("antigravitySmoke.env", null));
          const env: NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            XDG_CONFIG_HOME: join(root, "config"),
          };
          for (const entry of entries)
            env[entry.name] =
              typeof entry.value === "string"
                ? entry.value
                : `${baseUrl}${entry.value.serverPath.replace("/plugins/account-pool/", "/plugins/antigravity-smoke-pool/")}`;
          expect(env.AGY_LLM_GATEWAY_WIRE_PROTOCOL).toBe("genai");
          expect(env.AGY_LLM_GATEWAY_API_KEY).toMatch(
            /\.antigravity-test-thread$/u,
          );
          const gemini = join(root, "gemini");
          await mkdir(gemini);
          child = spawn(
            resolve(binary!),
            [
              "acp",
              "--gemini-dir",
              gemini,
              "--app-data-dir",
              "data",
              "--disable-telemetry",
              "--cloud_code_endpoint",
              googleUrl,
            ],
            { cwd: root, env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
          );
          const native = child;
          let stderr = "";
          native.stderr!.on("data", (chunk) => {
            stderr = (stderr + String(chunk)).slice(-16000);
          });
          const events: unknown[] = [];
          const pending = new Map<
            number,
            {
              resolve: (value: unknown) => void;
              reject: (error: Error) => void;
            }
          >();
          const lines = createInterface({ input: native.stdout! });
          lines.on("line", (line) => {
            try {
              const event = record.parse(JSON.parse(line));
              events.push(event);
              if (typeof event.id === "number")
                pending.get(event.id)?.resolve(event);
            } catch (error) {
              for (const request of pending.values())
                request.reject(new Error(String(error)));
            }
          });
          const fail = (error: Error) => {
            for (const request of pending.values()) request.reject(error);
          };
          native.on("error", fail);
          native.on("exit", (code, signal) =>
            fail(new Error(`Native exited ${code}/${signal}: ${stderr}`)),
          );
          let id = 0;
          const acp = async (method: string, params: object) => {
            const key = ++id;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const reply = await new Promise<unknown>((resolve, reject) => {
                pending.set(key, { resolve, reject });
                timer = setTimeout(
                  () =>
                    reject(
                      new Error(
                        `ACP ${method} timed out: ${stderr}; native POST statuses=${inbound.map((request) => request.status)}`,
                      ),
                    ),
                  20000,
                );
                native.stdin!.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: key, method, params })}\n`,
                );
              });
              const envelope = record.parse(reply);
              expect(envelope.error, method).toBeUndefined();
              return record.parse(envelope.result);
            } finally {
              clearTimeout(timer);
              pending.delete(key);
            }
          };
          await acp("initialize", {
            protocolVersion: 1,
            clientCapabilities: { auth: { _meta: { gateway: {} } } },
            ...(omit ? {} : { clientInfo: { name: "bb", version: "0.0.0" } }),
          });
          const session = z
            .object({ sessionId: z.string() })
            .parse(await acp("session/new", { cwd: root, mcpServers: [] }));
          expect(
            await acp("session/prompt", {
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: "Reply OK" }],
            }),
          ).toMatchObject({ stopReason: "end_turn" });
          expect(events).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                method: "session/update",
                params: expect.objectContaining({
                  update: expect.objectContaining({
                    sessionUpdate: "agent_message_chunk",
                    content: expect.objectContaining({ text: "OK" }),
                  }),
                }),
              }),
            ]),
          );
          await expect
            .poll(() => providerRequests.length, { timeout: 5000 })
            .toBe(2);
          expect(inbound).toHaveLength(2);
          for (const request of inbound) {
            expect(request.status).toBe(200);
            expect(request.headers["user-agent"]).toMatch(
              /^antigravity\/cli\//u,
            );
            expect(request.headers["x-goog-ext-525006001-bin"]).toEqual(
              expect.any(String),
            );
            expect(request.path).toMatch(
              /\/api\/v1\/plugins\/antigravity-smoke-pool\/http\/antigravity\/v1beta\/models\/.+:streamGenerateContent\?alt=sse/u,
            );
            expect(request.headers.authorization).toBe(
              `Bearer ${env.AGY_LLM_GATEWAY_API_KEY}`,
            );
          }
          for (const request of providerRequests) {
            expect(request.headers.authorization).toBe(`Bearer ${googleToken}`);
            expect(request.body.project).toBe(project);
            expect(request.headers["x-bb-account-pool-token"]).toBeUndefined();
            expect(request.headers.originator).toBeUndefined();
            expect(
              Object.keys(request.headers).filter((key) =>
                /^(x-bb-|x-goog-ext-)/u.test(key),
              ),
            ).toEqual([]);
            expect(JSON.stringify(request)).not.toContain(
              env.AGY_LLM_GATEWAY_API_KEY,
            );
            expect(request.headers["user-agent"]).not.toMatch(/\bbb\b/iu);
          }
          const generated = providerRequests.map(({ body }) =>
            record.parse(body.request),
          );
          expect(generated).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                contents: expect.arrayContaining([
                  expect.objectContaining({
                    role: "user",
                    parts: expect.arrayContaining([{ text: "Reply OK" }]),
                  }),
                ]),
              }),
              expect.objectContaining({
                systemInstruction: expect.any(Object),
              }),
            ]),
          );
          expect(unexpected).toEqual([]);
          process.stdout.write(
            JSON.stringify({
              omitProviderClientBranding: omit,
              nativePosts: inbound.map(({ path, status }) => ({
                path,
                status,
              })),
              providerRequests: providerRequests.map(({ path, body }) => ({
                path,
                project: body.project,
                model: body.model,
              })),
              nativeOutput: "OK",
            }) + "\n",
          );
        } finally {
          try {
            if (child) await stop(child);
          } finally {
            await Promise.all([close(server), close(google)]);
            await harness.cleanup();
          }
        }
      },
    );
  },
);
