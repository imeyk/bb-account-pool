import { z } from "zod";

export const DEFAULT_ACCOUNT_POOL_CONFIG = {
  anthropicUpstreamBaseUrl: "https://api.anthropic.com",
  codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
  switchThreshold: 0.98,
  parentMode: "proxy" as const,
};

const httpUrlSchema = z.string().refine((value) => {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}, "Must be an HTTP or HTTPS URL.");

export const proxySchemeSchema = z.enum(["http", "https", "socks5", "socks5h"]);

export const proxyUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[\x21-\x7e]+$/u)
  .transform((value, ctx) => {
    let url: URL | null = null;
    try {
      url = new URL(value);
      if (url.protocol === "socks5:" || url.protocol === "socks5h:") {
        url.hostname = new URL(`http://${url.hostname}`).hostname;
      }
    } catch {
      url = null;
    }
    if (
      url === null ||
      !proxySchemeSchema.safeParse(url.protocol.slice(0, -1)).success ||
      url.hostname === "" ||
      (url.pathname !== "" && url.pathname !== "/") ||
      !/^(?:https?:[\\/]*|socks5h?:\/\/)[^\\/]+\/?$/iu.test(value) ||
      url.href.includes("?") ||
      url.href.includes("#")
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Enter a proxy URL with http://, https:// or socks5:// and no path, query, or fragment.",
      });
      return z.NEVER;
    }
    if (url.port === "0") {
      ctx.addIssue({
        code: "custom",
        message: "Proxy port must be greater than 0.",
      });
      return z.NEVER;
    }
    if ((url.username === "") !== (url.password === "")) {
      ctx.addIssue({
        code: "custom",
        message: "proxy credentials need both a username and a password",
      });
      return z.NEVER;
    }
    try {
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "Proxy credentials have invalid percent encoding.",
      });
      return z.NEVER;
    }
    return url.href.replace(/\/$/u, "");
  })
  .pipe(z.string().max(2048));

const switchThresholdSchema = z
  .number()
  .positive("Must be greater than 0.")
  .max(1, "Must be at most 1.");

export const rotationModeSchema = z.enum(["weekly", "sequential"]);
export type RotationMode = z.infer<typeof rotationModeSchema>;

export const parentModeSchema = z.enum(["proxy", "isolate"]);

export const accountPoolConfigSchema = z
  .object({
    anthropicUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.anthropicUpstreamBaseUrl,
    ),
    codexUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.codexUpstreamBaseUrl,
    ),
    switchThreshold: switchThresholdSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.switchThreshold,
    ),
    parentMode: parentModeSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.parentMode,
    ),
  })
  .strict();

export type AccountPoolConfig = z.infer<typeof accountPoolConfigSchema>;

export const accountPoolConfigSetInputSchema = z
  .object({
    anthropicUpstreamBaseUrl: httpUrlSchema.optional(),
    codexUpstreamBaseUrl: httpUrlSchema.optional(),
    switchThreshold: switchThresholdSchema.optional(),
    parentMode: parentModeSchema.optional(),
  })
  .strict();

export const poolAvailabilitySchema = z
  .object({
    claude: z.boolean(),
    codex: z.boolean(),
    antigravity: z.boolean().default(false),
  })
  .strict();

export type PoolAvailability = z.infer<typeof poolAvailabilitySchema>;

export const UNAVAILABLE_POOL: PoolAvailability = {
  claude: false,
  codex: false,
  antigravity: false,
};

export type AccountPoolConfigSetInput = z.infer<
  typeof accountPoolConfigSetInputSchema
>;

export interface AccountPoolConfigController {
  get: () => AccountPoolConfig;
  set: (input: AccountPoolConfigSetInput) => Promise<AccountPoolConfig>;
}

export const providerSchema = z.enum(["claude", "codex", "antigravity"]);
export type PoolProvider = z.infer<typeof providerSchema>;
export const accountKindSchema = z.enum(["oauth", "api-key"]);
export const claudeModelFamilySchema = z.enum([
  "fable",
  "sonnet",
  "opus",
  "haiku",
  "other",
]);

export const modelFamilySchema = z.union([
  claudeModelFamilySchema,
  z.string().regex(/^antigravity:[a-zA-Z0-9._/-]{1,200}$/u),
]);

export type ModelFamily = z.infer<typeof modelFamilySchema>;

