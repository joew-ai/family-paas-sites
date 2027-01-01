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
  const permanentTool = tools.find(
    (t) => t.name === "make_site_permanent",
  ) as { annotations?: { destructiveHint?: boolean } };
  assert.equal(
    permanentTool.annotations?.destructiveHint,
    true,
    "permanence is flagged destructive so clients can prompt",
  );

  const notify = await handler(
    mcpEvent(access_token, { jsonrpc: "2.0", method: "notifications/initialized" }),
  );
  assert.equal(notify.statusCode, 202);

  const badge = parse(
    await handler(
      mcpEvent(access_token, {
        jsonrpc: "2.0",
        id: 9,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }, { headers: { "mcp-protocol-version": "2025-11-25" } }),
    ),
  );
  assert.equal((badge.result as Record<string, unknown>).protocolVersion, "2025-11-25");

  const badVersion = await handler(
    mcpEvent(access_token, INIT, { headers: { "mcp-protocol-version": "1999-01-01" } }),
  );
  assert.equal(badVersion.statusCode, 400);
  const versionError = parse(badVersion).error as {
    code: number;
    data: { supported: string[]; requested: string };
  };
  assert.equal(versionError.code, -32022);
  assert.deepEqual(versionError.data.supported, ["2025-11-25", "2025-06-18", "2025-03-26"]);
  assert.equal(versionError.data.requested, "1999-01-01");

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

  const permanent = await callTool(handler, access_token, "make_site_permanent", {
    slug: "demo",
    reason: "keep for the family",
  });
  assert.equal(permanent.body.result?.isError, false);
  assert.equal(permanent.body.result?.structuredContent?.permanent, true);
  assert.ok(permanent.body.result?.structuredContent?.permanent_at);
  assert.equal(permanent.body.result?.structuredContent?.permanent_reason, "keep for the family");

  const refetched = await callTool(handler, access_token, "get_site", { slug: "demo" });
  assert.equal(refetched.body.result?.structuredContent?.permanent, true);
  assert.equal(refetched.body.result?.structuredContent?.days_remaining, null);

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
    params: { name: "put_files", arguments: { slug: "x", files: [{ path: "a.txt", content_text: "z".repeat(3_200 * 1024) }] } },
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

test("an upload at the advertised 2 MiB limit is accepted through /mcp", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);
  await callTool(handler, access_token, "create_site", { slug: "big" });

  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x61); // 2 MiB exactly
  const response = await handler(
    mcpEvent(access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "put_files",
        arguments: {
          slug: "big",
          files: [{ path: "big.bin", content_base64: bytes.toString("base64") }],
        },
      },
    }),
  );
  assert.equal(response.statusCode, 200, "request body fits inside MAX_REQUEST_BYTES");
  const body = JSON.parse(response.body!) as {
    result?: { isError?: boolean; structuredContent?: { byte_count?: number } };
  };
  assert.equal(body.result?.isError, false);
  assert.equal(body.result?.structuredContent?.byte_count, 2 * 1024 * 1024);
});

test("edge-changing tools tell the agent about CloudFront propagation", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);
  const listed = await handler(
    mcpEvent(access_token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  );
  const tools = (JSON.parse(listed.body!).result.tools ?? []) as { name: string; description: string }[];
  for (const name of ["create_site", "put_files", "delete_files", "set_access_code"]) {
    const tool = tools.find((t) => t.name === name)!;
    assert.match(tool.description, /CloudFront takes up to about 45 seconds/, name);
    assert.match(tool.description, /wait about 45 seconds/i, name);
  }
  assert.match(
    tools.find((t) => t.name === "delete_site")!.description,
    /up to about 45 seconds/,
  );
});
