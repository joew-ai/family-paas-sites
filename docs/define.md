# Sites service — definition

**Status:** Decisions resolved (2026-12-30). M0 done; M1 (family-paas) is with Joe in parallel; M2
(control plane + Terraform) and M3 (gate, expiry sweep + OAuth pruning, `make_site_permanent`
tool) are written and validated offline (45 tests, typecheck, lint, build, `terraform validate`,
mocked `terraform test`). **Terraform applies are saved for the end** — nothing has been applied;
live spikes follow the final apply session. See `openspec/changes/add-sites-service/tasks.md`.
**Platform issue:** [josephwegner/family-paas#2](https://github.com/josephwegner/family-paas/issues/2) and
proposal PR [#3](https://github.com/josephwegner/family-paas/pull/3)
(`docs/proposals/tenant-namespaces.md`) — the generic central-namespace model in §9.

## 1. Purpose

A small ChatGPT-Sites-like service where agents create, deploy, update and delete tiny sites at
`https://<slug>.sites.heywegner.com`.

- Static files (HTML/CSS/JS/…) by default; optional Lambda compute per site (deferred to M4).
- Public by default; a site may opt into a hard-coded access code enforced at the edge.
- Auto-destroyed 14 days after creation **or last update**, unless the user explicitly confirms
  marking it permanent (the agent asks in the conversation, then calls `make_site_permanent`).
- Near-free: one shared CloudFront distribution, S3 prefixes, on-demand DynamoDB, Lambda /
  CloudFront Functions free tier, no per-site DNS, cert, distribution or API Gateway.
- Driven by an AWS-hosted MCP server; agents never hold AWS credentials.

**Out of scope for now:** hosted persistent data, custom domains outside `*.sites.heywegner.com`,
per-site certificates/DNS, paid observability or analytics, agent-run AWS deployments.

## 2. Resolved decisions

| # | Question | Decision |
| --- | --- | --- |
| 1 | Tenant / account placement | **Joe's personal workload account, `joe` tenant (`joe_workload`).** Joe owns the app; other people may use it via MCP but do not own infrastructure. No new tenant or account. |
| 2 | DNS shape | **Delegate `sites.heywegner.com` as its own hosted zone in `joe_workload`.** Per the family-paas tenant-namespace proposal (issue #2 / PR #3): `heywegner.com` is a platform-owned Route 53 zone in `joe_platform`; Joe's tenant claims the `sites` label and writes its NS delegation through the cross-account `family-paas-joe-dns` role that the sites stack assumes as a provider alias. Keeps `heywegner.com` free for other family-paas use, lets ACM DNS validation renew in-account, and keeps per-site create/delete away from DNS. ~$0.50/month. |
| 3 | Module home | **This repo (`family-paas-sites`).** All owned by Joe and his tenant; family-paas gets no new module. The app pins the existing family-paas modules (`lambda-function`, `api-gateway`, `dynamodb-table`) by SHA, jev-mcp style. |
| 4 | MCP hostname | **`mcp.sites.heywegner.com`** (covered by the wildcard cert/alias; `mcp` is a reserved slug). Routed by the edge function to the control-plane origin. |
| 5 | 14-day clock | **14 days from creation or last update.** `expires_at = last_activity + 14d`; any successful mutating call resets the window. Permanent sites are exempt. |
| 6 | Reserved slugs | Agreed: `mcp`, `api`, `gate`, `www`, `admin`, and anything starting `_`. Also never assignable: labels that aren't valid single-label DNS names. |

Apex `sites.heywegner.com` landing page: not planned; if wanted later, it needs an apex alias
and certificate SAN (the wildcard does not cover the apex).

## 3. Architecture

Everything lives in `joe_workload` (tenant `joe`), with Terraform state under
`tenants/joe/apps/sites/...` following the standard app shape.

```
<slug>.sites.heywegner.com          mcp.sites.heywegner.com
        │ (wildcard A/AAAA alias, *.sites.heywegner.com ACM cert, us-east-1)
        ▼
  One CloudFront distribution
    └─ viewer-request function + CloudFront KeyValueStore (slug → site config)
         1. Host not *.sites.heywegner.com → 404 (blocks the *.cloudfront.net bypass)
         2. mcp.sites… → updateRequestOrigin() to the control-plane API Gateway origin
         3. slug lookup in KVS; missing → 404 from the edge
         4. access-code site: cookie == KVS gate token, else 302 → /__gate
         5. rewrite uri → /sites/<slug><uri>   ← the rewritten uri IS the cache key
         6. compute sites (M4): updateRequestOrigin() to the shared runtime Lambda URL
    ├─ default behavior (S3 origin: private bucket, OAC, sites/<slug>/… prefixes)
    ├─ `/__gate*` behavior → own gate API Gateway (serves the code form, sets cookie;
    │                        host-check function + separate low throttle)
    └─ (M4) runtime Lambda Function URL origin

  Control plane (API Gateway HTTP API, reachable via mcp.sites.heywegner.com):
    /mcp                     stateless Streamable HTTP MCP Lambda (jev-mcp pattern)
    /oauth/*                 OAuth 2.1 + PKCE (authorize, token, revoke, register, discovery) + device-code

  Metadata: on-demand DynamoDB `sites` table — slug, created_at, updated_at, expires_at,
            permanent + permanent_at, scrypt access-code hash, gate token, file count/bytes,
            compute flag, plus OAuth items (auth codes, hashed access/refresh tokens with TTL).
  Cleanup: daily EventBridge Scheduler → sweep Lambda. Deletes S3 prefix, KVS entry, metadata,
           compute bundle; idempotent, retried, safe logs.
  OAuth tokens: opaque random strings (32 bytes), only SHA-256 hashes stored in DynamoDB;
                no signing key and no KMS (see §5).
```

Mechanics and why:

| Concern | Choice | Why |
| --- | --- | --- |
| Host routing | Viewer-request CF Function rewrites `uri` → `/sites/<slug>/…` | S3 origins can't be cached on `Host` (custom origins only); the post-function uri is the cache key, so sites can't bleed into each other. **Prove with a two-site spike in M2.** |
| Slug registry | CloudFront KeyValueStore | Edge-visible, though updates can take tens of seconds to reach all locations (observed ~30 s); no per-site distribution or alias changes. Limits: 5 MB store, 1 KB values, 512 B keys. |
| `mcp` host | `updateRequestOrigin()` from the routing function | One distribution, wildcard cert covers `mcp.sites…`. The mcp host shares the default cache behavior, so that behavior allows all seven HTTP methods (site hosts still get 405 from the function for non-GET/HEAD) and forwards Accept/Authorization/Content-Type/Origin/mcp-protocol-version through an origin request policy while the cache key stays URI-only. |
| Origin privacy | Private bucket + OAC | Only this distribution can read objects; no direct S3 URLs. |
| Updates | `Cache-Control: no-cache` + ETag revalidation; optional `immutable` for hashed assets | Overwrites are visible immediately without CloudFront invalidations; no `cloudfront:CreateInvalidation` in the MCP role. Deletes are enforced at the edge via the KVS. |
| Access code | `POST /__gate` verifies a scrypt hash → sets HttpOnly/Secure cookie with a per-site random gate token; edge function compares to KVS | Real server-side check; no crypto in the 1 ms / 10 KB CF Function runtime. Codes are at least 8 characters. `/__gate` has its own API Gateway with a separate 2 rps / burst 5 throttle so gate guesses cannot starve the control plane; changing the code rotates the token. |
| Compute (M4) | Shared runtime Lambda + Function URL origin, per-site bundles in S3 | One execution role for all sites; deleting a site deletes an object. Only read-only S3 access for bundles, no data storage. |
| Expiry | Daily sweep Lambda, not DynamoDB TTL | TTL is delayed and only deletes the item; the sweep removes every resource and is idempotent. Worst-case lifetime is 14 days + 24 h. |
| Permanence | MCP tool `make_site_permanent({ slug })` | There is no server-side approval workflow or credential: the tool description requires the agent to ask the user for explicit confirmation (stating the site URL) before calling it. Permanence sets `permanent_at` and exempts the site from the sweep. |

### DNS bootstrap (per the family-paas tenant-namespace model)

All of this is one-time, in the sites stack's Terraform, in this order:

1. `aws_route53_zone` `sites.heywegner.com` in `joe_workload` (`prevent_destroy`; its four name
   servers are the source of truth for the delegation).
2. `aws_route53_record` — NS delegation `sites.heywegner.com` in the parent zone
   `heywegner.com` (`joe_platform`), written through a second provider that assumes
   `family-paas-joe-dns`. Provider sends `CREATE` first, `UPSERT` on update, `DELETE` on destroy,
   all three allowed by the role.
3. `aws_acm_certificate` `*.sites.heywegner.com` in `us-east-1` with its validation record in the
   child zone; `aws_acm_certificate_validation` waits for issuance.
4. The CloudFront distribution with the wildcard alias, then the `*.sites.heywegner.com` alias
   records in the child zone.

Per-site create/update/delete never touches any of this. Platform changes that must land before
step 2 can run are in §9; PR #3 is currently a docs-only proposal (nothing implemented yet).

## 4. MCP tool surface and quotas

Stateless Streamable HTTP, JSON responses, request body cap 3 MiB (fits a 2 MiB decoded upload after base64 inflation).

- `create_site({ slug, title?, access_code?, compute? })` → URL, `expires_at`, limits
- `put_files({ slug, files:[{ path, content_text | content_base64, content_type?, immutable? }] })`
- `delete_files({ slug, paths })`, `set_access_code({ slug, code | null })`
- `get_site({ slug })`, `list_sites()`, `delete_site({ slug })`
- `make_site_permanent({ slug, reason? })` — only after the user explicitly confirms in the conversation; flagged `destructiveHint: true`; sets `permanent_at` and optional `permanent_reason`, capped at 10 permanent sites

Tool descriptions must state plainly that an access code is a simple gate, not identity, and
that public sites are discoverable via DNS, Certificate Transparency and crawlers.

Every tool description that changes edge state (create_site, put_files, delete_files,
set_access_code; delete_site notes removal) also carries the propagation note: CloudFront takes up
to about 45 seconds to publish KeyValueStore changes, a just-created site may 404 meanwhile, and
the agent should poll the site URL (curl, retry up to a minute) before announcing the site is
live — or tell the user it may take up to a minute to appear.

Initial quotas (adjustable): 20 live sites; 500 files / 25 MB per site; 2 MiB per file; 2 MiB
decoded per call (3 MiB JSON body); compute 256 MB / 5 s per request; log retention 7 days.

## 5. Security model

- **Agent credential** — OAuth 2.1 (authorization code + PKCE) for browser-capable clients and a
  device-code flow for CLI agents; tokens held by the agent platform's connector store, no
  plaintext secrets in repos or shell. Access tokens carry a scope that permits site tools only.
  There is no per-client registration requirement: `allowed_redirects` is empty by default (open
  registration — any HTTPS redirect URI, or an HTTP loopback address on any port, is accepted at
  `/authorize` and the code is bound to the exact redirect URI presented there). Clients that
  insist on dynamic client registration self-register at `POST /register` (RFC 7591; the returned
  client_id binds to the redirect URIs it registered). Client ID Metadata Documents are not
  supported (the metadata omits `client_id_metadata_document_supported`). Because redirects are
  open, the consent page names the client and the destination the code will be sent to, and
  errors are never redirected to the redirect URI before the password is accepted. A non-empty
  `allowed_redirects` turns the strict allow-list back on (loopback entries match on any port).
- **OAuth token storage** — opaque random tokens (32 bytes); only SHA-256 hashes in DynamoDB
  with TTL; the same table powers the per-request lookup. No JWT signing key, no KMS, no
  Secrets Manager (jev-mcp used a KMS RSA key to sign JWTs; nothing here needs local
  verification). Access codes use scrypt with a per-site salt; site objects use S3 SSE-S3
  (AES-256, free).
- **Permanence is an agent-behaviour rule, not a server-enforced approval.** There is no
  approval route, token or table: `make_site_permanent` simply sets the flag. Its description
  requires the agent to state the site URL and get the user's explicit confirmation first.
- **MCP IAM role** — S3 objects under `sites/*`, the metadata table, the KVS, Lambda invoke for
  the sweep if needed, its own log group. No Route 53, no ACM, no CloudFront distribution
  mutation, no IAM, no wildcard resources.
- **Operator (Joe)** — bootstrap Terraform (hosted zone, NS delegation, wildcard cert,
  distribution, bucket, KVS) applied with his own AWS session. The DNS role assumption is an
  operator concern only: the MCP role is never given `sts:AssumeRole` on
  `family-paas-joe-dns`, and the assume-role provider alias exists only in the operator's
  Terraform run.
- **Logging** — never log file contents, access codes, tokens, or cookies; failure records carry
  IDs and safe categories only.

## 6. Milestones

### M0 — Decisions and platform issue (done)

- Research complete; decisions 1–6 resolved and recorded above.
- family-paas issue #2 filed; scoped to the residual asks in §9 after decisions.
- Exit criteria met.

### M1 — family-paas platform changes (issue #2 / PR #3; Joe reviews, merges, applies)

The platform work is now generic ("tenant namespaces under `heywegner.com`"), not a sites-specific
exception. Required before the sites stack can create its zone and delegation:

1. **Docs and spec** — `docs/architecture/dns-and-certificates.md` gets the two DNS cases
   (external provider e.g. `joewegner.com`; platform Route 53 parent zone `heywegner.com` with
   NS delegations claimed by tenants); amend `external-dns-publication` in the multi-account
   OpenSpec; allocation table with `sites` as row one.
2. **`terraform/domains` root** in `joe_platform` (state in the central bucket): parent zone by
   data source (never managed), one `family-paas-<tenant>-dns` role per tenant trusting that
   tenant's workload account, reserved-name `Deny`, outputs for the parent zone ID and the role
   ARNs. Role policy: `ChangeResourceRecordSets` on the parent zone for `*.heywegner.com` / NS /
   `CREATE, UPSERT, DELETE`, plus `ListResourceRecordSets`, `GetChange`, and **`GetHostedZone`**
   (Terraform's `aws_route53_record` calls `GetHostedZone` on create, read and delete — PR #3's
   policy text omits it).
3. **Workload permission set** (`terraform/management/main.tf`): add `route53:*` hosted-zone and
   record actions (tenant's own account only) and `scheduler:*` (daily sweep); add each DNS role
   ARN to `platform_role_arns` for the tenant. `kms:*` stays a generic platform gap because
   jev-mcp already creates an `aws_kms_key` — it is **not** needed by the sites service (see §5).
   `identity-and-authorization.md` lists the service families and the guardrail-not-boundary
   note.
4. **Costs** — `costs-and-budgets.md`: parent zone ~$0.50/month (exists), each claimed namespace
   ~$0.50/month, ACM free with the validation record kept, KMS CMK ~$1/month (jev-mcp's, not
   sites').

No new tenant, no new account, no new family-paas module, nothing sites-specific.
Prerequisite to confirm before any of it can go live: `heywegner.com` must actually be publicly
registered and delegated to the `joe-platform` hosted zone (as of 2026-12-30 public DNS returns
NXDOMAIN from the `.com` TLD for `heywegner.com`).

*Exit criteria:* docs/spec merged, `terraform/domains` applied, DNS role and permission-set
additions in place, and `heywegner.com` resolves publicly to its Route 53 name servers.

### M2 — App skeleton and static sites (this repo)

1. Scaffold per `scripts/create-app.sh`: `package.json`, `tsconfig`, `eslint`, `openspec/changes/add-sites-service/`
   (proposal, design, specs, tasks), `terraform/` pinning family-paas module SHAs, `docs/`.
2. Terraform: `sites.heywegner.com` hosted zone in `joe_workload` (`prevent_destroy`), NS
   delegation record in `heywegner.com` via the assumed `family-paas-joe-dns` provider alias,
   wildcard ACM cert + validation (us-east-1), wildcard alias, private bucket + OAC, distribution,
   viewer-request function + KVS, metadata table, control-plane Lambda + HTTP API (+ OAuth/device
   routes), gate API + Lambda, domain routing for `mcp.sites.heywegner.com` (see the DNS
   bootstrap ordering in §3). No KMS key: OAuth tokens are opaque and validated by DynamoDB
   lookup.
3. Edge routing function: host validation, reserved-slug rejection, KVS lookup, uri rewrite to
   `/sites/<slug>/…`, apex/default-host rejection, and a `/__gate*` host-check function so the
   gate page only answers on real site hosts. The bucket policy grants `s3:ListBucket` to the
   distribution so missing objects are a real 404 from S3 (no 403→404 remapping, no per-site
   `404.html`); custom error responses only set caching TTLs for 403/404 (CloudFront rejects
   any other ErrorCode, including 429, so a throttled gate response can sit in the default
   error cache briefly — hence the generous 2 rps / burst 5 gate limits).
4. MCP server: tools in §4, OAuth scopes, quotas, safe errors, no content/secret logging.
5. KVS + metadata sync on every mutation.
6. Spikes/verification (blocking):
   - two live test sites cannot read each other's cached objects (rewritten-uri cache key);
   - `d123.cloudfront.net` hostname is rejected;
   - `mcp.sites.heywegner.com` reaches the control plane through the distribution
     (`updateRequestOrigin()` + OAC/origin-type handling);
   - direct S3 object URL is inaccessible (OAC).
7. Tests: unit (slug rules, KVS payload shape, tool validation), `terraform validate/test`,
   IAM policy tests (role confined to bucket prefix, table, KVS, its own logs).

*Exit criteria:* Joe applies Terraform; an agent (test client) can create, upload to, view,
update and delete a static site over `https://<slug>.sites.heywegner.com`, and the bypass spikes
pass.

### M3 — Access codes, expiry and permanence

1. Gate Lambda + form + cookie: scrypt verification, per-site token, rotation on code change,
   safe failures; edge function enforcement with redirect; codes are at least 8 characters; the
   gate has its own throttled API Gateway (2 rps / burst 5) so it cannot starve `/mcp`.
2. Expiry: `expires_at = last_activity + 14d` maintained on every successful mutation; permanent
   sites exempt; `list_sites`/`get_site` expose `expires_at` and days remaining.
3. Daily sweep Lambda + EventBridge Scheduler: idempotent delete of S3 prefix, KVS entry,
   metadata and compute bundle, plus pruning of expired OAuth records; safe logs; verify no
   orphaned resources.
4. Permanence: `make_site_permanent({ slug, reason? })` marks a site permanent after the agent
   has asked the user for explicit confirmation (the tool description enforces the instruction;
   there is no separate approval workflow). Permanence records `permanent_at` and the optional
   `permanent_reason`, is flagged `destructiveHint: true` for annotation-aware clients, is capped
   at 10 permanent sites, and cannot be undone through MCP.
5. Negative tests: gated assets 403/302 without the cookie; expired sites are fully gone;
   permanent sites survive the sweep; code change invalidates old cookies; no secret content
   in logs.

*Exit criteria:* an access-coded site blocks unauthenticated access at the edge; an expired test
site disappears completely after a sweep; a permanent site survives.

### M4 — Optional compute

1. Shared runtime Lambda + Function URL origin; per-site bundle uploaded to S3 under the site
   prefix; documented handler contract (fetch-style request/response); bundle size cap; resource
   caps; read-only bundle access only.
2. Routing: viewer-request function calls `updateRequestOrigin()` for sites/paths that declare
   compute (from KVS config). Spike first; if OAC/origin-type handling blocks it, fall back to
   Lambda@Edge origin-request or a single router Lambda origin, and record the decision.
3. Errors/timeouts surfaced as safe tool errors; compute logs bounded and content-free.

*Exit criteria:* a site with a Lambda handler serves a dynamic response through CloudFront; a
static-only site pays no compute cost.

### M5 — Agent enablement and operator runbook

1. Register the MCP server with the agent platforms in use (Open WebUI tool server and/or Codex
   MCP config) using OAuth or the device-code flow; no credentials in repos or shells.
2. End-to-end smoke test per agent: create → put files → set access code → verify gate →
   make permanent (after explicit user confirmation) → delete.
3. Operator runbook in `docs/`: bootstrap order, deploy, revoke/rotate OAuth tokens, manual
   delete, verify sweep, check costs.
4. Cost check: confirm spend fits the free/low tier (one distribution, KVS, S3, Lambda,
   on-demand DynamoDB, ACM free, `sites.heywegner.com` zone ~$0.50/month — expect roughly
   $0.50–1/month total; no KMS key).

*Exit criteria:* an agent from a real session creates and manages a site end-to-end with no AWS
credentials present; runbook reviewed by Joe.

## 7. Risks and spikes to retire early

- **Cache key semantics** — assumed post-function uri is the cache key; prove in M2 with two
  sites. Blocking for M2 sign-off.
- **CloudFront Functions limits** — 10 KB code, 1 ms compute, no network calls by default, KVS
  ≤ 5 MB / 1 KB values; keep the routing function trivial.
- **`updateRequestOrigin()` + OAC** — origin type and OAC config must match the new origin;
  spike in M2 (`mcp` host) and M4 (compute).
- **Gate bypasses** — default distribution hostname, direct bucket URLs, cached 401/403,
  cookie fixation; test each.
- **Abuse/spend** — site count and size caps, compute caps; budgets remain notification-only.
- **Sweep correctness** — idempotency and partial failures; verify by test site with files,
  KVS entry, and (later) bundle.
- **Namespace clobbering (accepted platform-wide)** — the tenant-namespace role allows
  `UPSERT`/`DELETE` on any NS delegation under `heywegner.com`, so another tenant could repoint
  or delete `sites.heywegner.com`. Accepted by the owner for family use; an access code is no
  defence against it. Optional cheap hardening: per-tenant `Deny` lists of allocated labels in
  the `domains` root. Operator can restore the delegation from the child zone's name servers.
- **`heywegner.com` delegation** — `heywegner.com` currently returns NXDOMAIN from the `.com`
  TLD on public resolvers; nothing can validate or serve until the registration/registrar NS
  point at the `joe-platform` zone. Tracked in M1.

## 8. Timing expectations

- Each milestone is a handful of small PRs/commits. Validation stays credential-free (`npm
test`, `terraform validate`, mocked `terraform test`).
- **Terraform applies are saved for the end** (owner direction, 2026-12-30): build and validate
  everything offline first, then one operator apply session once the family-paas changes (M1)
  and the sites stack are both ready. Applies are not needed mid-way and do not block work on
  the next milestone.
- Nothing in the app is deployed until that end apply; afterwards the live spikes, the
  live spikes follow.

## 9. family-paas asks — tenant namespaces under `heywegner.com` (issue #2, PR #3)

After the issue discussion the platform design became generic: family-paas gets a
*tenant-namespace* model rather than a sites-specific DNS exception. What the sites service
needs from it:

1. **Model + docs/spec** — `heywegner.com` is a platform-owned Route 53 parent zone in
   `joe_platform`; tenants claim `<label>.heywegner.com` labels themselves via a per-tenant
   role; the parent zone holds NS delegations only; tenants manage child zones in their own
   accounts. `sites` is claim row one (confirm it is not platform-reserved and not already
   claimed).
2. **`terraform/domains` root** in `joe_platform`: parent zone data source, per-tenant
   `family-paas-<tenant>-dns` role (NS records under `*.heywegner.com`, actions
   `CREATE`/`UPSERT`/`DELETE`; plus `ListResourceRecordSets`, `GetChange`, and the missing
   **`GetHostedZone`** needed by Terraform's `aws_route53_record`), reserved-name `Deny`, and
   outputs for the parent zone ID and role ARNs.
3. **Workload permission set additions**: Route 53 hosted-zone/record actions (tenant's own
   account) and `scheduler:*` (daily sweep); DNS role ARN added to `platform_role_arns`.
   Identity Center is off today, so these are inert until it is enabled; Joe applies via
   management-account Switch Role meanwhile. (`kms:*` is a real generic gap for jev-mcp, which
   creates an `aws_kms_key`, but the sites service does not need it: opaque OAuth tokens stored
   hashed in DynamoDB, scrypt for access codes, SSE-S3 for content.)
4. **Costs doc** — namespace zone ~$0.50/month, ACM free; KMS ~$1/month is a jev-mcp cost, not
   a sites cost.

Not requested from family-paas: a new tenant, a new workload account, a
`wildcard-site-hosting` module, or any per-site DNS. Per-site DNS/ACM is untouched; the
`*.sites.heywegner.com` wildcard record, certificate and edge slug map are all in this repo.

The cross-tenant clobbering trade-off (any tenant can `UPSERT`/`DELETE` another tenant's NS
delegation) is accepted on the platform side; see the risk note in §7.
