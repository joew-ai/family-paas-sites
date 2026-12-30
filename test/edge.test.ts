import test from "node:test";
import assert from "node:assert/strict";
import {
  isResponse,
  loadEdgeRouter,
  loadGateHostCheck,
  makeRequest,
} from "./helpers/edge-sim.js";

const OPEN = JSON.stringify({ g: 0 });
const GATED = JSON.stringify({ g: 1, t: "tok_abcdefghijklmnopqrstuvwxyz012345" });

test("rejects hosts outside *.sites.heywegner.com", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: OPEN } });
  for (const host of [
    "d111111abcdef8.cloudfront.net",
    "sites.heywegner.com",
    "alpha.sites.heywegner.com.evil.test",
    "a.b.sites.heywegner.com",
    "ALPHA.SITES.HEYWEGNER.COM.evil.test",
  ]) {
    const result = await handler({ request: makeRequest(host) });
    assert.equal(isResponse(result) && result.statusCode, 404, host);
  }
});

test("rejects reserved labels even if present in the KVS", async () => {
  const { handler } = loadEdgeRouter({
    kvs: { api: OPEN, gate: OPEN, www: OPEN, admin: OPEN },
  });
  for (const label of ["api", "gate", "www", "admin"]) {
    const result = await handler({ request: makeRequest(`${label}.sites.heywegner.com`) });
    assert.equal(isResponse(result) && result.statusCode, 404, label);
  }
});

test("rewrites host + path to the site prefix and serves directory indexes", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: OPEN } });
  const root = await handler({ request: makeRequest("alpha.sites.heywegner.com", { uri: "/" }) });
  assert.ok(!isResponse(root));
  assert.equal(root.uri, "/sites/alpha/index.html");

  const page = await handler({
    request: makeRequest("alpha.sites.heywegner.com", { uri: "/about.html" }),
  });
  assert.ok(!isResponse(page));
  assert.equal(page.uri, "/sites/alpha/about.html");

  const dir = await handler({
    request: makeRequest("alpha.sites.heywegner.com", { uri: "/docs/" }),
  });
  assert.ok(!isResponse(dir));
  assert.equal(dir.uri, "/sites/alpha/docs/index.html");
});

test("normalizes mixed-case hosts and strips ports", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: OPEN } });
  const result = await handler({
    request: makeRequest("Alpha.Sites.Heywegner.com:443", { uri: "/x.css" }),
  });
  assert.ok(!isResponse(result));
  assert.equal(result.uri, "/sites/alpha/x.css");
});

test("returns 404 for unknown sites and malformed paths", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: OPEN }, throwOnMissing: false });
  const missing = await handler({ request: makeRequest("nope.sites.heywegner.com") });
  assert.equal(isResponse(missing) && missing.statusCode, 404);

  for (const uri of ["/../beta/index.html", "//evil.test/x", "/a\\b"]) {
    const result = await handler({ request: makeRequest("alpha.sites.heywegner.com", { uri }) });
    assert.equal(isResponse(result) && result.statusCode, 404, uri);
  }
});

test("only GET and HEAD reach static sites", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: OPEN } });
  const result = await handler({
    request: makeRequest("alpha.sites.heywegner.com", { method: "POST", uri: "/" }),
  });
  assert.equal(isResponse(result) && result.statusCode, 405);
});

test("gated sites redirect to /__gate until the cookie matches", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: GATED } });
  const token = JSON.parse(GATED).t as string;

  const noCookie = await handler({ request: makeRequest("alpha.sites.heywegner.com") });
  assert.ok(isResponse(noCookie));
  assert.equal(noCookie.statusCode, 302);
  assert.equal(noCookie.headers.location.value, "/__gate?site=alpha");

  const wrong = await handler({
    request: makeRequest("alpha.sites.heywegner.com", { cookies: { __sites_gate: "x".repeat(32) } }),
  });
  assert.equal(isResponse(wrong) && wrong.statusCode, 302);

  const ok = await handler({
    request: makeRequest("alpha.sites.heywegner.com", { cookies: { __sites_gate: token } }),
  });
  assert.ok(!isResponse(ok));
  assert.equal(ok.uri, "/sites/alpha/index.html");
});

test("mcp host is repointed at the control plane origin", async () => {
  const origin = "abc123.execute-api.us-east-1.amazonaws.com";
  const { handler, originCalls } = loadEdgeRouter({
    kvs: { alpha: OPEN },
    mcpOrigin: origin,
  });
  const request = makeRequest("mcp.sites.heywegner.com", { method: "POST", uri: "/mcp" });
  const result = await handler({ request });
  assert.equal(result, request, "request passes through untouched");
  assert.equal(originCalls.length, 1);
  assert.deepEqual(originCalls[0], {
    domainName: origin,
    hostHeader: origin,
    originAccessControlConfig: { enabled: false },
    customOriginConfig: { port: 443, protocol: "https", sslProtocols: ["TLSv1.2"] },
  });
});

test("mcp host without a configured origin is a 404", async () => {
  const { handler } = loadEdgeRouter({ kvs: { alpha: OPEN } });
  const result = await handler({ request: makeRequest("mcp.sites.heywegner.com", { uri: "/mcp" }) });
  assert.equal(isResponse(result) && result.statusCode, 404);
});

test("gate host check: only real site hosts reach the gate origin", async () => {
  const handler = loadGateHostCheck();

  for (const host of [
    "alpha.sites.heywegner.com",
    "Alpha.Sites.Heywegner.com:443",
    "my-site.sites.heywegner.com",
  ]) {
    const result = await handler({
      request: makeRequest(host, { uri: "/__gate", method: "GET" }),
    });
    assert.ok(!isResponse(result), `passes through: ${host}`);
    assert.equal(result.uri, "/__gate", "path is not rewritten");
  }

  for (const host of [
    "d111111abcdef8.cloudfront.net",
    "mcp.sites.heywegner.com",
    "api.sites.heywegner.com",
    "www.sites.heywegner.com",
    "sites.heywegner.com",
    "a.b.sites.heywegner.com",
    "alpha.sites.heywegner.com.evil.test",
    "_hidden.sites.heywegner.com",
  ]) {
    const result = await handler({
      request: makeRequest(host, { uri: "/__gate", method: "GET" }),
    });
    assert.equal(isResponse(result) && result.statusCode, 404, host);
  }
});
