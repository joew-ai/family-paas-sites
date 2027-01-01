import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { SCOPE } from "./auth.js";
import type { Store } from "./store.js";
import { constantTimeEquals, randomToken, sha256Hex } from "./tokens.js";

const AUTH_CODE_TTL_SECONDS = 120;
const DEVICE_TTL_SECONDS = 900;
const DEVICE_POLL_INTERVAL_SECONDS = 5;
const ACCESS_TTL_SECONDS = 3600;
const REFRESH_TTL_SECONDS = 30 * 24 * 3600;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const STATE_RE = /^[\x20-\x7E]{1,512}$/;
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_REDIRECT_URIS = 10;
/** Dynamic registrations are a compatibility shim; they expire like refresh tokens. */
const CLIENT_TTL_SECONDS = 30 * 24 * 3600;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

export interface OAuthConfig {
  issuer: string;
  resource: string;
  allowedSubjects: string[];
  /**
   * Optional strict allow-list of redirect URIs. Empty (the default) means open
   * registration: any HTTPS redirect URI, or an HTTP loopback address, is accepted
   * and the code is bound to the exact URI presented at /authorize.
   */
  allowedRedirects: string[];
  /** scrypt$<salt base64url>$<hash base64url> */
  passwordHash: string;
  store: Store;
  now?: () => number;
}

export interface OAuthResult {
  statusCode: number;
  headers?: Record<string, string>;
  body?: unknown;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
  resource: string;
  subject: string;
  expiresAt: number;
}

interface TokenRecord {
  subject: string;
  clientId: string;
  scope: string;
  issuedAt: number;
  expiresAt: number;
}

interface DeviceCodeRecord {
  clientId: string;
  scope: string;
  userCode: string;
  status: "pending" | "approved" | "denied";
  subject?: string;
  expiresAt: number;
}

interface DeviceUserRecord {
  deviceCodeHash: string;
  expiresAt: number;
}

interface ClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  issuedAt: number;
  expiresAt: number;
}

// --- password hashing --------------------------------------------------------

const PASSWORD_RE = /^scrypt\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{32,128})$/;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function passwordMatches(password: unknown, stored: string): boolean {
  if (typeof password !== "string" || password.length < 1 || password.length > 256) return false;
  const match = PASSWORD_RE.exec(stored);
  if (!match) return false;
  const salt = Buffer.from(match[1], "base64url");
  const expected = Buffer.from(match[2], "base64url");
  if (expected.length !== 32) return false;
  const actual = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(actual, expected);
}

export function s256(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

// --- redirect URIs -----------------------------------------------------------

function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Accept an HTTPS redirect URI, or an HTTP loopback one (RFC 8252): 127.0.0.1,
 * [::1] or localhost on any port. Returns the parsed URL, or null when the value
 * is not an acceptable redirect target.
 */
export function acceptableRedirectUri(value: string): URL | null {
  if (value.length < 1 || value.length > MAX_REDIRECT_URI_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:" || isLoopbackRedirect(url)) return url;
  return null;
}

/**
 * Exact string match, except that loopback redirects match on any port
 * (RFC 8252 §7.3 / OAuth 2.1 §2.3.1).
 */
export function redirectMatches(value: string, registered: string[]): boolean {
  if (registered.includes(value)) return true;
  const candidate = acceptableRedirectUri(value);
  if (!candidate || !isLoopbackRedirect(candidate)) return false;
  return registered.some((entry) => {
    const parsed = acceptableRedirectUri(entry);
    return (
      parsed !== null &&
      isLoopbackRedirect(parsed) &&
      parsed.hostname === candidate.hostname &&
      parsed.pathname === candidate.pathname &&
      parsed.search === candidate.search
    );
  });
}


// --- metadata ----------------------------------------------------------------

export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    device_authorization_endpoint: `${issuer}/device_authorization`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    registration_endpoint: `${issuer}/register`,
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(config: { issuer: string; resource: string }) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
  };
}

// --- helpers -----------------------------------------------------------------

