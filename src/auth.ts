import type { Store } from "./store.js";
import { sha256Hex } from "./tokens.js";

export const SCOPE = "sites:manage";

export interface AccessTokenRecord {
  subject: string;
  clientId: string;
  scope: string;
  issuedAt: number;
  expiresAt: number;
}

export interface AuthContext {
  subject: string;
  clientId: string;
  scopes: string[];
}

export class AuthError extends Error {
  constructor(
    readonly reason: "invalid_token" | "insufficient_scope" | "insufficient_permissions",
  ) {
    super("Not authorized");
    this.name = "AuthError";
  }
}

export interface Authenticator {
  (token: string): Promise<AuthContext>;
}

export function createAuthenticator(
  store: Store,
  options: { allowedSubjects: string[]; requiredScope?: string; now?: () => number },
): Authenticator {
  const requiredScope = options.requiredScope ?? SCOPE;
  const now = options.now ?? (() => Date.now());
  return async (token: string) => {
    if (!token || token.length > 512) throw new AuthError("invalid_token");
    const record = await store.get<AccessTokenRecord>("ACCESS_TOKEN", sha256Hex(token));
    if (!record) throw new AuthError("invalid_token");
    if (now() >= record.expiresAt * 1000) throw new AuthError("invalid_token");
    const scopes = record.scope.split(" ").filter(Boolean);
    if (!scopes.includes(requiredScope)) throw new AuthError("insufficient_scope");
    if (!options.allowedSubjects.includes(record.subject)) {
      throw new AuthError("insufficient_permissions");
    }
    return { subject: record.subject, clientId: record.clientId, scopes };
  };
}
