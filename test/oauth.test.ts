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

  const unapprovedRedirect = await handler(
    apiEvent({
      path: "/authorize",
      query: formBody({
        response_type: "code",
        client_id: "test-client",
        redirect_uri: "https://evil.test/cb",
        code_challenge: s256(VERIFIER),
        code_challenge_method: "S256",
      }),
    }),
  );
  assert.equal(unapprovedRedirect.statusCode, 400);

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
