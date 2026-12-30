import test from "node:test";
import assert from "node:assert/strict";
import { validateAccessCode, verifyAccessCode } from "../src/access.js";
import {
  createSite,
  decidePermanent,
  deleteFiles,
  deleteSite,
  getApproval,
  getSite,
  listSites,
  putFiles,
  requestPermanent,
  setAccessCode,
  SiteError,
  sweepExpired,
} from "../src/sites.js";
import { makeWorld } from "./helpers/env.js";

const DAY = 24 * 3600 * 1000;

async function expectSiteError(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof SiteError, `expected SiteError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

test("createSite validates slugs, reserved names and duplicates", async () => {
  const world = makeWorld();
  const site = await createSite(world.deps, { slug: "alpha", title: " Alpha " });
  assert.equal(site.slug, "alpha");
  assert.equal(site.url, "https://alpha.sites.heywegner.com/");
  assert.equal(site.title, "Alpha");
  assert.equal(site.file_count, 0);
  assert.equal(site.access_code_set, false);
  assert.equal(world.kvs.entries.get("alpha"), JSON.stringify({ g: 0 }));

  for (const slug of ["mcp", "api", "www", "admin", "gate", "_hidden", "UPPER", "-lead", "a.b"]) {
    await expectSiteError(createSite(world.deps, { slug }), "invalid_slug");
  }
  await expectSiteError(createSite(world.deps, { slug: "alpha" }), "slug_taken");
  await expectSiteError(
    createSite(world.deps, { slug: "beta", compute: true }),
    "compute_unavailable",
  );
});

test("site and file quotas are enforced", async () => {
  const world = makeWorld();
  for (let i = 0; i < 20; i += 1) {
    await createSite(world.deps, { slug: `site-${i}` });
  }
  await expectSiteError(createSite(world.deps, { slug: "one-more" }), "quota_sites");

  const other = makeWorld();
  await createSite(other.deps, { slug: "alpha" });
  await expectSiteError(
    putFiles(other.deps, {
      slug: "alpha",
      files: [{ path: "big.bin", content_base64: Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64") }],
    }),
    "quota_file_size",
  );
  await expectSiteError(
    putFiles(other.deps, {
      slug: "alpha",
      files: [{ path: "ok.txt", content_text: "hello" }],
    }).then(() =>
      putFiles(other.deps, {
        slug: "alpha",
        files: [
          { path: "a.txt", content_text: "x".repeat(300 * 1024) },
          { path: "b.txt", content_text: "y".repeat(300 * 1024) },
        ],
      }),
    ),
    "quota_call",
  );
});

test("put_files writes objects, tracks sizes across overwrites and validates paths", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });

  const first = await putFiles(world.deps, {
    slug: "alpha",
    files: [
      { path: "index.html", content_text: "<h1>hi</h1>" },
      { path: "assets/app.js", content_text: "console.log(1)", immutable: true },
    ],
  });
  assert.equal(first.files_written, 2);
  assert.equal(first.file_count, 2);
  assert.equal(first.byte_count, "<h1>hi</h1>".length + "console.log(1)".length);
  assert.equal(world.objects.keys("alpha").length, 2);
  const html = world.objects.objects.get("sites/alpha/index.html");
  assert.equal(html?.contentType, "text/html; charset=utf-8");
  assert.equal(html?.cacheControl, "no-cache");
  const js = world.objects.objects.get("sites/alpha/assets/app.js");
  assert.equal(js?.contentType, "text/javascript; charset=utf-8");
  assert.equal(js?.cacheControl, "public, max-age=31536000, immutable");

  const overwrite = await putFiles(world.deps, {
    slug: "alpha",
    files: [{ path: "index.html", content_text: "shorter" }],
  });
  assert.equal(overwrite.file_count, 2);
  assert.equal(
    overwrite.byte_count,
    "shorter".length + "console.log(1)".length,
    "overwrite replaces the previous size",
  );

  for (const path of ["/abs.txt", "../escape.txt", "a//b.txt", "__gate/x", "a b.txt"]) {
    await expectSiteError(
      putFiles(world.deps, { slug: "alpha", files: [{ path, content_text: "x" }] }),
      "invalid_path",
    );
  }
  await expectSiteError(
    putFiles(world.deps, {
      slug: "alpha",
      files: [{ path: "x.txt", content_text: "a", content_base64: "YQ==" }],
    }),
    "invalid_files",
  );
  await expectSiteError(
    putFiles(world.deps, {
      slug: "alpha",
      files: [
        { path: "dup.txt", content_text: "a" },
        { path: "dup.txt", content_text: "b" },
      ],
    }),
    "invalid_files",
  );
  await expectSiteError(
    putFiles(world.deps, { slug: "ghost", files: [{ path: "a.txt", content_text: "a" }] }),
    "site_not_found",
  );
});

test("delete_files removes objects and updates counters", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  await putFiles(world.deps, {
    slug: "alpha",
    files: [
      { path: "a.txt", content_text: "aaaa" },
      { path: "b.txt", content_text: "bb" },
    ],
  });
  const result = await deleteFiles(world.deps, { slug: "alpha", paths: ["a.txt", "missing.txt"] });
  assert.equal(result.files_deleted, 1);
  assert.equal(result.file_count, 1);
  assert.deepEqual(world.objects.keys("alpha"), ["sites/alpha/b.txt"]);
  const site = await getSite(world.deps, "alpha");
  assert.equal(site.byte_count, 2);
});

test("access codes hash at rest, update the KVS and can be cleared", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha", access_code: "letmein" });
  const record = await world.store.getSite("alpha");
  assert.ok(record?.gate);
  assert.equal(record?.gate?.hash.includes("letmein"), false);
  assert.equal(verifyAccessCode("letmein", record!.gate!), true);
  assert.equal(verifyAccessCode("wrong", record!.gate!), false);
  const kvs = JSON.parse(world.kvs.entries.get("alpha")!);
  assert.equal(kvs.g, 1);
  assert.equal(kvs.t, record!.gate!.token);

  await setAccessCode(world.deps, { slug: "alpha", code: "second-code" });
  const rotated = JSON.parse(world.kvs.entries.get("alpha")!);
  assert.notEqual(rotated.t, kvs.t, "changing the code rotates the gate token");

  await setAccessCode(world.deps, { slug: "alpha", code: null });
  assert.deepEqual(JSON.parse(world.kvs.entries.get("alpha")!), { g: 0 });
  const site = await getSite(world.deps, "alpha");
  assert.equal(site.access_code_set, false);

  assert.equal(validateAccessCode("abc"), "access code must be 4-128 characters");
  assert.ok(validateAccessCode("abc\n"));
});

test("expiry resets on updates and sweep deletes expired sites completely", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  const created = await getSite(world.deps, "alpha");
  assert.equal(created.expires_at, new Date(world.now() + 14 * DAY).toISOString());

  world.advance(10 * DAY);
  await putFiles(world.deps, {
    slug: "alpha",
    files: [{ path: "index.html", content_text: "hi" }],
  });
  const touched = await getSite(world.deps, "alpha");
  assert.equal(touched.expires_at, new Date(world.now() + 14 * DAY).toISOString());

  world.advance(13 * DAY);
  assert.equal((await sweepExpired(world.deps)).deleted_sites.length, 0, "still inside window");

  world.advance(2 * DAY);
  const swept = await sweepExpired(world.deps);
  assert.deepEqual(swept.deleted_sites, ["alpha"]);
  assert.equal(swept.deleted_objects, 1);
  assert.equal(await world.store.getSite("alpha"), null);
  assert.equal(world.kvs.entries.has("alpha"), false);
  assert.equal(world.objects.keys("alpha").length, 0);
  await expectSiteError(getSite(world.deps, "alpha"), "site_not_found");

  const again = await sweepExpired(world.deps);
  assert.deepEqual(again.deleted_sites, [], "sweep is idempotent");
});

test("permanent approval requires the human token and exempts from sweep", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  const requested = await requestPermanent(world.deps, { slug: "alpha", reason: "keep it" });
  assert.equal(requested.approval.status, "pending");
  assert.equal(JSON.stringify(requested.approval).includes(requested.approval_token), false);

  const pending = await getApproval(world.deps, requested.approval.request_id);
  assert.equal(pending.status, "pending");

  await expectSiteError(
    decidePermanent(world.deps, { token: "not-a-token", approve: true, approver: "joe" }),
    "approval_not_found",
  );

  const approved = await decidePermanent(world.deps, {
    token: requested.approval_token,
    approve: true,
    approver: "joe",
  });
  assert.equal(approved.status, "approved");
  const site = await getSite(world.deps, "alpha");
  assert.equal(site.permanent, true);
  assert.equal(site.approved_by, "joe");
  assert.equal(site.days_remaining, null);

  await expectSiteError(
    decidePermanent(world.deps, {
      token: requested.approval_token,
      approve: true,
      approver: "joe",
    }),
    "approval_decided",
  );

  world.advance(60 * DAY);
  assert.equal((await sweepExpired(world.deps)).deleted_sites.length, 0);
  assert.ok(await world.store.getSite("alpha"));
  assert.deepEqual(await listSites(world.deps), [
    (await listSites(world.deps))[0],
  ]);
  await deleteSite(world.deps, "alpha");
  assert.equal(await world.store.getSite("alpha"), null);
});

test("expired approval requests cannot be approved", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  const requested = await requestPermanent(world.deps, { slug: "alpha", reason: "keep" });
  world.advance(8 * DAY);
  await expectSiteError(
    decidePermanent(world.deps, {
      token: requested.approval_token,
      approve: true,
      approver: "joe",
    }),
    "approval_not_found",
  );
});

test("the sweep prunes expired OAuth records as well as sites", async () => {
  const world = makeWorld();
  const nowSeconds = Math.floor(world.now() / 1000);
  await world.store.put("ACCESS_TOKEN", "expired-access", { scope: "sites:manage" }, {
    expiresAt: nowSeconds - 10,
  });
  await world.store.put("DEVICE_USER", "ABCD-EFGH", { deviceCodeHash: "x" }, {
    expiresAt: nowSeconds - 10,
  });
  await world.store.put("REFRESH_TOKEN", "live-refresh", { scope: "sites:manage" }, {
    expiresAt: nowSeconds + 3600,
  });

  const first = await sweepExpired(world.deps);
  assert.equal(first.deleted_records, 2);
  assert.deepEqual(await world.store.listExpired("ACCESS_TOKEN"), []);
  assert.equal(await world.store.get("REFRESH_TOKEN", "live-refresh") !== null, true);

  const second = await sweepExpired(world.deps);
  assert.equal(second.deleted_records, 0, "pruning is idempotent");
});
