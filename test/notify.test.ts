import test from "node:test";
import assert from "node:assert/strict";
import {
  approvalLink,
  buildApprovalMessage,
  createApprovalNotifier,
} from "../src/notify.js";
import type { PublicApproval } from "../src/sites.js";
import { ISSUER } from "./helpers/env.js";

const approval: PublicApproval = {
  request_id: "a".repeat(64),
  slug: "portfolio",
  reason: "I want to keep this site around for the family",
  status: "pending",
  requested_at: "2026-12-30T12:00:00.000Z",
  expires_at: "2027-01-06T12:00:00.000Z",
};

test("approval links point at the admin route with an encoded token", () => {
  const link = approvalLink(ISSUER, "tok+en/with spaces");
  assert.equal(
    link,
    "https://mcp.sites.heywegner.com/__admin/approve?token=tok%2Ben%2Fwith%20spaces",
  );
});

test("approval messages carry a short title, preview and link", () => {
  const message = buildApprovalMessage(ISSUER, { approval, approval_token: "secret-token" });
  assert.equal(message.kind, "sites.permanent_request");
  assert.equal(message.title, 'Site "portfolio" wants to be permanent');
  assert.match(message.body, /I want to keep this site around/);
  assert.match(message.body, /2027-01-06/);
  assert.ok(message.body.length <= 240);
  assert.equal(message.url, "https://portfolio.sites.heywegner.com/");
  assert.equal(message.request_id, approval.request_id);
  assert.equal(message.expires_at, approval.expires_at);
  assert.match(message.link, /\/__admin\/approve\?token=secret-token$/);
});

test("the notifier POSTs JSON to the webhook with an optional bearer token", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const notify = createApprovalNotifier({
    webhookUrl: "https://ai.joewegner.com/hooks/sites",
    webhookToken: "shared-secret",
    issuer: ISSUER,
    fetchImpl: fakeFetch,
  });
  await notify({ approval, approval_token: "secret-token" });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ai.joewegner.com/hooks/sites");
  assert.equal(calls[0].init.method, "POST");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.authorization, "Bearer shared-secret");
  const payload = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
  assert.equal(payload.kind, "sites.permanent_request");
  assert.match(String(payload.link), /secret-token$/);
  assert.ok(calls[0].init.signal, "requests are bounded by a timeout signal");
});

test("webhook failures surface as errors (the lambda logs them without details)", async () => {
  const failing = (async () => new Response("nope", { status: 500 })) as typeof fetch;
  const notify = createApprovalNotifier({
    webhookUrl: "https://ai.joewegner.com/hooks/sites",
    issuer: ISSUER,
    fetchImpl: failing,
  });
  await assert.rejects(
    notify({ approval, approval_token: "secret-token" }),
    /approval webhook returned 500/,
  );
});
