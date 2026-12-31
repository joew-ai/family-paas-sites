/**
 * Live verification for the deployed sites service.
 *
 * Runs the OAuth device flow (open the printed link and approve with the
 * operator password), then exercises the MCP tools and the edge behaviour
 * against real CloudFront/S3:
 *   - two sites with the same paths keep their own content (cache isolation)
 *   - unknown hosts and the default *.cloudfront.net hostname are 404
 *   - direct S3 access is blocked
 *   - access-code gate: redirect, form, wrong code, cookie, rotation back to public
 *   - make_site_permanent with a reason, delete_site cleanup, token revocation
 *
 * Before the checks it deletes any site left behind by an earlier run: the
 * fixed slugs (alpha, beta) and anything named sweep-check-*. Every site
 * created here (and created by sweep-check) is marked permanent, so the
 * daily sweep never cleans them up - the quota would otherwise fill with
 * leftovers after a couple of failed runs. Set SPIKE_KEEP=1 to skip.
 *
 * Usage:
 *   CF_DOMAIN=$(terraform -chdir=terraform output -raw cloudfront_domain) \
 *   SITES_BUCKET=$(terraform -chdir=terraform output -raw content_bucket) \
 *   npm run spike
 */

const ISSUER = (process.env.SITES_ISSUER ?? "https://mcp.sites.heywegner.com").replace(/\/$/, "");
const RESOURCE = `${ISSUER}/mcp`;
const SITE_DOMAIN = "sites.heywegner.com";
const CF_DOMAIN = process.env.CF_DOMAIN ?? "";
const SITES_BUCKET = process.env.SITES_BUCKET ?? "";
const CLIENT_ID = "sites-spike";

let failures = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`ok   ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function form(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface TokenResponse {
  access_token?: string;
  token_type?: string;
  scope?: string;
  refresh_token?: string;
  error?: string;
}

async function postForm(path: string, values: Record<string, string>): Promise<Response> {
  return fetch(`${ISSUER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form(values),
    redirect: "manual",
  });
}

async function deviceFlow(): Promise<string | null> {
  const started = await postForm("/device_authorization", {
    client_id: CLIENT_ID,
    scope: "sites:manage",
  });
  if (!started.ok) {
    console.error(`device_authorization failed: ${started.status}`);
    return null;
  }
  const start = (await started.json()) as {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    interval: number;
    expires_in: number;
  };
  console.log(`\nOpen and approve with the operator password: ${start.verification_uri_complete}\n`);
  const deadline = Date.now() + start.expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(Math.max(1, start.interval) * 1000);
    const polled = await postForm("/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: start.device_code,
      client_id: CLIENT_ID,
    });
    const body = (await polled.json()) as TokenResponse;
    if (polled.ok && body.access_token) return body.access_token;
    if (body.error && body.error !== "authorization_pending") {
      console.error(`token error: ${body.error}`);
      return null;
    }
  }
  console.error("device code expired before approval");
  return null;
}

interface McpClient {
  rpc(method: string, params: Record<string, unknown>, id: number): Promise<Record<string, unknown>>;
  tool(name: string, args: Record<string, unknown>): Promise<{
    isError: boolean;
    structured?: Record<string, unknown>;
    errorCode?: string;
  }>;
}

function mcpClient(token: string): McpClient {
  const rpc = async (method: string, params: Record<string, unknown>, id: number) => {
    const response = await fetch(RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!response.ok) throw new Error(`MCP ${method} HTTP ${response.status}`);
    const body = (await response.json()) as Record<string, unknown>;
    if (body.error) throw new Error(`MCP ${method} error: ${JSON.stringify(body.error)}`);
    return (body.result ?? {}) as Record<string, unknown>;
  };

  let nextId = 1;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await rpc("tools/call", { name, arguments: args }, nextId++);
    const structured = result.structuredContent as Record<string, unknown> | undefined;
    const error = structured?.error as { code?: string } | undefined;
    return {
      isError: result.isError === true,
      structured,
      ...(error?.code ? { errorCode: error.code } : {}),
    };
  };
  return { rpc, tool };
}

