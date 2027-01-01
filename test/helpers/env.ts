import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { createAuthenticator } from "../../src/auth.js";
import { createHttpHandler } from "../../src/http.js";
import { MemoryKvsWriter } from "../../src/kvs.js";
import { MemoryObjectStore } from "../../src/objects.js";
import { hashPassword, type OAuthConfig } from "../../src/oauth.js";
import type { SiteDeps } from "../../src/sites.js";
import { MemoryStore } from "../../src/store.js";

export const PASSWORD = "correct horse battery staple";
export const ISSUER = "https://mcp.sites.heywegner.com";
export const RESOURCE = `${ISSUER}/mcp`;
export const ALLOWED_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

export interface World {
  store: MemoryStore;
  objects: MemoryObjectStore;
  kvs: MemoryKvsWriter;
  deps: SiteDeps;
  oauth: OAuthConfig;
  now: () => number;
  advance(ms: number): void;
}

export function makeWorld(
  startMs = Date.parse("2026-12-30T12:00:00Z"),
  options: { allowedRedirects?: string[] } = {},
): World {
  let current = startMs;
  const now = () => current;
  const store = new MemoryStore(now);
  const objects = new MemoryObjectStore();
  const kvs = new MemoryKvsWriter();
  const deps: SiteDeps = { store, objects, kvs, now: () => new Date(current) };
  const oauth: OAuthConfig = {
    issuer: ISSUER,
    resource: RESOURCE,
    allowedSubjects: ["joe"],
    // Empty by default: open registration (any HTTPS or HTTP loopback redirect).
    allowedRedirects: options.allowedRedirects ?? [],
    passwordHash: hashPassword(PASSWORD),
    store,
    now,
  };
  return {
    store,
    objects,
    kvs,
    deps,
    oauth,
    now,
    advance(ms) {
      current += ms;
    },
  };
}

export function makeHttpHandler(world: World) {
  return createHttpHandler({
    issuer: ISSUER,
    resource: RESOURCE,
    oauth: world.oauth,
    mcp: {
      issuer: ISSUER,
      resource: RESOURCE,
      allowedOrigins: ["https://chatgpt.com"],
      deps: world.deps,
      authenticate: createAuthenticator(world.store, {
        allowedSubjects: ["joe"],
        now: world.now,
      }),
    },
  });
}

export function apiEvent(options: {
  method?: string;
  path: string;
  query?: string;
  body?: string;
  headers?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: options.path,
    rawQueryString: options.query ?? "",
    headers: Object.fromEntries(
      Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    ),
    requestContext: {
      http: { method: options.method ?? "GET", path: options.path },
      apiId: "test",
      requestId: "req-1",
    },
    body: options.body,
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}
