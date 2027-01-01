import test from "node:test";
import assert from "node:assert/strict";
import { validateAccessCode, verifyAccessCode } from "../src/access.js";
import {
  createSite,
  deleteFiles,
  deleteSite,
  getSite,
  makePermanent,
  putFiles,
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
          { path: "a.txt", content_text: "x".repeat(1500 * 1024) },
          { path: "b.txt", content_text: "y".repeat(1500 * 1024) },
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
  await createSite(world.deps, { slug: "alpha", access_code: "letmein-code" });
  const record = await world.store.getSite("alpha");
  assert.ok(record?.gate);
  assert.equal(record?.gate?.hash.includes("letmein"), false);
  assert.equal(verifyAccessCode("letmein-code", record!.gate!), true);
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

  assert.equal(validateAccessCode("abc"), "access code must be 8-128 characters");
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

test("makePermanent exempts a site from the sweep and is idempotent", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  const permanent = await makePermanent(world.deps, "alpha", "family portfolio");
  assert.equal(permanent.permanent, true);
  assert.equal(permanent.days_remaining, null);
  assert.ok(permanent.permanent_at);
  assert.equal(permanent.permanent_reason, "family portfolio");
  const again = await makePermanent(world.deps, "alpha");
  assert.equal(again.permanent_at, permanent.permanent_at, "idempotent");
  assert.equal(again.permanent_reason, "family portfolio", "reason kept when omitted");

  world.advance(60 * DAY);
  assert.equal((await sweepExpired(world.deps)).deleted_sites.length, 0);
  assert.ok(await world.store.getSite("alpha"));
  await expectSiteError(makePermanent(world.deps, "missing"), "site_not_found");
  await deleteSite(world.deps, "alpha");
  assert.equal(await world.store.getSite("alpha"), null);

  // an empty or whitespace reason is treated as omitted, not as an error
  await createSite(world.deps, { slug: "beta" });
  const noReason = await makePermanent(world.deps, "beta", "   ");
  assert.equal(noReason.permanent, true);
  assert.equal(noReason.permanent_reason, undefined);
});

test("a partial put_files failure cleans up the objects already written", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  const originalPut = world.objects.putObject.bind(world.objects);
  world.objects.putObject = async (key, body, contentType, cacheControl) => {
    if (key.endsWith("b.txt")) throw new Error("injected storage failure");
    return originalPut(key, body, contentType, cacheControl);
  };
  await assert.rejects(
    putFiles(world.deps, {
      slug: "alpha",
      files: [
        { path: "a.txt", content_text: "aa" },
        { path: "b.txt", content_text: "bb" },
      ],
    }),
    /injected storage failure/,
  );
  world.objects.putObject = originalPut;
  assert.deepEqual(world.objects.keys("alpha"), [], "first object rolled back");
});

test("a failed upload keeps pre-existing files it was overwriting", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  await putFiles(world.deps, { slug: "alpha", files: [{ path: "index.html", content_text: "v1" }] });
  const originalPut = world.objects.putObject.bind(world.objects);
  world.objects.putObject = async (key, body, contentType, cacheControl) => {
    if (key.endsWith("new.txt")) throw new Error("injected storage failure");
    return originalPut(key, body, contentType, cacheControl);
  };
  await assert.rejects(
    putFiles(world.deps, {
      slug: "alpha",
      files: [
        { path: "index.html", content_text: "v2" },
        { path: "new.txt", content_text: "brand new" },
      ],
    }),
    /injected storage failure/,
  );
  world.objects.putObject = originalPut;
  assert.deepEqual(
    world.objects.keys("alpha"),
    ["sites/alpha/index.html"],
    "pre-existing file kept, the new one rolled back",
  );
  const site = await getSite(world.deps, "alpha");
  assert.equal(site.file_count, 1, "record untouched by the failed call");
});

test("a put_files that loses the site record cleans up the objects it wrote", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  const original = world.store.putSite.bind(world.store);
  world.store.putSite = async () => false;
  await expectSiteError(
    putFiles(world.deps, { slug: "alpha", files: [{ path: "index.html", content_text: "hi" }] }),
    "site_not_found",
  );
  world.store.putSite = original;
  assert.deepEqual(world.objects.keys("alpha"), [], "no orphaned objects left behind");
});

test("a delete_files that loses the site record leaves the objects alone", async () => {
  const world = makeWorld();
  await createSite(world.deps, { slug: "alpha" });
  await putFiles(world.deps, { slug: "alpha", files: [{ path: "a.txt", content_text: "aa" }] });
  const original = world.store.putSite.bind(world.store);
  world.store.putSite = async () => false;
  await expectSiteError(deleteFiles(world.deps, { slug: "alpha", paths: ["a.txt"] }), "site_not_found");
  world.store.putSite = original;
  assert.deepEqual(world.objects.keys("alpha"), ["sites/alpha/a.txt"]);
});

test("permanent sites are capped as a backstop against a looping agent", async () => {
  const world = makeWorld();
  for (let i = 0; i < 11; i += 1) await createSite(world.deps, { slug: `site-${i}` });
  for (let i = 0; i < 10; i += 1) await makePermanent(world.deps, `site-${i}`);
  await expectSiteError(makePermanent(world.deps, "site-10"), "quota_permanent_sites");
  // an already-permanent site stays idempotent even at the cap
  const again = await makePermanent(world.deps, "site-0");
  assert.equal(again.permanent, true);
  // freeing a slot lets another site become permanent
  await deleteSite(world.deps, "site-0");
  const promoted = await makePermanent(world.deps, "site-10");
  assert.equal(promoted.permanent, true);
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
  await world.store.put(
    "CLIENT",
    "client-expired",
    { clientId: "client-expired", clientName: "Old", redirectUris: [], issuedAt: 0, expiresAt: 0 },
    { expiresAt: nowSeconds - 10 },
  );

  const first = await sweepExpired(world.deps);
  assert.equal(first.deleted_records, 3);
  assert.deepEqual(await world.store.listExpired("ACCESS_TOKEN"), []);
  assert.equal(await world.store.get("REFRESH_TOKEN", "live-refresh") !== null, true);

  const second = await sweepExpired(world.deps);
  assert.equal(second.deleted_records, 0, "pruning is idempotent");
});