interface Polled<T> {
  ok: boolean;
  value?: T;
  detail?: string;
}

async function waitFor<T>(
  name: string,
  run: () => Promise<Polled<T>>,
  timeoutMs = 120_000,
): Promise<T | undefined> {
  // Key value store updates take a while to reach every edge location (seen up
  // to ~30 s), so propagation waits get a generous default.
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const result = await run();
    if (result.ok) {
      console.log(`ok   ${name}`);
      return (result.value === undefined ? (true as T) : result.value);
    }
    last = result.detail ?? last;
    await sleep(1000);
  }
  check(name, false, `timed out (${last})`);
  return undefined;
}

async function getSite(slug: string, init: { cookies?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init.cookies) headers.cookie = init.cookies;
  return fetch(`https://${slug}.${SITE_DOMAIN}/`, { headers, redirect: "manual" });
}

function gateCookie(response: Response): string | null {
  const cookies = response.headers.getSetCookie();
  for (const cookie of cookies) {
    const match = /__sites_gate=([^;]+)/.exec(cookie);
    if (match) return match[1];
  }
  return null;
}

async function main(): Promise<void> {
  const token = await deviceFlow();
  if (!token) {
    failures += 1;
    return;
  }
  const mcp = mcpClient(token);

  const init = await mcp.rpc(
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sites-spike", version: "1" } },
    0,
  );
  const serverInfo = init.serverInfo as { name?: string } | undefined;
  check("initialize returns the sites MCP server", serverInfo?.name === "family-paas-sites");

  const listed = await mcp.rpc("tools/list", {}, 1);
  const tools = (listed.tools ?? []) as { name: string; annotations?: { destructiveHint?: boolean } }[];
  check("tools/list exposes 8 tools", tools.length === 8, `got ${tools.length}: ${tools.map((t) => t.name).join(",")}`);
  check(
    "make_site_permanent is destructiveHint=true",
    tools.find((t) => t.name === "make_site_permanent")?.annotations?.destructiveHint === true,
  );

  // Clean slate: remove anything an earlier (failed) run left behind. The
  // spike and sweep-check both leave permanent sites, so the 20-site quota
  // fills up quickly otherwise.
  if (process.env.SPIKE_KEEP) {
    console.log("SPIKE_KEEP set: leaving existing sites alone");
  } else {
    const owned = new Set(["alpha", "beta"]);
    const listed = await mcp.tool("list_sites", {});
    const rows = (listed.structured?.sites ?? []) as { slug?: string; permanent?: boolean }[];
    for (const row of rows) {
      const slug = row.slug;
      if (typeof slug !== "string") continue;
      // Only reclaim our own test sites; never touch someone else's.
      if (owned.has(slug) || slug.startsWith("sweep-check-")) owned.add(slug);
    }
    const leftovers = [...owned].filter((slug) => rows.some((r) => r.slug === slug));
    for (const slug of leftovers) {
      const removed = await mcp.tool("delete_site", { slug });
      check(`cleanup: delete leftover site ${slug}`, !removed.isError, removed.errorCode ?? "");
    }
    if (leftovers.length > 0) {
      console.log(`cleanup: deleted ${leftovers.length} leftover site(s): ${leftovers.join(", ")}`);
    }
  }

  const created = await mcp.tool("create_site", { slug: "alpha" });
  check("create_site alpha", !created.isError && created.structured?.slug === "alpha");
  const createdBeta = await mcp.tool("create_site", { slug: "beta" });
  check("create_site beta", !createdBeta.isError);

  const uploaded = await mcp.tool("put_files", {
    slug: "alpha",
    files: [
      { path: "index.html", content_text: "alpha-home" },
      { path: "shared.txt", content_text: "alpha-shared" },
    ],
  });
  check("put_files alpha", !uploaded.isError && uploaded.structured?.byte_count !== undefined);
  const uploadedBeta = await mcp.tool("put_files", {
    slug: "beta",
    files: [
      { path: "index.html", content_text: "beta-home" },
      { path: "shared.txt", content_text: "beta-shared" },
    ],
  });
  check("put_files beta", !uploadedBeta.isError);

  const alphaBody = await waitFor("alpha serves its own index", async () => {
    const response = await getSite("alpha");
    const body = await response.text();
    return { ok: response.status === 200 && body === "alpha-home", detail: `${response.status} ${body}` };
  });
  const betaBody = await waitFor("beta serves its own index", async () => {
    const response = await getSite("beta");
    const body = await response.text();
    return { ok: response.status === 200 && body === "beta-home", detail: `${response.status} ${body}` };
  });
  let alphaSecond = "";
  let betaSecond = "";
  if (alphaBody !== undefined && betaBody !== undefined) {
    alphaSecond = await (await getSite("alpha")).text();
    betaSecond = await (await getSite("beta")).text();
  }
  check(
    "two sites with identical paths never share cached content",
    alphaSecond === "alpha-home" && betaSecond === "beta-home",
    `alpha=${alphaSecond} beta=${betaSecond}`,
  );

  const alphaShared = await waitFor("alpha shared.txt", async () => {
    const response = await fetch(`https://alpha.${SITE_DOMAIN}/shared.txt`);
    const body = await response.text();
    return { ok: response.status === 200 && body === "alpha-shared", detail: `${response.status} ${body}` };
  });
  const betaShared = await waitFor("beta shared.txt", async () => {
    const response = await fetch(`https://beta.${SITE_DOMAIN}/shared.txt`);
    const body = await response.text();
    return { ok: response.status === 200 && body === "beta-shared", detail: `${response.status} ${body}` };
  });
  check(
    "same asset path resolves per host",
    alphaShared !== undefined && betaShared !== undefined,
  );

  const alphaIndex = await getSite("alpha");
  check("HTML is served with Cache-Control no-cache", alphaIndex.headers.get("cache-control") === "no-cache");
  check(
    "HTML has the right content type",
    (alphaIndex.headers.get("content-type") ?? "").startsWith("text/html"),
  );

  const unknown = await fetch(`https://nope.${SITE_DOMAIN}/`);
  check("unknown slug is 404", unknown.status === 404, `got ${unknown.status}`);

  if (CF_DOMAIN) {
    const defaultHost = await fetch(`https://${CF_DOMAIN}/`);
    check("distribution default hostname is 404", defaultHost.status === 404, `got ${defaultHost.status}`);
    const defaultGate = await fetch(`https://${CF_DOMAIN}/__gate?site=alpha`);
    check("gate is 404 on the default hostname", defaultGate.status === 404, `got ${defaultGate.status}`);
  } else {
    console.log("skip default-host checks (set CF_DOMAIN)");
  }

  if (SITES_BUCKET) {
    const direct = await fetch(`https://${SITES_BUCKET}.s3.amazonaws.com/sites/alpha/index.html`);
    await direct.arrayBuffer();
    check("direct S3 object URL is not public", direct.status === 403, `got ${direct.status}`);
  } else {
    console.log("skip direct-S3 check (set SITES_BUCKET)");
  }

  // --- access-code gate -----------------------------------------------------
  const gated = await mcp.tool("set_access_code", { slug: "alpha", code: "spike-code-1" });
  check("set_access_code", !gated.isError && gated.structured?.access_code_set === true);

  const redirect = await waitFor("gated alpha redirects to /__gate", async () => {
    const response = await getSite("alpha");
    await response.arrayBuffer();
    return {
      ok: response.status === 302 && (response.headers.get("location") ?? "").includes("/__gate?site=alpha"),
      detail: `${response.status} ${response.headers.get("location") ?? ""}`,
    };
  });
  check("gate redirect keeps the slug", redirect !== undefined);

  const gateForm = await fetch(`https://alpha.${SITE_DOMAIN}/__gate?site=alpha`);
  const gateFormBody = await gateForm.text();
  check(
    "gate form renders on the site host",
    gateForm.status === 200 && gateFormBody.includes('name="code"'),
    `got ${gateForm.status}`,
  );

  const wrong = await fetch(`https://alpha.${SITE_DOMAIN}/__gate`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ site: "alpha", code: "wrong-code" }),
    redirect: "manual",
  });
  await wrong.arrayBuffer();
  check("wrong access code is rejected", wrong.status === 401, `got ${wrong.status}`);

  const good = await fetch(`https://alpha.${SITE_DOMAIN}/__gate`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ site: "alpha", code: "spike-code-1" }),
    redirect: "manual",
  });
  await good.arrayBuffer();
  const cookieValue = gateCookie(good);
  check(
    "correct access code sets the gate cookie",
    good.status === 303 && cookieValue !== null,
    `status ${good.status}`,
  );

  if (cookieValue) {
    const withCookie = await waitFor("cookie unlocks alpha", async () => {
      const response = await getSite("alpha", { cookies: `__sites_gate=${cookieValue}` });
      const body = await response.text();
      return { ok: response.status === 200 && body === "alpha-home", detail: `${response.status} ${body}` };
    });
    check("gated site serves content with the cookie", withCookie !== undefined);
  }

  // rotation: changing the code invalidates the old cookie
  const rotated = await mcp.tool("set_access_code", { slug: "alpha", code: "spike-code-2" });
  check("rotate access code", !rotated.isError && rotated.structured?.access_code_set === true);
  if (cookieValue) {
    const stale = await waitFor("old cookie stops working after rotation", async () => {
      const response = await getSite("alpha", { cookies: `__sites_gate=${cookieValue}` });
      await response.arrayBuffer();
      return { ok: response.status === 302, detail: `${response.status}` };
    });
    check("rotation invalidates old cookies", stale !== undefined);
  }
  const cleared = await mcp.tool("set_access_code", { slug: "alpha", code: null });
  check("clear access code", !cleared.isError && cleared.structured?.access_code_set === false);
  const openAgain = await waitFor("cleared site is public again", async () => {
    const response = await getSite("alpha");
    const body = await response.text();
    return { ok: response.status === 200 && body === "alpha-home", detail: `${response.status} ${body}` };
  });
  check("cleared gate serves content without cookie", openAgain !== undefined);

  // --- permanence -----------------------------------------------------------
  const permanent = await mcp.tool("make_site_permanent", {
    slug: "beta",
    reason: "spike run",
  });
  check(
    "make_site_permanent stores the reason",
    !permanent.isError &&
      permanent.structured?.permanent === true &&
      permanent.structured?.permanent_reason === "spike run",
  );
  const fetched = await mcp.tool("get_site", { slug: "beta" });
  check(
    "get_site reports permanent without days remaining",
    fetched.structured?.permanent === true && fetched.structured?.days_remaining === null,
  );

  // --- cleanup / revocation -------------------------------------------------
  for (const slug of ["alpha", "beta"]) {
    const removed = await mcp.tool("delete_site", { slug });
    check(`delete_site ${slug}`, !removed.isError && removed.structured?.deleted === true);
  }
  const gone = await waitFor("deleted site is 404 at the edge", async () => {
    const response = await getSite("alpha");
    await response.arrayBuffer();
    return { ok: response.status === 404, detail: `${response.status}` };
  });
  check("deleted site is gone", gone !== undefined);
  const missing = await mcp.tool("get_site", { slug: "alpha" });
  check("get_site on a deleted site is site_not_found", missing.isError && missing.errorCode === "site_not_found");

  const revoked = await postForm("/revoke", { token });
  check("revoke endpoint accepts the token", revoked.ok);
  const denied = await fetch(RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: {} }),
  });
  check("revoked token is rejected", denied.status === 401, `got ${denied.status}`);

  console.log(failures === 0 ? "\nSPIKE PASS" : `\nSPIKE FAILED (${failures})`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