function nowMs(config: OAuthConfig): number {
  return config.now ? config.now() : Date.now();
}

function nowSeconds(config: OAuthConfig): number {
  return Math.floor(nowMs(config) / 1000);
}

function htmlPage(title: string, inner: string): string {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    `<title>${escapeHtml(title)}</title>`,
    "<style>body{font-family:system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem}",
    "label{display:block;margin:.75rem 0 .25rem}input{width:100%;padding:.5rem;font-size:1rem}",
    "button{margin-top:1rem;padding:.5rem 1rem;font-size:1rem}</style>",
    `</head><body>${inner}</body></html>`,
  ].join("");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function htmlResult(statusCode: number, title: string, inner: string): OAuthResult {
  return {
    statusCode,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: htmlPage(title, inner),
  };
}

function jsonResult(statusCode: number, body: unknown): OAuthResult {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body,
  };
}

function oauthError(statusCode: number, error: string, description: string): OAuthResult {
  return jsonResult(statusCode, { error, error_description: description });
}

function parseParams(body: string, contentType: string | undefined): URLSearchParams {
  const params = new URLSearchParams();
  if (contentType?.toLowerCase().startsWith("application/json")) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed ?? {})) {
        if (typeof value === "string") params.set(key, value);
      }
    } catch {
      // fall through with empty params
    }
    return params;
  }
  return new URLSearchParams(body);
}

function redirectWith(
  redirectUri: string,
  values: Record<string, string>,
  fragment = false,
): OAuthResult {
  const url = new URL(redirectUri);
  const search = new URLSearchParams(url.search);
  for (const [key, value] of Object.entries(values)) search.set(key, value);
  if (fragment) {
    url.hash = search.toString();
    url.search = "";
  } else {
    url.search = search.toString();
  }
  return {
    statusCode: 302,
    headers: { location: url.toString(), "cache-control": "no-store" },
    body: "",
  };
}

function hiddenInputs(params: URLSearchParams, keys: string[]): string {
  return keys
    .map((key) => {
      const value = params.get(key);
      return value === null
        ? ""
        : `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`;
    })
    .join("");
}

const AUTHORIZE_KEYS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "state",
  "resource",
];

// --- client registration (RFC 7591) ------------------------------------------

/**
 * Dynamic Client Registration. Registration is unauthenticated and is only a
 * compatibility shim: it gives clients that insist on a registration_endpoint a
 * client_id and records their redirect URIs so /authorize can bind to them. It is
 * not a trust boundary — unknown client_ids are accepted with any valid redirect
 * URI unless a strict allow-list is configured.
 */
export async function handleRegister(
  body: string,
  contentType: string | undefined,
  config: OAuthConfig,
): Promise<OAuthResult> {
  const invalid = (description: string) => oauthError(400, "invalid_client_metadata", description);
  if (!contentType?.toLowerCase().startsWith("application/json")) {
    return invalid("registration requests must be application/json");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return invalid("body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid("body must be a JSON object");
  }
  const meta = parsed as Record<string, unknown>;

  const rawRedirects = meta.redirect_uris;
  if (
    !Array.isArray(rawRedirects) ||
    rawRedirects.length < 1 ||
    rawRedirects.length > MAX_CLIENT_REDIRECT_URIS ||
    rawRedirects.some((value) => typeof value !== "string" || acceptableRedirectUri(value) === null)
  ) {
    return invalid(
      `redirect_uris must be 1-${MAX_CLIENT_REDIRECT_URIS} HTTPS URLs or HTTP loopback addresses`,
    );
  }
  const redirectUris = [...new Set(rawRedirects as string[])];

  const authMethod = meta.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== "none") {
    return invalid("only token_endpoint_auth_method none is supported");
  }
  const grantTypes = meta.grant_types ?? ["authorization_code", "refresh_token"];
  if (
    !Array.isArray(grantTypes) ||
    !grantTypes.includes("authorization_code") ||
    grantTypes.some((grant) => grant !== "authorization_code" && grant !== "refresh_token")
  ) {
    return invalid("grant_types must be a subset of authorization_code and refresh_token");
  }
  const responseTypes = meta.response_types ?? ["code"];
  if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== "code") {
    return invalid('response_types must be ["code"]');
  }
  const clientName =
    typeof meta.client_name === "string" && meta.client_name.trim()
      ? meta.client_name.trim().slice(0, 200)
      : "Unnamed client";

  const now = nowSeconds(config);
  const clientId = `client-${randomToken(18)}`;
  const expiresAt = now + CLIENT_TTL_SECONDS;
  const record: ClientRecord = { clientId, clientName, redirectUris, issuedAt: now, expiresAt };
  await config.store.put("CLIENT", clientId, record, { expiresAt });
  return jsonResult(201, {
    client_id: clientId,
    client_id_issued_at: now,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  });
}