export const familyQuotaSchema = z
  .object({
    utilization: z.number().nullable(),
    resetAt: z.number().int().nullable(),
    status: z.string().nullable(),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

export type FamilyQuota = z.infer<typeof familyQuotaSchema>;

export const familyWeeklySchema = z
  .object({
    fable: familyQuotaSchema.nullable(),
    sonnet: familyQuotaSchema.nullable(),
    opus: familyQuotaSchema.nullable(),
    haiku: familyQuotaSchema.nullable(),
    other: familyQuotaSchema.nullable(),
  })
  .catchall(familyQuotaSchema.nullable());

export type FamilyWeekly = z.infer<typeof familyWeeklySchema>;

export const EMPTY_FAMILY_WEEKLY: FamilyWeekly = {
  fable: null,
  sonnet: null,
  opus: null,
  haiku: null,
  other: null,
};

export const limitWindowSlotSchema = z.enum(["primary", "secondary"]);

export type LimitWindowSlot = z.infer<typeof limitWindowSlotSchema>;

export const limitWindowSchema = z
  .object({
    slot: limitWindowSlotSchema,
    windowMinutes: z.number().int().positive().nullable(),
    ...familyQuotaSchema.shape,
  })
  .strict();

export type LimitWindow = z.infer<typeof limitWindowSchema>;

export const accountSchema = z
  .object({
    id: z.string().uuid(),
    provider: providerSchema,
    kind: accountKindSchema,
    label: z.string().min(1),
    email: z.string().email().nullable(),
    accountUuid: z.string().uuid().nullable().default(null),
    codexAccountId: z.string().min(1).optional(),
    googleAccountId: z.string().min(1).optional(),
    antigravityProjectId: z.string().min(1).optional(),
    subscriptionType: z.string().nullable(),
    rateLimitTier: z.string().nullable(),
    enabled: z.boolean(),
    priority: z.number().int(),
    createdAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable().default(null),
    lastUsedHostId: z.string().min(1).nullable().default(null),
  })
  .strict();

export type Account = z.infer<typeof accountSchema>;

export const oauthSecretSchema = z
  .object({
    kind: z.literal("oauth"),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive().nullable(),
    idToken: z.string().min(1).optional(),
  })
  .strict();

export const apiKeySecretSchema = z
  .object({
    kind: z.literal("api-key"),
    apiKey: z.string().min(1),
  })
  .strict();

export const accountSecretSchema = z.discriminatedUnion("kind", [
  oauthSecretSchema,
  apiKeySecretSchema,
]);

export type AccountSecret = z.infer<typeof accountSecretSchema>;

export const extraUsageSchema = z
  .object({
    status: z.enum(["allowed", "rejected"]),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

const quotaFieldsShape = {
  usageRestriction: z
    .object({ reason: z.string().min(1), resetAt: z.number().int().nullable() })
    .strict()
    .nullable(),
  extraUsage: extraUsageSchema.nullable(),
  representativeClaim: z.string().nullable(),
  familyWeekly: familyWeeklySchema,
  limitWindows: z.array(limitWindowSchema),
  observedAt: z.number().int().nullable(),
  heldUntil: z.number().int().nullable(),
  error: z.string().nullable(),
};

export const quotaSchema = z
  .object({
    accountId: z.string().uuid(),
    ...quotaFieldsShape,
  })
  .strict();

export type AccountQuota = z.infer<typeof quotaSchema>;

export const accountSummarySchema = accountSchema.extend({
  lastUsedHostName: z.string().min(1).nullable(),
  proxy: z
    .object({
      scheme: proxySchemeSchema,
      host: z.string().min(1),
      authenticated: z.boolean().optional(),
    })
    .strict()
    .nullable(),
  proxyUnreadable: z.boolean(),
  ...quotaFieldsShape,
  inFlight: z.number().int().nonnegative(),
  status: z.enum(["disabled", "ready", "held", "exhausted", "error"]),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const hubTokenSummarySchema = z
  .object({
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type HubTokenSummary = z.infer<typeof hubTokenSummarySchema>;

export const routedThreadStatusSchema = z
  .object({
    threadId: z.string().min(1),
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    routedAt: z.number().int().nonnegative(),
    localClaudeStatus: z.enum(["unauthenticated", "expired", "proxied"]),
  })
  .strict();

export type RoutedThreadStatus = z.infer<typeof routedThreadStatusSchema>;

export const statusSchema = z
  .object({
    route: z.string(),
    enabledAccountCount: z.number().int().nonnegative(),
    inFlight: z.number().int().nonnegative(),
    accepting: z.boolean(),
    hosts: z.array(hubTokenSummarySchema),
    accounts: z.array(accountSummarySchema),
    rotationMode: rotationModeSchema.default("weekly"),
    routing: poolAvailabilitySchema,
    parent: z
      .object({
        baseUrl: z.string(),
        mode: parentModeSchema,
        availability: poolAvailabilitySchema,
      })
      .strict()
      .nullable(),
  })
  .strict();

export type PoolStatus = z.infer<typeof statusSchema>;

export const routedThreadStatusListSchema = z.array(routedThreadStatusSchema);

export const statusReportSchema = statusSchema
  .extend({ routedThreadsWithoutLocalLogin: routedThreadStatusListSchema })
  .strict();

export type PoolStatusReport = z.infer<typeof statusReportSchema>;

export const accountAddInputSchema = z
  .object({
    provider: z.literal("claude"),
    apiKey: z.string().min(1),
    proxy: proxyUrlSchema.optional(),
    label: z.string().min(1).nullable(),
    priority: z.number().int(),
  })
  .strict();

export type AccountAddInput = z.infer<typeof accountAddInputSchema>;

export const loginTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("add"),
      proxy: proxyUrlSchema.optional(),
      label: z.string().min(1).nullable(),
      priority: z.number().int(),
    })
    .strict(),
  z
    .object({ kind: z.literal("relogin"), accountId: z.string().uuid() })
    .strict(),
]);

export type LoginTarget = z.infer<typeof loginTargetSchema>;

export const loginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    authorizeUrl: z.string().url(),
  })
  .strict();

export const loginCompleteInputSchema = z
  .object({
    sessionId: z.string().uuid(),
    pasted: z.string().trim().min(1),
  })
  .strict();

export const codexLoginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    verificationUri: z.string().url(),
    userCode: z.string().min(1),
    expiresAt: z.number().int().positive(),
    intervalMs: z.number().int().positive(),
  })
  .strict();

