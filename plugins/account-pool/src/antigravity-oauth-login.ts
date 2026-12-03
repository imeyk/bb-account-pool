import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  loginTargetSchema,
  type Account,
  type LoginTarget,
} from "./contracts.js";
import {
  loadAntigravityOAuthClient,
  type AntigravityOAuthClient,
} from "./antigravity-oauth-client.js";
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_TOKEN_URL,
  antigravityHeaders,
  antigravityJson,
  antigravityProjectSchema,
  antigravityTokenSchema,
  antigravityUrl,
} from "./antigravity-protocol.js";

const TTL = 10 * 60 * 1_000;
const profileSchema = z.object({
  email: z.string().email(),
  sub: z.string().min(1),
});
const tierSchema = z.object({ id: z.string().min(1) }).nullish();
const projectValueSchema = z
  .union([z.string(), z.object({ id: z.string() })])
  .nullish()
  .catch(null);
const projectSchema = z.object({
  cloudaicompanionProject: projectValueSchema,
  cloudaicompanion_project: projectValueSchema,
  projectId: projectValueSchema,
  project: projectValueSchema,
  paidTier: tierSchema.catch(null),
  currentTier: tierSchema.catch(null),
});

export interface AntigravityOAuthAccount {
  email: string;
  googleAccountId: string;
  projectId: string;
  subscriptionType: string | null;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface AntigravityOAuthLoginOptions {
  now?: () => number;
  getOAuthClient?: () => Promise<AntigravityOAuthClient>;
  fetchForTarget: (target: LoginTarget) => Promise<typeof fetch>;
  forgetProxy?: (proxy: string) => void;
  saveLogin: (
    authenticated: AntigravityOAuthAccount,
    target: LoginTarget,
  ) => Promise<Account>;
  authorizeUrl?: string;
  tokenUrl?: string;
  profileUrl?: string;
  upstreamBaseUrl?: string;
  onProjectDiscoveryFailure?: (response: unknown) => Promise<void>;
}

interface Session {
  id: string;
  state: string;
  verifier: string;
  createdAt: number;
  target: LoginTarget;
  fetch: typeof fetch;
  oauthClient: AntigravityOAuthClient;
}

export class AntigravityOAuthLogin {
  private session: Session | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: AntigravityOAuthLoginOptions) {
    this.now = options.now ?? Date.now;
  }

  async start(
    target: LoginTarget,
  ): Promise<{ sessionId: string; authorizeUrl: string }> {
    const validated = loginTargetSchema.parse(target);
    const oauthClient = await loadAntigravityOAuthClient(
      this.options.getOAuthClient,
    );
    const fetcher = await this.options.fetchForTarget(validated);
    this.dispose();
    const session: Session = {
      id: randomUUID(),
      state: randomBytes(32).toString("base64url"),
      verifier: randomBytes(32).toString("base64url"),
      createdAt: this.now(),
      target: validated,
      fetch: fetcher,
      oauthClient,
    };
    this.session = session;
    this.timer = setTimeout(() => this.dispose(), TTL);
    this.timer.unref();
    const url = new URL(
      this.options.authorizeUrl ??
        "https://accounts.google.com/o/oauth2/v2/auth",
    );
    url.search = new URLSearchParams({
      client_id: session.oauthClient.clientId,
      redirect_uri: ANTIGRAVITY_REDIRECT_URI,
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
      scope:
        "openid https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/aicode https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs",
      state: session.state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256")
        .update(session.verifier)
        .digest("base64url"),
    }).toString();
    return { sessionId: session.id, authorizeUrl: url.toString() };
  }