// --- authorization endpoint --------------------------------------------------

async function storeAuthCode(store: Store, code: string, record: AuthCodeRecord): Promise<void> {
  await store.put("AUTH_CODE", sha256Hex(code), record, {
    ifNotExists: true,
    expiresAt: record.expiresAt,
  });
}

export async function handleAuthorize(
  method: string,
  rawQuery: string,
  body: string,
  contentType: string | undefined,
  config: OAuthConfig,
): Promise<OAuthResult> {
  const params = method === "POST" ? parseParams(body, contentType) : new URLSearchParams(rawQuery);
  const redirectUri = params.get("redirect_uri") ?? "";
  const redirect = acceptableRedirectUri(redirectUri);
  const state = params.get("state");
  // Errors are only sent back to the redirect URI after the password was accepted;
  // otherwise an unauthenticated /authorize link would be an open redirector.
  const fail = (error: string, description: string, authenticated = false): OAuthResult =>
    authenticated && redirect !== null
      ? redirectWith(redirectUri, {
          error,
          error_description: description,
          ...(state && STATE_RE.test(state) ? { state } : {}),
        })
      : htmlResult(
          400,
          "Authorization error",
          `<h1>Authorization error</h1><p>${escapeHtml(description)}</p>`,
        );

  if (params.get("response_type") !== "code") {
    return fail("unsupported_response_type", "response_type must be code");
  }
  const clientId = params.get("client_id");
  if (!clientId || clientId.length > 200) return fail("invalid_request", "client_id is required");
  if (redirect === null) {
    return fail(
      "invalid_request",
      "redirect_uri must be an HTTPS URL or an HTTP loopback address (127.0.0.1, [::1] or localhost)",
    );
  }
  const client = await config.store.get<ClientRecord>("CLIENT", clientId);
  const strict = config.allowedRedirects.length > 0;
  if (
    (strict && !redirectMatches(redirectUri, config.allowedRedirects)) ||
    (client !== null && !redirectMatches(redirectUri, client.redirectUris))
  ) {
    return fail("invalid_request", "redirect_uri is not allowed for this client");
  }
  if (state !== null && !STATE_RE.test(state)) {
    return fail("invalid_request", "state is malformed");
  }
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !CHALLENGE_RE.test(challenge)) {
    return fail("invalid_request", "PKCE S256 code_challenge is required");
  }
  const resource = params.get("resource") ?? config.resource;
  if (resource !== config.resource) {
    return fail("invalid_target", "resource does not match this server");
  }
  const scope = params.get("scope") ?? SCOPE;
  if (!scope.split(" ").every((s) => s === SCOPE)) {
    return fail("invalid_scope", "unsupported scope");
  }

  const clientLabel = client?.clientName ? `${client.clientName} (${clientId})` : clientId;
  const destination = redirect.origin;
  const consent = (statusCode: number, title: string, note = ""): OAuthResult =>
    htmlResult(
      statusCode,
      title,
      `<h1>Authorize access</h1>` +
        (note ? `<p>${escapeHtml(note)}</p>` : "") +
        `<p><strong>${escapeHtml(clientLabel)}</strong> is asking for access to your sites.</p>` +
        `<p>After you sign in, a one-time code will be sent to <strong>${escapeHtml(destination)}</strong>:</p>` +
        `<p><code>${escapeHtml(redirectUri)}</code></p>` +
        `<p>Only continue if you started this from that address. If you did not, close this page.</p>` +
        `<form method="post" action="/authorize">` +
        hiddenInputs(params, AUTHORIZE_KEYS) +
        `<label for="password">Password</label>` +
        `<input id="password" name="password" type="password" autocomplete="current-password" required>` +
        `<button type="submit">Authorize</button></form>`,
    );

  if (method === "GET") return consent(200, "Authorize");
  if (method !== "POST") return oauthError(405, "invalid_request", "method not allowed");

  if (!passwordMatches(params.get("password"), config.passwordHash)) {
    return consent(401, "Sign in failed", "Password was not accepted.");
  }

  const subject = config.allowedSubjects[0];
  if (!subject) return fail("server_error", "no subjects configured", true);
  const code = randomToken(32);
  const record: AuthCodeRecord = {
    clientId,
    redirectUri,
    challenge,
    scope,
    resource,
    subject,
    expiresAt: nowSeconds(config) + AUTH_CODE_TTL_SECONDS,
  };
  await storeAuthCode(config.store, code, record);
  if (client !== null) {
    // Keep an actively used dynamic registration alive.
    const expiresAt = nowSeconds(config) + CLIENT_TTL_SECONDS;
    await config.store.put("CLIENT", clientId, { ...client, expiresAt }, { expiresAt });
  }
  return redirectWith(redirectUri, {
    code,
    ...(state ? { state } : {}),
    iss: config.issuer,
  });
}

