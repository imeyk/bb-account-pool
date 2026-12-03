import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AccountQuota, AccountSecret } from "./contracts.js";
import {
  failedUsageRefresh,
  OAuthRefreshError,
  oauthSecretDueForRefresh,
  parseOAuthRefreshResponse,
  TransientOAuthRefreshError,
  type ProviderAdapter,
  type UsageRefreshResult,
} from "./provider-adapter.js";
import { retryAfterMilliseconds } from "./quota.js";
import {
  antigravityOAuthClientRequiredMessage,
  loadAntigravityOAuthClient,
  type AntigravityOAuthClient,
} from "./antigravity-oauth-client.js";
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_GENERATE_PATH,
  ANTIGRAVITY_MODELS_PATH,
  ANTIGRAVITY_QUOTA_PATH,
  ANTIGRAVITY_TOKEN_URL,
  antigravityHeaders,
  antigravityDeadline,
  antigravityText,
  antigravityModelSchema,
  antigravityProjectSchema,
  antigravityTokenSchema,
  antigravityUrl,
} from "./antigravity-protocol.js";

const envelopeSchema = z
  .object({
    model: antigravityModelSchema,
    request: z.record(z.string(), z.unknown()),
    project: z.string().optional(),
  })
  .strict();
const catalogSchema = z.object({}).strict();
const quotaPayloadSchema = z.object({
  models: z.record(
    z.string(),
    z.object({
      quotaInfo: z
        .object({
          remainingFraction: z.number().finite().min(0).max(1).optional(),
          resetTime: z.string().datetime({ offset: true }).optional(),
        })
        .optional(),
    }),
  ),
});
const summaryPayloadSchema = z.object({ groups: z.array(z.unknown()) });
const summaryGroupSchema = z.object({ buckets: z.array(z.unknown()) });
const summaryBucketSchema = z.object({
  bucketId: z.enum(["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"]),
  window: z.enum(["weekly", "5h"]),
  remainingFraction: z.number().finite().min(0).max(1).optional(),
  resetTime: z.string().datetime({ offset: true }).optional(),
});

export function antigravityQuotaFromSummary(
  payload: unknown,
  previous: AccountQuota,
  now: number,
): AccountQuota | null {
  const parsed = summaryPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const familyWeekly = unknownModelUsage(previous);
  const observed = new Set<string>();
  const duplicates = new Set<string>();
  for (const rawGroup of parsed.data.groups) {
    const group = summaryGroupSchema.safeParse(rawGroup);
    if (!group.success) continue;
    for (const rawBucket of group.data.buckets) {
      const parsedBucket = summaryBucketSchema.safeParse(rawBucket);
      if (!parsedBucket.success) continue;
      const bucket = parsedBucket.data;
      if (!bucket.bucketId.endsWith(`-${bucket.window}`)) continue;
      if (
        bucket.remainingFraction === undefined &&
        bucket.resetTime === undefined
      )
        continue;
      const key = `antigravity:quota:${bucket.bucketId}`;
      if (observed.has(key) || duplicates.has(key)) {
        observed.delete(key);
        duplicates.add(key);
        familyWeekly[key] = null;
        continue;
      }
      familyWeekly[key] = {
        utilization: 1 - (bucket.remainingFraction ?? 0),
        resetAt:
          bucket.resetTime === undefined ? null : Date.parse(bucket.resetTime),
        status: null,
        observedAt: now,
        source: "usage",
      };
      observed.add(key);
    }
  }
  return observed.size === 0
    ? null
    : { ...previous, familyWeekly, observedAt: now, error: null };
}

function unknownModelUsage(
  previous: AccountQuota,
): AccountQuota["familyWeekly"] {
  const next = { ...previous.familyWeekly };
  for (const key of Object.keys(next)) {
    if (key.startsWith("antigravity:")) next[key] = null;
  }
  return next;
}

