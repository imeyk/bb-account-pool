import { z } from "zod";

export const antigravityOAuthClientSchema = z
  .object({
    clientId: z.string().max(1024).trim().min(1),
    clientSecret: z.string().max(1024).trim().min(1),
  })
  .strict();

export type AntigravityOAuthClient = z.infer<
  typeof antigravityOAuthClientSchema
>;

export const antigravityOAuthClientRequiredMessage =
  "Antigravity OAuth client is not configured. Run bb pool antigravity-client set --credentials-stdin.";

export function requireAntigravityOAuthClient(
  value: unknown,
): AntigravityOAuthClient {
  const parsed = antigravityOAuthClientSchema.safeParse(value);
  if (!parsed.success) throw new Error(antigravityOAuthClientRequiredMessage);
  return parsed.data;
}

export async function loadAntigravityOAuthClient(
  getOAuthClient?: () => Promise<AntigravityOAuthClient>,
): Promise<AntigravityOAuthClient> {
  try {
    return requireAntigravityOAuthClient(await getOAuthClient?.());
  } catch {
    throw new Error(antigravityOAuthClientRequiredMessage);
  }
}