  async complete(input: {
    sessionId: string;
    pasted: string;
  }): Promise<Account> {
    const session = this.session;
    if (session === null || session.id !== input.sessionId)
      throw new Error("Login session was not found. Start again.");
    this.take();
    try {
      if (this.now() - session.createdAt >= TTL)
        throw new Error("Login session expired. Start again.");
      let url: URL;
      try {
        url = new URL(input.pasted.trim());
      } catch {
        throw new Error("Paste the full Antigravity callback URL.");
      }
      const redirect = new URL(ANTIGRAVITY_REDIRECT_URI);
      if (
        url.origin !== redirect.origin ||
        url.pathname !== redirect.pathname ||
        url.hash !== "" ||
        url.username ||
        url.password
      ) {
        throw new Error("Paste the full Antigravity callback URL.");
      }
      if (
        url.searchParams.getAll("state").length !== 1 ||
        url.searchParams.get("state") !== session.state
      ) {
        throw new Error("OAuth state mismatch. Start again.");
      }
      const code = url.searchParams.get("code");
      if (
        !code ||
        url.searchParams.getAll("code").length !== 1 ||
        url.searchParams.has("error")
      )
        throw new Error("Antigravity authorization failed. Start again.");
      const tokens = antigravityTokenSchema.safeParse(
        await antigravityJson(
          session.fetch,
          this.options.tokenUrl ?? ANTIGRAVITY_TOKEN_URL,
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code,
              code_verifier: session.verifier,
              redirect_uri: ANTIGRAVITY_REDIRECT_URI,
              client_id: session.oauthClient.clientId,
              client_secret: session.oauthClient.clientSecret,
            }).toString(),
          },
          "token exchange",
        ),
      );
      if (!tokens.success || !tokens.data.refresh_token)
        throw new Error(
          "Antigravity token exchange returned an invalid response. Start again.",
        );
      const expiresAt = this.now() + tokens.data.expires_in * 1_000;
      const headers = antigravityHeaders(tokens.data.access_token);
      const profile = profileSchema.safeParse(
        await antigravityJson(
          session.fetch,
          this.options.profileUrl ??
            "https://openidconnect.googleapis.com/v1/userinfo",
          { headers },
          "profile lookup",
        ),
      );
      if (!profile.success)
        throw new Error(
          "Antigravity profile lookup returned an invalid response. Start again.",
        );
      const discoveryResponse = await antigravityJson(
        session.fetch,
        antigravityUrl(
          this.options.upstreamBaseUrl ?? ANTIGRAVITY_BASE_URL,
          "/v1internal:loadCodeAssist",
        ),
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            metadata: { ideType: "ANTIGRAVITY" },
            mode: "FULL_ELIGIBILITY_CHECK",
          }),
        },
        "project discovery",
      );
      const project = projectSchema.safeParse(discoveryResponse);
      let projectId: string | null = null;
      if (project.success) {
        for (const raw of [
          project.data.cloudaicompanionProject,
          project.data.cloudaicompanion_project,
          project.data.projectId,
          project.data.project,
        ]) {
          const value = typeof raw === "string" ? raw : raw?.id;
          const normalized = value?.trim().replace(/^projects\//iu, "");
          const parsed = antigravityProjectSchema.safeParse(normalized);
          if (
            parsed.success &&
            ![
              "outside-of-project",
              "default-cli-project",
              "agy-sobi-project",
            ].includes(parsed.data)
          ) {
            projectId = parsed.data;
            break;
          }
        }
      }
      if (!project.success || projectId === null) {
        await this.options
          .onProjectDiscoveryFailure?.(discoveryResponse)
          .catch(() => undefined);
        throw new Error(
          "Google did not return a usable existing Antigravity project. This does not identify the account as AICode-only. Automatic project setup is not supported. Start again after project setup in the official Antigravity app.",
        );
      }
      return await this.options.saveLogin(
        {
          email: profile.data.email,
          googleAccountId: profile.data.sub,
          projectId,
          subscriptionType:
            project.data.paidTier?.id ?? project.data.currentTier?.id ?? null,
          accessToken: tokens.data.access_token,
          refreshToken: tokens.data.refresh_token,
          expiresAt,
        },
        session.target,
      );
    } catch (error) {
      this.forget(session);
      throw error;
    }
  }

  dispose(): void {
    const session = this.take();
    if (session !== null) this.forget(session);
  }

  private take(): Session | null {
    const session = this.session;
    this.session = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    return session;
  }

  private forget(session: Session): void {
    if (session.target.kind === "add" && session.target.proxy !== undefined)
      this.options.forgetProxy?.(session.target.proxy);
  }
}
