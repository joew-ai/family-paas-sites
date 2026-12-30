# Tasks — M2 (static sites)

- [x] Scaffold repo (package.json, tsconfig, eslint, app.config.json.example, openspec).
- [x] Slug, path and MIME validation with reserved names and quotas.
- [x] Access-code hashing (scrypt), gate token and cookie helpers.
- [x] Site store: in-memory + DynamoDB (single table: SITE, AUTH_CODE, ACCESS_TOKEN,
      REFRESH_TOKEN, DEVICE_CODE, DEVICE_USER, APPROVAL).
- [x] Object store: in-memory + S3; byte/file accounting across overwrites.
- [x] KVS payload builder + CloudFront KVS writer (ETag retry).
- [x] Viewer-request edge routing function + Node simulator harness + tests.
- [x] Site service: create, put_files, delete_files, set_access_code, get/list/delete,
      expiry-resets-on-update, sweep, permanent approval request/decision.
- [x] OAuth 2.1 AS: metadata, authorize form, PKCE code exchange, refresh rotation, revoke,
      device authorization + approval page; opaque tokens stored hashed.
- [x] MCP server: initialize/ping/tools/list/tools/call, auth challenge, limits, safe tool
      errors, 9 tools.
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

# Tasks — M3 (access codes, expiry, permanence approval)

- [x] Gate Lambda + form + cookie: scrypt verification, per-site token, rotation on code change,
      edge enforcement with redirect (built in M2; throttled by the API stage limits).
- [x] Expiry: `expires_at = last activity + 14d` on every successful mutation; permanent sites
      exempt; `list_sites`/`get_site` expose `expires_at` and `days_remaining` (M2).
- [x] Daily sweep + EventBridge Scheduler: idempotent delete of S3 prefix, KVS entry, metadata,
      approvals; now also prunes expired OAuth auth codes / access+refresh tokens / device-flow
      records (`deleted_records` in the sweep result) since the table has no DDB TTL.
- [x] Approval flow server side: `request_permanent` stores a pending request keyed by
      `sha256(token)` (7-day expiry); the token never reaches the agent; `get_approval` reports
      state (`reason` included).
- [x] Operator route `/__admin/approve` (GET confirm page, POST approve/deny) on the MCP host:
      shows the site + agent reason (HTML-escaped), records approver and timestamp, single-use,
      no-store/no-referrer headers, generic error pages.
- [x] Notification delivery: one JSON POST to `APPROVAL_WEBHOOK_URL` (optional bearer
      `APPROVAL_WEBHOOK_TOKEN`) with title, preview, link; bounded timeout; failures logged as
      `approval_notify_failed` with no token or details. Without a URL the request is recorded
      and logged as `approval_request_no_channel`.
- [x] Tests: admin route (approve/deny/replay/expiry/limits/XSS escaping), notifier (payload,
      headers, errors), sweep record pruning. 40 tests total, green offline.
- [ ] Wire the webhook receiver on the Open WebUI side (PWA push) — operator integration after
      the end apply.