// --- token endpoint ----------------------------------------------------------

async function issueTokens(
  config: OAuthConfig,
  subject: string,
  clientId: string,
  scope: string,
): Promise<Record<string, unknown>> {
  const now = nowSeconds(config);
  const access = randomToken(32);
  const refresh = randomToken(32);
  const accessRecord: TokenRecord = {
    subject,
    clientId,
    scope,
    issuedAt: now,
    expiresAt: now + ACCESS_TTL_SECONDS,
  };
  const refreshRecord: TokenRecord = {
    subject,
    clientId,
    scope,
    issuedAt: now,
    expiresAt: now + REFRESH_TTL_SECONDS,
  };
  await config.store.put("ACCESS_TOKEN", sha256Hex(access), accessRecord, {
    expiresAt: accessRecord.expiresAt,
  });
  await config.store.put("REFRESH_TOKEN", sha256Hex(refresh), refreshRecord, {
    expiresAt: refreshRecord.expiresAt,
  });
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
    scope,
    refresh_token: refresh,
  };
}

/** client_id from the form body, or from HTTP Basic auth (client_secret_basic clients). */
function requestClientId(params: URLSearchParams, authorization: string | undefined): string {
  const bodyId = params.get("client_id");
  if (bodyId) return bodyId;
  if (authorization) {
    const match = /^Basic\s+(.+)$/i.exec(authorization.trim());
    if (match) {
      try {
        const decoded = Buffer.from(match[1], "base64").toString("utf8");
        const id = decodeURIComponent(decoded.split(":")[0] ?? "");
        if (id) return id;
      } catch {
        // fall through: treat as no client id
      }
    }
  }
  return "";
}

