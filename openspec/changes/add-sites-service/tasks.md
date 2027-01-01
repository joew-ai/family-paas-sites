# Tasks — M2 (static sites)

- [x] Scaffold repo (package.json, tsconfig, eslint, app.config.json.example, openspec).
- [x] Slug, path and MIME validation with reserved names and quotas.
- [x] Access-code hashing (scrypt), gate token and cookie helpers.
- [x] Site store: in-memory + DynamoDB (single table: SITE, AUTH_CODE, ACCESS_TOKEN,
      REFRESH_TOKEN, DEVICE_CODE, DEVICE_USER).
- [x] Object store: in-memory + S3; byte/file accounting across overwrites.
- [x] KVS payload builder + CloudFront KVS writer (ETag retry).
- [x] Viewer-request edge routing function + Node simulator harness + tests.
- [x] Site service: create, put_files, delete_files, set_access_code, get/list/delete,
      expiry-resets-on-update, sweep, permanence (`make_site_permanent`).
- [x] OAuth 2.1 AS: metadata, authorize form, PKCE code exchange, refresh rotation, revoke,
      device authorization + device approval page; opaque tokens stored hashed.
- [x] MCP server: initialize/ping/tools/list/tools/call, auth challenge, limits, safe tool
      errors, 8 tools.
- [x] Gate handler (`/__gate` GET form, POST verify, cookie, limits).
- [x] Sweep handler.
- [x] Lambda entry points (mcp, gate, sweep) and esbuild bundle script.
- [x] Unit/integration tests (29) + typecheck + lint + build green offline.
- [x] Terraform (`terraform/*.tf`, `terraform/terraform.tfvars.example`): hosted zone + NS
      delegation via `family-paas-joe-dns` provider alias, wildcard ACM + validation, wildcard
      A/AAAA alias, private bucket + OAC + bucket policy, CloudFront distribution + KVS +
      routing function (API Gateway host injected via `templatefile`), metadata table, three
      lambdas with least-privilege roles, API Gateway routes, EventBridge Scheduler sweep.
      Validated offline: `terraform validate`, `terraform test` (mocked providers), `fmt -check`.
- [x] Deploy plumbing: `family-paas` dependency pinned to the Terraform module SHA;
      `deploy:seed`, `deploy:lambdas`, `terraform:init` scripts; `app.config.json` config shape
      verified against the CLI (fails only at the AWS CLI call in this sandbox).
- [x] Gate host hardening: `edge/gate-host-check.js` viewer-request function on the `/__gate*`
      behavior, so the gate page is served only on real (non-reserved) site hosts and 404s on
      the default `*.cloudfront.net` hostname / mcp host.
- [ ] Apply the sites stack — **saved for the end**, together with the family-paas changes
      (M1) in one operator session. No apply has been run yet.
- [ ] Live spikes after that apply: two-site cache isolation, default host rejection, mcp host
      routing via `updateRequestOrigin()`, direct S3 URL inaccessible, scheduler invokes the
      sweep alias.

# Tasks — M3 (access codes, expiry, permanence)

- [x] Gate Lambda + form + cookie: scrypt verification, per-site token, rotation on code change,
      edge enforcement with redirect; minimum code length 8; separate gate API Gateway with its
      own 2 rps / burst 5 throttle so gate traffic cannot starve `/mcp` and the OAuth routes.
- [x] Expiry: `expires_at = last activity + 14d` on every successful mutation; permanent sites
      exempt; `list_sites`/`get_site` expose `expires_at` and `days_remaining`.
- [x] Daily sweep + EventBridge Scheduler: idempotent delete of S3 prefix, KVS entry, metadata;
      prunes expired OAuth auth codes / access+refresh tokens / device-flow records
      (`deleted_records` in the sweep result) since the table has no DDB TTL.
- [x] Permanence: `make_site_permanent({ slug, reason? })` MCP tool; sets `permanent_at` and
      optional `permanent_reason`; flagged `destructiveHint: true`; capped at 10 permanent
      sites; the tool description requires the agent to state the site URL and get the user's
      explicit confirmation before calling it. No approval route, token, table or webhook.
- [x] Review follow-ups: upload limits are actually reachable (2 MiB file / 2 MiB decoded per
      call / 3 MiB JSON body, covered by a 2 MiB upload test); auth codes and refresh tokens are
      verified before consumption and redeemed with an atomic `take`; `put_files` cleans up
      written objects on a partial-upload failure or when the record update loses the site,
      `delete_files` updates the record before deleting objects (comment matches behaviour);
      `terraform/.terraform.lock.hcl` is committed (3 platforms); dead `module_ref` local and
      unused `Store.list()` removed; gate throttle defaults 2 rps / burst 5.
- [x] Propagation guidance: create_site / put_files / delete_files / set_access_code carry a
      note that CloudFront takes up to ~45 s to publish KVS changes and the agent should poll the
      URL (curl, up to a minute) before announcing the site live; delete_site notes the removal
      delay.
- [x] Tests: 45 total, green offline (typecheck, lint, build, terraform validate/test/fmt).
- [ ] Apply the sites stack — **saved for the end**, together with the family-paas changes
      (M1) in one operator session. No apply has been run yet.
- [ ] Live spikes after that apply: two-site cache isolation, default host rejection, mcp host
      routing via `updateRequestOrigin()`, direct S3 URL inaccessible, scheduler invokes the
      sweep alias, gate round trip (redirect/cookie/rotation), OAuth end-to-end.
