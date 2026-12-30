import test from "node:test";
import assert from "node:assert/strict";
import { createAdminHandler } from "../src/admin.js";
import { createSite, getApproval, requestPermanent, sweepExpired } from "../src/sites.js";
import { apiEvent, makeHttpHandler, makeWorld } from "./helpers/env.js";
import { getTokens } from "./helpers/flows.js";
import { callTool, mcpEvent } from "./helpers/flows.js";

async function pendingApproval(world = makeWorld()) {
  await createSite(world.deps, { slug: "keepme" });
  const requested = await requestPermanent(world.deps, {
    slug: "keepme",
    reason: "portfolio page <b>live</b>",
  });
  return { world, requested };
}

function formBody(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}

test("GET shows a confirm page for a pending request and escapes the agent reason", async () => {
  const { world, requested } = await pendingApproval();
  const admin = createAdminHandler({ deps: world.deps, approver: "joe" });

  const page = await admin(
    apiEvent({ path: "/__admin/approve", query: `token=${requested.approval_token}` }),
  );
  assert.equal(page.statusCode, 200);
  assert.match(page.headers!["content-type"] as string, /text\/html/);
  assert.equal(page.headers!["cache-control"], "no-store");
  assert.equal(page.headers!["referrer-policy"], "no-referrer");
  assert.ok(page.body!.includes('Make "keepme" permanent?'), "confirm heading names the site");
  assert.match(page.body!, /portfolio page &lt;b&gt;live&lt;\/b&gt;/);
  assert.equal(page.body!.includes("<b>live</b>"), false, "agent text is escaped");
  assert.match(page.body!, /name="decision" value="approve"/);
  assert.match(page.body!, /name="decision" value="deny"/);
});

test("POST approve makes the site permanent and records the approver", async () => {
  const { world, requested } = await pendingApproval();
  const admin = createAdminHandler({ deps: world.deps, approver: "joe" });

  const response = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ token: requested.approval_token, decision: "approve" }),
    }),
  );
  assert.equal(response.statusCode, 200);
  assert.match(response.body!, /is now permanent/);

  const site = await world.store.getSite("keepme");
  assert.equal(site?.permanent, true);
  assert.equal(site?.approvedBy, "joe");
  const approval = await getApproval(world.deps, requested.approval.request_id);
  assert.equal(approval.status, "approved");
  assert.equal(approval.decided_by, "joe");

  // the link is single use
  const again = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ token: requested.approval_token, decision: "approve" }),
    }),
  );
  assert.equal(again.statusCode, 409);

  const page = await admin(
    apiEvent({ path: "/__admin/approve", query: `token=${requested.approval_token}` }),
  );
  assert.equal(page.statusCode, 409);

  // permanent site survives the sweep
  world.advance(40 * 24 * 3600 * 1000);
  assert.equal((await sweepExpired(world.deps)).deleted_sites.length, 0);
});

test("POST deny leaves the 14-day expiry in place", async () => {
  const { world, requested } = await pendingApproval();
  const admin = createAdminHandler({ deps: world.deps, approver: "joe" });
  const response = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ token: requested.approval_token, decision: "deny" }),
    }),
  );
  assert.equal(response.statusCode, 200);
  assert.match(response.body!, /keeps its 14-day expiry/);
  const site = await world.store.getSite("keepme");
  assert.equal(site?.permanent, false);
  const approval = await getApproval(world.deps, requested.approval.request_id);
  assert.equal(approval.status, "denied");
  assert.equal(approval.decided_by, "joe");
});

test("admin route rejects bad tokens, expired requests, bad bodies and methods", async () => {
  const { world, requested } = await pendingApproval();
  const admin = createAdminHandler({ deps: world.deps, approver: "joe" });

  const unknown = await admin(apiEvent({ path: "/__admin/approve", query: "token=nope" }));
  assert.equal(unknown.statusCode, 404);

  const noToken = await admin(apiEvent({ path: "/__admin/approve" }));
  assert.equal(noToken.statusCode, 404);

  const wrongPath = await admin(apiEvent({ path: "/__admin/other" }));
  assert.equal(wrongPath.statusCode, 404);

  const wrongMethod = await admin(apiEvent({ method: "PUT", path: "/__admin/approve" }));
  assert.equal(wrongMethod.statusCode, 405);

  const jsonBody = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: requested.approval_token, decision: "approve" }),
    }),
  );
  assert.equal(jsonBody.statusCode, 415);

  const badDecision = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ token: requested.approval_token, decision: "maybe" }),
    }),
  );
  assert.equal(badDecision.statusCode, 400);

  const huge = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `token=${"a".repeat(5000)}&decision=approve`,
    }),
  );
  assert.equal(huge.statusCode, 413);

  world.advance(8 * 24 * 3600 * 1000);
  const expired = await admin(
    apiEvent({
      method: "POST",
      path: "/__admin/approve",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({ token: requested.approval_token, decision: "approve" }),
    }),
  );
  assert.equal(expired.statusCode, 404, "expired approval records are treated as not found");
});

test("agents cannot reach the admin route through MCP", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);
  const response = await handler(
    mcpEvent(access_token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_approval", arguments: { request_id: "x" } },
    }),
  );
  assert.equal(response.statusCode, 200);

  // The admin route exists on the same API, but needs the human-held token;
  // the agent's bearer token is irrelevant there (browser link only).
  const page = await handler(apiEvent({ path: "/__admin/approve", query: "token=bogus" }));
  assert.equal(page.statusCode, 404);
});

test("the approval link points at the admin route and never returns to the agent", async () => {
  const world = makeWorld();
  const handler = makeHttpHandler(world);
  const { access_token } = await getTokens(world, handler);
  await callTool(handler, access_token, "create_site", { slug: "keepme" });
  const requested = await callTool(handler, access_token, "request_permanent", {
    slug: "keepme",
    reason: "keep",
  });
  const approval = requested.body.result?.structuredContent as Record<string, unknown>;
  assert.equal(approval.status, "pending");
  assert.equal(JSON.stringify(requested.body).includes("__admin/approve"), false);
});
