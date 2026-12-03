import { z } from "zod";

export const ANTIGRAVITY_CLIENT_ID =
  "REMOVED_USE_PRIVATE_CLIENTID_SETTING";
export const ANTIGRAVITY_CLIENT_SECRET = "REMOVED_USE_PRIVATE_CLIENTSECRET_SETTING";
export const ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANTIGRAVITY_REDIRECT_URI = "http://localhost:51121/oauth-callback";
export const ANTIGRAVITY_MODELS_PATH = "/v1internal:fetchAvailableModels";
export const ANTIGRAVITY_QUOTA_PATH = "/v1internal:retrieveUserQuotaSummary";
export const ANTIGRAVITY_GENERATE_PATH = "/v1internal:streamGenerateContent";
export const ANTIGRAVITY_USER_AGENT =
  "antigravity/hub/2.37.0 (aidev_client; os_type=linux; arch=amd64)";
export const antigravityModelSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._/-]{1,200}$/u);
export const antigravityProjectSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/u);
export const antigravityTokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().finite(),
});

export function antigravityUrl(base: string, path: string): string {
  return new URL(path, base).toString();
}

export function antigravityHeaders(accessToken: string): Headers {
  return new Headers({
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": ANTIGRAVITY_USER_AGENT,
  });
}

export async function antigravityDeadline<T>(
  action: (signal: AbortSignal) => Promise<T>,
  milliseconds: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Antigravity request timed out."));
    }, milliseconds);
    timer.unref();
  });
  try {
    return await Promise.race([action(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function antigravityText(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (response.body === null) throw new Error("Antigravity response is empty.");
  const reader = response.body.getReader();
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (signal.aborted) throw new Error("Antigravity request timed out.");
      if (chunk.done) return Buffer.concat(chunks).toString("utf8");
      length += chunk.value.byteLength;
      if (length > 1_048_576)
        throw new Error("Antigravity response is too large.");
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => undefined);
  }
}

export async function antigravityJson(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  operation: string,
): Promise<unknown> {
  try {
    return await antigravityDeadline(async (signal) => {
      const response = await fetcher(url, {
        ...init,
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("request rejected");
      }
      return JSON.parse(await antigravityText(response, signal));
    }, 15_000);
  } catch {
    throw new Error(`Antigravity ${operation} failed. Start again.`);
  }
}