export async function handleToken(
  body: string,
  contentType: string | undefined,
  config: OAuthConfig,
  authorization?: string,
): Promise<OAuthResult> {
  const params = parseParams(body, contentType);
  const grantType = params.get("grant_type");
  const clientId = requestClientId(params, authorization);

  if (grantType === "authorization_code") {
    const code = params.get("code") ?? "";
    const verifier = params.get("code_verifier") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    if (code.length < 1 || code.length > 512) return oauthError(400, "invalid_request", "code required");
    const key = sha256Hex(code);
    // Validate before consuming so a bad redirect/client/verifier does not burn a
    // valid code; take() then redeems it atomically so only one caller can win.
    const record = await config.store.get<AuthCodeRecord>("AUTH_CODE", key);
    if (!record) return oauthError(400, "invalid_grant", "invalid or expired code");
    if (record.expiresAt <= nowSeconds(config)) {
      await config.store.delete("AUTH_CODE", key);
      return oauthError(400, "invalid_grant", "code expired");
    }
    if (record.clientId !== clientId) return oauthError(400, "invalid_grant", "client mismatch");
    if (record.redirectUri !== redirectUri) return oauthError(400, "invalid_grant", "redirect mismatch");
    if (!VERIFIER_RE.test(verifier)) return oauthError(400, "invalid_grant", "invalid verifier");
    if (!constantTimeEquals(s256(verifier), record.challenge)) {
      return oauthError(400, "invalid_grant", "PKCE verification failed");
    }
    if (!config.allowedSubjects.includes(record.subject)) {
      return oauthError(400, "invalid_grant", "subject not allowed");
    }
    if (!(await config.store.take<AuthCodeRecord>("AUTH_CODE", key))) {
      return oauthError(400, "invalid_grant", "invalid or expired code");
    }
    return jsonResult(200, await issueTokens(config, record.subject, record.clientId, record.scope));
  }

  if (grantType === "refresh_token") {
    const refresh = params.get("refresh_token") ?? "";
    if (refresh.length < 1 || refresh.length > 512) {
      return oauthError(400, "invalid_request", "refresh_token required");
    }
    const key = sha256Hex(refresh);
    const record = await config.store.get<TokenRecord>("REFRESH_TOKEN", key);
    if (!record) return oauthError(400, "invalid_grant", "invalid refresh token");
    if (record.expiresAt <= nowSeconds(config)) {
      await config.store.delete("REFRESH_TOKEN", key);
      return oauthError(400, "invalid_grant", "refresh expired");
    }
    if (clientId && record.clientId !== clientId) return oauthError(400, "invalid_grant", "client mismatch");
    if (!config.allowedSubjects.includes(record.subject)) {
      return oauthError(400, "invalid_grant", "subject not allowed");
    }
    // Rotation is a conditional delete: a concurrent refresh with the same token loses.
    if (!(await config.store.take<TokenRecord>("REFRESH_TOKEN", key))) {
      return oauthError(400, "invalid_grant", "invalid refresh token");
    }
    return jsonResult(200, await issueTokens(config, record.subject, record.clientId, record.scope));
  }

  if (grantType === DEVICE_GRANT) {
    const deviceCode = params.get("device_code") ?? "";
    if (deviceCode.length < 1 || deviceCode.length > 512) {
      return oauthError(400, "invalid_request", "device_code required");
    }
    const key = sha256Hex(deviceCode);
    const record = await config.store.get<DeviceCodeRecord>("DEVICE_CODE", key);
    if (!record || record.expiresAt <= nowSeconds(config)) {
      return oauthError(400, "expired_token", "device code expired or unknown");
    }
    if (clientId && record.clientId !== clientId) return oauthError(400, "invalid_grant", "client mismatch");
    if (record.status === "pending") {
      return oauthError(400, "authorization_pending", "waiting for approval");
    }
    if (record.status === "denied") {
      await config.store.take("DEVICE_CODE", key);
      return oauthError(400, "access_denied", "access denied");
    }
    if (!(await config.store.take<DeviceCodeRecord>("DEVICE_CODE", key))) {
      return oauthError(400, "expired_token", "device code expired or unknown");
    }
    await config.store.delete("DEVICE_USER", record.userCode);
    const subject = record.subject ?? config.allowedSubjects[0];
    if (!subject || !config.allowedSubjects.includes(subject)) {
      return oauthError(400, "invalid_grant", "subject not allowed");
    }
    return jsonResult(200, await issueTokens(config, subject, record.clientId, record.scope));
  }

  return oauthError(400, "unsupported_grant_type", "unsupported grant_type");
}

// --- revocation --------------------------------------------------------------