export function antigravityQuotaFromUsage(
  payload: unknown,
  previous: AccountQuota,
  now: number,
): AccountQuota | null {
  const parsed = quotaPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const familyWeekly = unknownModelUsage(previous);
  let observed = false;
  for (const [model, details] of Object.entries(parsed.data.models)) {
    if (!antigravityModelSchema.safeParse(model).success || !details.quotaInfo)
      continue;
    const quota = details.quotaInfo;
    if (quota.remainingFraction === undefined && quota.resetTime === undefined)
      continue;
    const remaining = quota.remainingFraction ?? 0;
    if (remaining === 1) continue;
    familyWeekly[`antigravity:${model}`] = {
      utilization: 1 - remaining,
      resetAt:
        quota.resetTime === undefined ? null : Date.parse(quota.resetTime),
      status: null,
      observedAt: now,
      source: "usage",
    };
    observed = true;
  }
  return observed
    ? { ...previous, familyWeekly, observedAt: now, error: null }
    : null;
}

export function createAntigravityAdapter(
  options: {
    getOAuthClient?: () => Promise<AntigravityOAuthClient>;
    refreshUrl?: string;
    usageUrl?: string;
    upstreamBaseUrl?: string;
  } = {},
): ProviderAdapter {
  const base = options.upstreamBaseUrl ?? ANTIGRAVITY_BASE_URL;
  return {
    provider: "antigravity",
    upstreamName: "Antigravity",
    parseRequest(body, headers) {
      let payload: unknown;
      try {
        payload = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(body),
        );
      } catch {
        throw new Error("Invalid Antigravity JSON request.");
      }
      const catalog = catalogSchema.safeParse(payload).success;
      const parsed = catalog ? null : envelopeSchema.safeParse(payload);
      if (parsed !== null && !parsed.success)
        throw new Error("Invalid Antigravity subscription envelope.");
      const envelope = parsed?.success ? parsed.data : null;
      const requestId = `agent/${randomUUID()}`;
      const affinityId =
        headers.get("x-bb-antigravity-session")?.trim() || null;
      const conversation = affinityId ?? randomUUID();
      return {
        family: envelope === null ? "other" : `antigravity:${envelope.model}`,
        affinityId: envelope === null ? null : affinityId,
        parentAffinityId: null,
        forAccount(account) {
          if (account.provider !== "antigravity" || account.kind !== "oauth") {
            throw new Error("Antigravity requires an OAuth account.");
          }
          const project = antigravityProjectSchema.safeParse(
            account.antigravityProjectId,
          );
          if (!project.success)
            throw new Error("Antigravity account has no valid project.");
          const sessionHash = createHash("sha256")
            .update(JSON.stringify([account.id, conversation]))
            .digest()
            .readBigUInt64BE();
          const sessionId = (sessionHash & ((1n << 63n) - 1n)).toString();
          return new TextEncoder().encode(
            JSON.stringify(
              envelope === null
                ? { project: project.data }
                : {
                    ...envelope,
                    request: { ...envelope.request, sessionId },
                    project: project.data,
                    userAgent: "antigravity",
                    requestType: "agent",
                    requestId,
                  },
            ),
          );
        },
      };
    },
    upstreamUrl(request) {
      const url = new URL(request.url);
      const mount = url.pathname.indexOf("/http/");
      const path = mount < 0 ? url.pathname : url.pathname.slice(mount + 5);
      const streams = url.searchParams.getAll("stream");
      if (
        (path !== "/antigravity/generate" && path !== "/antigravity/models") ||
        [...url.searchParams.keys()].some((key) => key !== "stream") ||
        streams.length > 1 ||
        (streams.length === 1 &&
          (path !== "/antigravity/generate" ||
            !["true", "false"].includes(streams[0]!)))
      ) {
        throw new Error("Unsupported Antigravity route.");
      }
      return new URL(
        antigravityUrl(
          base,
          path === "/antigravity/generate"
            ? url.searchParams.get("stream") === "false"
              ? "/v1internal:generateContent"
              : `${ANTIGRAVITY_GENERATE_PATH}?alt=sse`
            : ANTIGRAVITY_MODELS_PATH,
        ),
      );
    },
    requestHeaders(_inbound, account, secret) {
      if (
        account.provider !== "antigravity" ||
        account.kind !== "oauth" ||
        secret.kind !== "oauth"
      ) {
        throw new Error("Antigravity requires an OAuth account.");
      }
      return antigravityHeaders(secret.accessToken);
    },
    quotaFromHeaders(_id, _headers, previous) {
      return previous;
    },
    isQuotaRejection() {
      return false;
    },
    async refreshSecret(context) {
      if (
        context.account.provider !== "antigravity" ||
        context.secret.kind !== "oauth"
      )
        throw new OAuthRefreshError("Antigravity requires OAuth credentials.");
      const secret = oauthSecretDueForRefresh(context);
      if (secret === null) return { secret: context.secret, refreshed: false };
      const oauthClient = await loadAntigravityOAuthClient(
        options.getOAuthClient,
      ).catch(() => {
        throw new TransientOAuthRefreshError(
          antigravityOAuthClientRequiredMessage,
          0,
        );
      });
      let text: string;
      try {
        text = await antigravityDeadline(async (signal) => {
          const response = await context.fetch(
            options.refreshUrl ?? ANTIGRAVITY_TOKEN_URL,
            {
              method: "POST",
              redirect: "error",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                accept: "application/json",
              },
              body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: secret.refreshToken,
                client_id: oauthClient.clientId,
                client_secret: oauthClient.clientSecret,
              }).toString(),
              signal,
            },
          );
          if (!response.ok) {
            await response.body?.cancel();
            const message = `Antigravity OAuth refresh failed (HTTP ${response.status}).`;
            if (response.status === 400 || response.status === 401)
              throw new OAuthRefreshError(message);
            throw new TransientOAuthRefreshError(
              message,
              retryAfterMilliseconds(
                response.headers.get("retry-after"),
                context.now(),
              ),
            );
          }
          return await antigravityText(response, signal);
        }, 15_000);
      } catch (error) {
        if (error instanceof OAuthRefreshError) throw error;
        throw new TransientOAuthRefreshError(
          "Antigravity OAuth refresh failed due to a network error or timeout.",
          0,
        );
      }
      const parsed = parseOAuthRefreshResponse(text, antigravityTokenSchema);
      const refreshed: AccountSecret = {
        ...secret,
        accessToken: parsed.access_token,
        refreshToken: parsed.refresh_token ?? secret.refreshToken,
        expiresAt: context.now() + parsed.expires_in * 1_000,
      };
      await context.accounts.writeSecret(context.account.id, refreshed);
      return { secret: refreshed, refreshed: true };
    },
    async refreshUsage(context) {
      if (
        context.account.provider !== "antigravity" ||
        context.account.kind !== "oauth"
      )
        return { kind: "failed", retryAt: null };
      const secret = await context.freshSecret();
      const project = antigravityProjectSchema.safeParse(
        context.account.antigravityProjectId,
      );
      if (secret.kind !== "oauth" || !project.success)
        return { kind: "failed", retryAt: null };
      try {
        return await antigravityDeadline<UsageRefreshResult>(async (signal) => {
          const urls = options.usageUrl
            ? [options.usageUrl]
            : [
                antigravityUrl(base, ANTIGRAVITY_QUOTA_PATH),
                antigravityUrl(base, ANTIGRAVITY_MODELS_PATH),
              ];
          for (const [index, url] of urls.entries()) {
            const response = await context.fetch(url, {
              method: "POST",
              redirect: "error",
              headers: antigravityHeaders(secret.accessToken),
              body: JSON.stringify({ project: project.data }),
              signal,
            });
            if (!response.ok) {
              if (
                index + 1 < urls.length &&
                [404, 405, 501].includes(response.status)
              ) {
                await response.body?.cancel();
                continue;
              }
              return await failedUsageRefresh(response, context.now());
            }
            const text = await antigravityText(response, signal);
            let payload: unknown;
            try {
              payload = JSON.parse(text);
            } catch {
              continue;
            }
            const previous = context.quotas.get(context.account.id);
            const quota =
              antigravityQuotaFromSummary(payload, previous, context.now()) ??
              antigravityQuotaFromUsage(payload, previous, context.now());
            if (quota === null) {
              if (
                quotaPayloadSchema.safeParse(payload).success ||
                summaryPayloadSchema.safeParse(payload).success
              )
                context.quotas.put({
                  ...previous,
                  familyWeekly: unknownModelUsage(previous),
                });
              continue;
            }
            context.quotas.put(quota);
            return { kind: "done" } as const;
          }
          return { kind: "failed", retryAt: null };
        }, 10_000);
      } catch {
        return { kind: "failed", retryAt: null };
      }
    },
    errorResponse(status, message, headers) {
      return Response.json(
        { error: { code: status, message } },
        { status, headers },
      );
    },
  };
}