export const codexLoginPollInputSchema = z
  .object({ sessionId: z.string().uuid() })
  .strict();

export const codexLoginCancelSchema = z
  .object({ cancelled: z.boolean() })
  .strict();

export const codexLoginPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z
    .object({ status: z.literal("complete"), account: accountSummarySchema })
    .strict(),
  z.object({ status: z.literal("error"), message: z.string().min(1) }).strict(),
]);

export const accountIdInputSchema = z
  .object({ id: z.string().uuid() })
  .strict();

export const accountSetProxyInputSchema = accountIdInputSchema.extend({
  proxy: proxyUrlSchema.nullable(),
});

export const proxyFieldsSchema = z
  .object({
    scheme: proxySchemeSchema,
    host: z
      .string()
      .min(1)
      .max(253)
      .regex(/^[a-zA-Z0-9.:[\]_-]+$/),
    port: z
      .string()
      .regex(/^\d{1,5}$/)
      .refine((v) => Number(v) > 0 && Number(v) <= 65535),
    user: z.string().max(1024).nullable(),
    password: z.string().max(1024).nullable(),
  })
  .strict();
export type ProxyFields = z.infer<typeof proxyFieldsSchema>;
export const proxyEditorInput = accountIdInputSchema.extend({
  fields: proxyFieldsSchema,
});
export const proxyExitSchema = z
  .object({ ip: z.string(), country: z.string() })
  .strict()
  .nullable();
export type ProxyExit = z.infer<typeof proxyExitSchema>;

export const proxyCheckInputSchema = accountIdInputSchema.extend({
  proxy: proxyUrlSchema.optional(),
});
export const proxyCheckResultSchema = z
  .object({
    connected: z.boolean(),
    message: z.string(),
    status: z.number().int().nullable(),
    elapsedMs: z.number().int().nonnegative(),
  })
  .strict();
export type ProxyCheckResult = z.infer<typeof proxyCheckResultSchema>;

export const accountPriorityInputSchema = z
  .object({ accountId: z.string().uuid(), priority: z.number().int() })
  .strict();

export const accountReorderInputSchema = z
  .object({
    provider: providerSchema,
    accountIds: z.array(z.string().uuid()).min(1),
  })
  .strict();

export const routingSetInputSchema = z
  .object({ provider: providerSchema, enabled: z.boolean() })
  .strict();

export const tokenRotateInputSchema = z
  .object({ machine: z.string().min(1) })
  .strict();

export const bypassInputSchema = z
  .object({ threadId: z.string().min(1), bypassed: z.boolean() })
  .strict();