export async function handleRevoke(
  body: string,
  contentType: string | undefined,
  config: OAuthConfig,
): Promise<OAuthResult> {
  const params = parseParams(body, contentType);
  const token = params.get("token") ?? "";
  if (token.length >= 1 && token.length <= 512) {
    const key = sha256Hex(token);
    await config.store.delete("ACCESS_TOKEN", key);
    await config.store.delete("REFRESH_TOKEN", key);
  }
  return jsonResult(200, {});
}

// --- device flow -------------------------------------------------------------

function newUserCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (const byte of bytes) raw += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export async function handleDeviceAuthorization(
  body: string,
  contentType: string | undefined,
  config: OAuthConfig,
): Promise<OAuthResult> {
  const params = parseParams(body, contentType);
  const clientId = params.get("client_id") ?? "";
  if (!clientId || clientId.length > 200) {
    return oauthError(400, "invalid_request", "client_id is required");
  }
  const scope = params.get("scope") ?? SCOPE;
  if (!scope.split(" ").every((s) => s === SCOPE)) {
    return oauthError(400, "invalid_scope", "unsupported scope");
  }
  const deviceCode = randomToken(32);
  const userCode = newUserCode();
  const expiresAt = nowSeconds(config) + DEVICE_TTL_SECONDS;
  const record: DeviceCodeRecord = {
    clientId,
    scope,
    userCode,
    status: "pending",
    expiresAt,
  };
  const hash = sha256Hex(deviceCode);
  await config.store.put("DEVICE_CODE", hash, record, { expiresAt });
  await config.store.put(
    "DEVICE_USER",
    userCode,
    { deviceCodeHash: hash, expiresAt } satisfies DeviceUserRecord,
    { expiresAt },
  );
  return jsonResult(200, {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${config.issuer}/device`,
    verification_uri_complete: `${config.issuer}/device?user_code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_TTL_SECONDS,
    interval: DEVICE_POLL_INTERVAL_SECONDS,
  });
}

export async function handleDevicePage(
  method: string,
  rawQuery: string,
  body: string,
  contentType: string | undefined,
  config: OAuthConfig,
): Promise<OAuthResult> {
  const form = (params: URLSearchParams, statusCode: number, note = ""): OAuthResult =>
    htmlResult(
      statusCode,
      "Approve device",
      `<h1>Approve device</h1>${note ? `<p>${escapeHtml(note)}</p>` : ""}` +
        `<form method="post" action="/device">` +
        `<label for="user_code">Code</label>` +
        `<input id="user_code" name="user_code" value="${escapeHtml(params.get("user_code") ?? "")}" required>` +
        `<label for="password">Password</label>` +
        `<input id="password" name="password" type="password" autocomplete="current-password" required>` +
        `<button type="submit">Approve</button></form>`,
    );

  if (method === "GET") {
    return form(new URLSearchParams(rawQuery), 200);
  }
  if (method !== "POST") return oauthError(405, "invalid_request", "method not allowed");

  const params = parseParams(body, contentType);
  const userCode = (params.get("user_code") ?? "").trim().toUpperCase();
  if (!passwordMatches(params.get("password"), config.passwordHash)) {
    return htmlResult(
      401,
      "Sign in failed",
      `<h1>Sign in failed</h1><p>Password was not accepted.</p>` +
        `<p><a href="/device">Try again</a></p>`,
    );
  }
  const user = await config.store.get<DeviceUserRecord>("DEVICE_USER", userCode);
  if (!user) return htmlResult(400, "Unknown code", `<h1>Unknown code</h1>`);
  const record = await config.store.get<DeviceCodeRecord>("DEVICE_CODE", user.deviceCodeHash);
  if (!record || record.expiresAt <= nowSeconds(config)) {
    return htmlResult(400, "Expired code", `<h1>This code has expired</h1>`);
  }
  const subject = config.allowedSubjects[0] ?? "";
  record.status = "approved";
  record.subject = subject;
  await config.store.put("DEVICE_CODE", user.deviceCodeHash, record, {
    expiresAt: record.expiresAt,
  });
  return htmlResult(
    200,
    "Device approved",
    `<h1>Device approved</h1><p>You can return to your agent.</p>`,
  );
}
