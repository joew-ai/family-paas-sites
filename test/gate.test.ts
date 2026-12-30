import test from "node:test";
import assert from "node:assert/strict";
import { createGateHandler } from "../src/gate.js";
import { createSite } from "../src/sites.js";
import { apiEvent } from "./helpers/env.js";
import { makeWorld } from "./helpers/env.js";

test("gate: form for gated sites, 404 for public or unknown sites", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "open" });
  await createSite(world.deps, { slug: "closed", access_code: "s3cret-code" });
  const gate = createGateHandler({ store: world.store });

  const form = await gate(apiEvent({ path: "/__gate", query: "site=closed" }));
  assert.equal(form.statusCode, 200);
  assert.match(form.body!, /name="code"/);
  assert.match(form.body!, /value="closed"/);

  const open = await gate(apiEvent({ path: "/__gate", query: "site=open" }));
  assert.equal(open.statusCode, 404);

  const unknown = await gate(apiEvent({ path: "/__gate", query: "site=nope" }));
  assert.equal(unknown.statusCode, 404);

  const badSlug = await gate(apiEvent({ path: "/__gate", query: "site=mcp" }));
  assert.equal(badSlug.statusCode, 404);
});

test("gate: correct code sets the gate cookie, wrong code does not", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "closed", access_code: "s3cret-code" });
  const gate = createGateHandler({ store: world.store });
  const record = await world.store.getSite("closed");
  const token = record!.gate!.token;

  const wrong = await gate(
    apiEvent({
      method: "POST",
      path: "/__gate",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "site=closed&code=wrong-code",
    }),
  );
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.headers?.["set-cookie"], undefined);

  const ok = await gate(
    apiEvent({
      method: "POST",
      path: "/__gate",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "site=closed&code=s3cret-code",
    }),
  );
  assert.equal(ok.statusCode, 303);
  assert.equal(ok.headers?.location, "/");
  const cookie = ok.headers?.["set-cookie"] as string;
  assert.match(cookie, new RegExp(`^__sites_gate=${token};`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
});

test("gate: method, content-type and size limits", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "closed", access_code: "s3cret-code" });
  const gate = createGateHandler({ store: world.store });

  const put = await gate(apiEvent({ method: "PUT", path: "/__gate" }));
  assert.equal(put.statusCode, 405);

  const json = await gate(
    apiEvent({
      method: "POST",
      path: "/__gate",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ site: "closed", code: "s3cret-code" }),
    }),
  );
  assert.equal(json.statusCode, 415);

  const huge = await gate(
    apiEvent({
      method: "POST",
      path: "/__gate",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `site=closed&code=${"a".repeat(5000)}`,
    }),
  );
  assert.equal(huge.statusCode, 413);

  const notFound = await gate(apiEvent({ path: "/elsewhere" }));
  assert.equal(notFound.statusCode, 404);
});
