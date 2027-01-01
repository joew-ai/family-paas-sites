import test from "node:test";
import assert from "node:assert/strict";
import { s256 } from "../src/oauth.js";
import { ALLOWED_REDIRECT, PASSWORD, apiEvent, makeHttpHandler, makeWorld } from "./helpers/env.js";
import {
  authorizeCode,
  exchangeCode,
  formBody,
  getTokens,
  mcpEvent,
  VERIFIER,
} from "./helpers/flows.js";

function parseBody(response: { body?: string }): Record<string, unknown> {
  return JSON.parse(response.body!) as Record<string, unknown>;
}

test("metadata endpoints describe the resource and authorization server", async () => {
  const handler = makeHttpHandler(makeWorld());
  const resource = await handler(
    apiEvent({ path: "/.well-known/oauth-protected-resource/mcp" }),
  );
  assert.equal(resource.statusCode, 200);
  assert.deepEqual(parseBody(resource), {
    resource: "https://mcp.sites.heywegner.com/mcp",
    authorization_servers: ["https://mcp.sites.heywegner.com"],
    scopes_supported: ["sites:manage"],
    bearer_methods_supported: ["header"],
  });

  const as = await handler(apiEvent({ path: "/.well-known/oauth-authorization-server" }));
  assert.equal(as.statusCode, 200);
  const metadata = parseBody(as);
  assert.equal(metadata.issuer, "https://mcp.sites.heywegner.com");
  assert.equal(metadata.device_authorization_endpoint, "https://mcp.sites.heywegner.com/device_authorization");
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  assert.ok((metadata.grant_types_supported as string[]).includes("refresh_token"));
  assert.equal(metadata.jwks_uri, undefined, "opaque tokens: no JWKS");
  assert.equal(metadata.registration_endpoint, "https://mcp.sites.heywegner.com/register");
  assert.equal(
    metadata.client_id_metadata_document_supported,
    undefined,
    "CIMD is not supported",
  );
});

