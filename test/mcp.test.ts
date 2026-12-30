import test from "node:test";
import assert from "node:assert/strict";
import { TOOLS } from "../src/mcp.js";
import { apiEvent, makeHttpHandler, makeWorld } from "./helpers/env.js";
import { callTool, getTokens, mcpEvent } from "./helpers/flows.js";

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  },
};

function parse(response: { body?: string }): Record<string, unknown> {
  return JSON.parse(response.body!) as Record<string, unknown>;
}

test("unauthenticated and mis-scoped requests are rejected with a challenge", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);

  const missing = await handler(mcpEvent(undefined, INIT));
  assert.equal(missing.statusCode, 401);
  assert.match(missing.headers!["www-authenticate"] as string, /resource_metadata="https:\/\/mcp\.sites\.heywegner\.com/);

  const badToken = await handler(mcpEvent("not-a-real-token", INIT));
  assert.equal(badToken.statusCode, 401);

  // a valid token for a disallowed subject is forbidden
  const { access_token } = await getTokens(world, handler);
  const response = await handler(
    mcpEvent(access_token, INIT, { headers: { origin: "https://evil.test" } }),
  );
  assert.equal(response.statusCode, 403);

  // a token without the required scope is 403 insufficient_scope
  const { sha256Hex } = await import("../src/tokens.js");
  await world.store.put(
    "ACCESS_TOKEN",
    sha256Hex(access_token),
    {
      subject: "joe",
      clientId: "test-client",
      scope: "something:else",
      issuedAt: Math.floor(world.now() / 1000),
      expiresAt: Math.floor(world.now() / 1000) + 3600,
    },
    { expiresAt: Math.floor(world.now() / 1000) + 3600 },
  );
  const scoped = await handler(mcpEvent(access_token, INIT));
  assert.equal(scoped.statusCode, 403);
  assert.match(scoped.headers!["www-authenticate"] as string, /insufficient_scope/);
});

test("initialize, tools/list and protocol checks", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);

  const init = await handler(
    mcpEvent(access_token, INIT, { headers: { "mcp-protocol-version": "2025-06-18" } }),
  );
  assert.equal(init.statusCode, 200);
  const initBody = parse(init);
  const result = initBody.result as Record<string, unknown>;
  assert.equal(result.protocolVersion, "2025-06-18");
  assert.deepEqual(result.serverInfo, { name: "family-paas-sites", version: "0.1.0" });

  const list = await handler(mcpEvent(access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
  const tools = (parse(list).result as { tools: { name: string; inputSchema: unknown }[] }).tools;
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    TOOLS.map((t) => t.name).sort(),
  );
  const create = tools.find((t) => t.name === "create_site")!;
  assert.ok(create.inputSchema, "tools expose JSON Schema");

  const notify = await handler(
    mcpEvent(access_token, { jsonrpc: "2.0", method: "notifications/initialized" }),
  );
  assert.equal(notify.statusCode, 202);

  const badVersion = await handler(
    mcpEvent(access_token, INIT, { headers: { "mcp-protocol-version": "1999-01-01" } }),
  );
  assert.equal(badVersion.statusCode, 400);

  const wrongContentType = await handler(
    mcpEvent(access_token, INIT, { headers: { "content-type": "text/plain" } }),
  );
  assert.equal(wrongContentType.statusCode, 415);

  const wrongAccept = await handler(
    mcpEvent(access_token, INIT, { headers: { accept: "application/json" } }),
  );
  assert.equal(wrongAccept.statusCode, 406);

  const unknownMethod = await handler(
    mcpEvent(access_token, { jsonrpc: "2.0", id: 3, method: "resources/list" }),
  );
  assert.equal((parse(unknownMethod).error as { code: number }).code, -32601);
});

test("full site lifecycle through MCP tools", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);

  const created = await callTool(handler, access_token, "create_site", { slug: "demo" });
  assert.equal(created.body.result?.isError, false);
  assert.equal(created.body.result?.structuredContent?.url, "https://demo.sites.heywegner.com/");

  const upload = await callTool(handler, access_token, "put_files", {
    slug: "demo",
    files: [{ path: "index.html", content_text: "<h1>demo</h1>" }],
  });
  assert.equal(upload.body.result?.structuredContent?.file_count, 1);

  const access = await callTool(handler, access_token, "set_access_code", {
    slug: "demo",
    code: "open sesame",
  });
  assert.equal(access.body.result?.structuredContent?.access_code_set, true);

  const fetched = await callTool(handler, access_token, "get_site", { slug: "demo" });
  assert.equal(fetched.body.result?.structuredContent?.file_count, 1);
  assert.equal(fetched.body.result?.structuredContent?.access_code_set, true);
  assert.equal(JSON.stringify(fetched.body).includes("open sesame"), false);

  const listed = await callTool(handler, access_token, "list_sites");
  assert.equal((listed.body.result?.structuredContent?.sites as unknown[]).length, 1);

  const permanent = await callTool(handler, access_token, "request_permanent", {
    slug: "demo",
    reason: "will keep",
  });
  const approval = permanent.body.result?.structuredContent as Record<string, unknown>;
  assert.equal(approval.status, "pending");
  assert.deepEqual(
    Object.keys(approval).sort(),
    ["expires_at", "reason", "request_id", "requested_at", "slug", "status"],
    "the approval token never reaches the agent",
  );
  assert.match(String(approval.request_id), /^[0-9a-f]{64}$/);

  const status = await callTool(handler, access_token, "get_approval", {
    request_id: String(approval.request_id),
  });
  assert.equal(status.body.result?.structuredContent?.status, "pending");

  const removedFile = await callTool(handler, access_token, "delete_files", {
    slug: "demo",
    paths: ["index.html"],
  });
  assert.equal(removedFile.body.result?.structuredContent?.file_count, 0);

  const removed = await callTool(handler, access_token, "delete_site", { slug: "demo" });
  assert.equal(removed.body.result?.structuredContent?.deleted, true);

  const gone = await callTool(handler, access_token, "get_site", { slug: "demo" });
  assert.equal(gone.body.result?.isError, true);
  const error = gone.body.result?.structuredContent?.error as { code: string };
  assert.equal(error.code, "site_not_found");
});

test("tool errors are safe and argument validation is enforced", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);

  const invalidArgs = await handler(
    mcpEvent(access_token, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "create_site", arguments: { slug: 42 } },
    }),
  );
  assert.equal(invalidArgs.statusCode, 200);
  assert.equal((parse(invalidArgs).error as { code: number }).code, -32602);

  const unknownTool = await handler(
    mcpEvent(access_token, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "rm_rf", arguments: {} },
    }),
  );
  assert.equal((parse(unknownTool).error as { code: number }).code, -32602);

  const reserved = await callTool(handler, access_token, "create_site", { slug: "mcp" });
  assert.equal(reserved.body.result?.isError, true);
  const error = reserved.body.result?.structuredContent?.error as { code: string; message: string };
  assert.equal(error.code, "invalid_slug");
  assert.match(error.message, /reserved/);
});

test("request bodies over the cap are rejected", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);
  const huge = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "put_files", arguments: { slug: "x", files: [{ path: "a.txt", content_text: "z".repeat(600 * 1024) }] } },
  });
  const response = await handler(
    apiEvent({
      method: "POST",
      path: "/mcp",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: huge,
    }),
  );
  assert.equal(response.statusCode, 413);
});
