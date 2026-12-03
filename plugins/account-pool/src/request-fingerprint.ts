import { zstdDecompressSync } from "node:zlib";
import { z } from "zod";
import type { PoolProvider } from "./contracts.js";

const headerNames = {
  claude: [
    "originator",
    "user-agent",
    "x-app",
    "anthropic-version",
    "anthropic-beta",
    "anthropic-dangerous-direct-browser-access",
    "x-stainless-os",
    "x-stainless-arch",
    "x-stainless-lang",
    "x-stainless-package-version",
    "x-stainless-runtime",
    "x-stainless-runtime-version",
    "x-stainless-retry-count",
    "x-stainless-timeout",
  ],
  codex: [
    "originator",
    "user-agent",
    "session-id",
    "thread-id",
    "content-encoding",
    "x-codex-turn-metadata",
    "x-codex-window-id",
    "chatgpt-account-id",
  ],
  antigravity: ["user-agent", "content-type", "accept", "x-goog-api-client"],
} as const;

export const requestFingerprintSchema = z
  .object({
    sentAt: z.number().nonnegative(),
    status: z.number().int(),
    values: z.record(z.string(), z.string().nullable()),
  })
  .strict();

export type RequestFingerprint = z.infer<typeof requestFingerprintSchema>;

const MAX_CAPTURE_BODY_BYTES = 8 * 1024 * 1024;

export function isModelRequest(
  provider: PoolProvider,
  input: RequestInfo | URL,
  init?: RequestInit,
): boolean {
  if (init?.method !== "POST") return false;
  const url = input instanceof Request ? input.url : input;
  if (provider === "antigravity") {
    return (
      URL.canParse(url) &&
      /\/(?:v1internal:streamGenerateContent|v1internal:generateContent)$/u.test(
        new URL(url).pathname,
      )
    );
  }
  return (
    URL.canParse(url) &&
    new URL(url).pathname.endsWith(
      provider === "codex" ? "/responses" : "/messages",
    )
  );
}

function parseJson(value: string | null): Record<string, unknown> | null {
  if (value === null) return null;
  try {
    const decoded: unknown = JSON.parse(value);
    return asRecord(decoded);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function masked(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return /^[0-9a-f-]{16,64}(?::\d+)?$/i.test(value)
    ? `…${value.slice(-8)}`
    : "Скрыто";
}

function summarize(value: unknown, ids: readonly string[]): string | null {
  if (value == null) return null;
  const data = asRecord(value);
  if (data === null) return "Формат не распознан";
  return JSON.stringify(
    Object.fromEntries(ids.map((key) => [key, masked(data[key])])),
  );
}

function claudeEntrypoint(system: unknown): string | null {
  const text =
    typeof system === "string"
      ? [system]
      : Array.isArray(system)
        ? system.map((block: unknown) => asRecord(block)?.text)
        : [];
  for (const value of text) {
    if (typeof value !== "string") continue;
    const mode = value.match(
      /\bcc_entrypoint=([a-z0-9_-]{1,40})(?=;|\s|$)/i,
    )?.[1];
    if (mode !== undefined) return mode;
  }
  return null;
}

function readRequestBody(
  body: BodyInit | null | undefined,
  encoding: string | null,
): Record<string, unknown> | null {
  if (
    !(body instanceof ArrayBuffer) ||
    body.byteLength > MAX_CAPTURE_BODY_BYTES
  )
    return null;
  try {
    const decoder = new TextDecoder();
    if (encoding === null || encoding === "identity")
      return parseJson(decoder.decode(body));
    if (encoding === "zstd")
      return parseJson(
        decoder.decode(
          zstdDecompressSync(body, {
            maxOutputLength: MAX_CAPTURE_BODY_BYTES,
          }),
        ),
      );
  } catch {
    return null;
  }
  return null;
}

export function captureRequestFingerprint(
  provider: PoolProvider,
  headers: Headers,
  body: BodyInit | null | undefined,
  sentAt: number,
  status: number,
): RequestFingerprint {
  const values: RequestFingerprint["values"] = {};
  for (const name of headerNames[provider]) {
    const value = headers.get(name);
    if (name === "x-codex-turn-metadata") {
      values[name] = summarize(parseJson(value) ?? value, [
        "installation_id",
        "session_id",
        "thread_id",
        "turn_id",
      ]);
    } else if (name.endsWith("-id")) {
      values[name] = masked(value);
    } else {
      values[name === "user-agent" ? "User-Agent" : name] =
        value?.slice(0, 1_024) ?? null;
    }
  }
  const payload = readRequestBody(
    body,
    headers.get("content-encoding")?.toLowerCase() ?? null,
  );
  if (payload !== null) {
    if (provider === "codex") {
      values.prompt_cache_key = masked(payload.prompt_cache_key);
      values.client_metadata = summarize(payload.client_metadata, [
        "session_id",
        "thread_id",
        "turn_id",
        "root_turn_id",
        "x-codex-installation-id",
        "x-codex-window-id",
      ]);
    } else if (provider === "claude") {
      const metadata = asRecord(payload.metadata);
      const userId =
        typeof metadata?.user_id === "string" ? metadata.user_id : null;
      values["metadata.user_id"] = summarize(parseJson(userId) ?? userId, [
        "device_id",
        "account_uuid",
        "session_id",
      ]);
      values["system: cc_entrypoint"] = claudeEntrypoint(payload.system);
    } else {
      values.model =
        typeof payload.model === "string" ? payload.model.slice(0, 200) : null;
      values.project = masked(payload.project);
      values.userAgent =
        typeof payload.userAgent === "string"
          ? payload.userAgent.slice(0, 200)
          : null;
    }
  }
  return { sentAt, status, values };
}