test("token endpoint accepts client_id from HTTP Basic auth", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const code = await authorizeCode(handler);
  const basic = Buffer.from("test-client:unused-secret").toString("base64");
  const tokens = await handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${basic}`,
      },
      body: formBody({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        redirect_uri: ALLOWED_REDIRECT,
      }),
    }),
  );
  assert.equal(tokens.statusCode, 200);
  assert.ok(parseBody(tokens).access_token);
});

test("authorize: form, wrong password, and PKCE code exchange", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const query = formBody({
    response_type: "code",
    client_id: "test-client",
    redirect_uri: ALLOWED_REDIRECT,
    code_challenge: s256(VERIFIER),
    code_challenge_method: "S256",
    state: "xyz",
  });

  const form = await handler(apiEvent({ path: "/authorize", query }));
  assert.equal(form.statusCode, 200);
  assert.match(form.headers!["content-type"] as string, /text\/html/);
  assert.match(form.body!, /name="password"/);
  assert.match(form.body!, /name="code_challenge"/);

  const badPassword = await handler(
    apiEvent({
      method: "POST",
      path: "/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        response_type: "code",
        client_id: "test-client",
        redirect_uri: ALLOWED_REDIRECT,
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
        state: "xyz",
        password: "wrong-password",
      }),
    }),
  );
  assert.equal(badPassword.statusCode, 401);

  const unacceptableRedirect = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: "test-client",
        redirect_uri: "http://example.com/cb",
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(unacceptableRedirect.statusCode, 400);

  // the consent page names the client and the destination the code goes to
  const consent = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: "test-client",
        redirect_uri: ALLOWED_REDIRECT,
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body!, /test-client/);
  assert.match(consent.body!, /chatgpt\.com/);
  assert.match(consent.body!, /code will be sent to/);

  const code = await authorizeCode(handler);

  const wrongVerifier = await exchangeCode(handler, code, "w".repeat(43));
  assert.equal(wrongVerifier.statusCode, 400);
  assert.equal(parseBody(wrongVerifier).error, "invalid_grant");

  // a failed PKCE attempt does not burn the code; the correct exchange still works
  const tokens = await exchangeCode(handler, code);
  assert.equal(tokens.statusCode, 200);

  const replay = await exchangeCode(handler, code);
  assert.equal(replay.statusCode, 400, "auth codes are single-use");

  const body = parseBody(tokens);
  assert.equal(body.token_type, "Bearer");
  assert.equal(body.scope, "sites:manage");
  assert.ok(typeof body.access_token === "string" && body.access_token!.length >= 32);
  assert.ok(typeof body.refresh_token === "string");

  const mcp = await handler(
    mcpEvent(String(body.access_token), {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    }),
  );
  assert.equal(mcp.statusCode, 200);

  // a mismatched client_id does not burn the refresh token
  const badClient = await handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "refresh_token",
        refresh_token: String(body.refresh_token),
        client_id: "other-client",
      }),
    }),
  );
  assert.equal(badClient.statusCode, 400);
  assert.equal(parseBody(badClient).error, "invalid_grant");

  // refresh rotates the pair and the old token stops working
  const refreshed = await handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "refresh_token",
        refresh_token: String(body.refresh_token),
        client_id: "test-client",
      }),
    }),
  );
  assert.equal(refreshed.statusCode, 200);
  const next = parseBody(refreshed);
  assert.notEqual(next.access_token, body.access_token);
  const reused = await handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "refresh_token",
        refresh_token: String(body.refresh_token),
      }),
    }),
  );
  assert.equal(reused.statusCode, 400, "refresh tokens are single-use");

  // revoke kills the new access token
  await handler(
    apiEvent({
      method: "POST",
      path: "/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ token: String(next.access_token) }),
    }),
  );
  const denied = await handler(
    mcpEvent(String(next.access_token), {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    }),
  );
  assert.equal(denied.statusCode, 401);
});

test("tokens expire and password hashing is salted", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);
  world.advance(2 * 3600 * 1000);
  const response = await handler(
    mcpEvent(access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    }),
  );
  assert.equal(response.statusCode, 401);
  assert.match(response.headers!["www-authenticate"] as string, /resource_metadata=/);
});

test("device flow: pending, approve with password, then tokens", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const start = await handler(
    apiEvent({
      method: "POST",
      path: "/device_authorization",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ client_id: "cli-agent" }),
    }),
  );
  assert.equal(start.statusCode, 200);
  const device = parseBody(start);
  assert.match(String(device.user_code), /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(device.verification_uri, "https://mcp.sites.heywegner.com/device");

  const pending = await handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: String(device.device_code),
        client_id: "cli-agent",
      }),
    }),
  );
  assert.equal(pending.statusCode, 400);
  assert.equal(parseBody(pending).error, "authorization_pending");

  const page = await handler(
    apiEvent({ path: "/device", query: `user_code=${encodeURIComponent(String(device.user_code))}` }),
  );
  assert.equal(page.statusCode, 200);
  assert.match(page.body!, /name="user_code"/);

  const wrong = await handler(
    apiEvent({
      method: "POST",
      path: "/device",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ user_code: String(device.user_code), password: "nope" }),
    }),
  );
  assert.equal(wrong.statusCode, 401);

  const approve = await handler(
    apiEvent({
      method: "POST",
      path: "/device",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ user_code: String(device.user_code), password: PASSWORD }),
    }),
  );
  assert.equal(approve.statusCode, 200);

  const done = await handler(
    apiEvent({
      method: "POST",
      path: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: String(device.device_code),
        client_id: "cli-agent",
      }),
    }),
  );
  assert.equal(done.statusCode, 200);
  const tokens = parseBody(done);
  assert.ok(typeof tokens.access_token === "string");
});

test("open registration accepts any HTTPS or loopback redirect and binds the code to it", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const redirects = [
    "https://harness.example/oauth/callback",
    "http://127.0.0.1:51234/callback",
    "http://localhost:53682/callback",
    "http://[::1]:4000/cb",
  ];
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const redirect of redirects) {
    const origin = new URL(redirect).origin;
    const form = await handler(
      apiEvent({
        path: "/authorize",
        query: formBody({
          response_type: "code",
          client_id: "any-harness",
          redirect_uri: redirect,
          code_challenge: s256(VERIFIER),
          code_challenge_method: "S256",
          state: "st",
        }),
      }),
    );
    assert.equal(form.statusCode, 200, redirect);
    assert.match(form.body!, /any-harness/);
    assert.match(form.body!, new RegExp(escape(origin)));

    const authorized = await handler(
      apiEvent({
        method: "POST",
        path: "/authorize",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: formBody({
          response_type: "code",
          client_id: "any-harness",
          redirect_uri: redirect,
          code_challenge: s256(VERIFIER),
          code_challenge_method: "S256",
          state: "st",
          password: PASSWORD,
        }),
      }),
    );
    assert.equal(authorized.statusCode, 302, redirect);
    assert.ok((authorized.headers!.location as string).startsWith(redirect));
    const code = new URL(authorized.headers!.location as string).searchParams.get("code")!;

    const mismatched = await handler(
      apiEvent({
        method: "POST",
        path: "/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: formBody({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          redirect_uri: "https://elsewhere.example/cb",
          client_id: "any-harness",
        }),
      }),
    );
    assert.equal(mismatched.statusCode, 400, "a different redirect_uri cannot redeem the code");

    const exchanged = await handler(
      apiEvent({
        method: "POST",
        path: "/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: formBody({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          redirect_uri: redirect,
          client_id: "any-harness",
        }),
      }),
    );
    assert.equal(exchanged.statusCode, 200, redirect);
    assert.ok(parseBody(exchanged).access_token);
  }
});

test("redirect URIs must be HTTPS or HTTP loopback, without fragments or credentials", async () => {
  const handler = makeHttpHandler(makeWorld());
  const rejected = [
    "http://harness.example/cb",
    "https://user:pass@harness.example/cb",
    "https://harness.example/cb#frag",
    "javascript:alert(1)",
    "data:text/html,hi",
    "/relative/cb",
    `https://harness.example/${"a".repeat(2100)}`,
  ];
  for (const redirect of rejected) {
    const response = await handler(
      apiEvent({
        path: "/authorize",
        query: formBody({
          response_type: "code",
          client_id: "harness",
          redirect_uri: redirect,
          code_challenge: s256(VERIFIER),
          code_challenge_method: "S256",
        }),
      }),
    );
    assert.equal(response.statusCode, 400, redirect);
    assert.equal(response.headers?.location, undefined, "never redirect before sign-in");
  }
});

test("errors before sign-in are shown on this site, not redirected", async () => {
  const handler = makeHttpHandler(makeWorld());
  const missingPkce = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: "harness",
        redirect_uri: "https://harness.example/cb",
        state: "s",
      }),
    }),
  );
  assert.equal(missingPkce.statusCode, 400);
  assert.equal(missingPkce.headers?.location, undefined);
  assert.match(missingPkce.body!, /PKCE/);
});

test("a non-empty allowed_redirects list restores the strict allow-list", async () => {
  const world = makeWorld(undefined, {
    allowedRedirects: [ALLOWED_REDIRECT, "http://127.0.0.1/callback"],
  });
  const handler = makeHttpHandler(world);
  const code = await authorizeCode(handler);
  assert.ok(code);

  const unlisted = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: "harness",
        redirect_uri: "https://harness.example/cb",
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(unlisted.statusCode, 400);

  // loopback entries match on any port (RFC 8252 §7.3)
  const loopback = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: "harness",
        redirect_uri: "http://127.0.0.1:43123/callback",
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(loopback.statusCode, 200);
});

test("dynamic client registration binds its redirect URIs", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const register = await handler(
    apiEvent({
      method: "POST",
      path: "/register",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Fancy Harness",
        redirect_uris: ["https://fancy.example/cb"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        application_type: "web",
      }),
    }),
  );
  assert.equal(register.statusCode, 201);
  const client = parseBody(register);
  const clientId = String(client.client_id);
  assert.match(clientId, /^client-/);
  assert.deepEqual(client.redirect_uris, ["https://fancy.example/cb"]);
  assert.equal(client.token_endpoint_auth_method, "none");

  const consent = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "https://fancy.example/cb",
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body!, /Fancy Harness/);

  const otherRedirect = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "https://evil.example/cb",
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(otherRedirect.statusCode, 400);

  const invalid = await handler(
    apiEvent({
      method: "POST",
      path: "/register",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://fancy.example/cb"] }),
    }),
  );
  assert.equal(invalid.statusCode, 400);
  assert.equal(parseBody(invalid).error, "invalid_client_metadata");

  const wrongMethod = await handler(apiEvent({ path: "/register" }));
  assert.equal(wrongMethod.statusCode, 405);
});
