# Plan: agent-built, auto-expiring sites on `*.sites.heywegner.com`

Status: research complete, family-paas issue filed (`issue-draft.md` is the posted body).
This folder is where the sites service app will be built.

## Goal

An agent creates, deploys, updates and deletes tiny sites at
`https://<slug>.sites.heywegner.com` through an AWS-hosted MCP server — no AWS
credentials in the agent environment.

- Static files (HTML/CSS/JS/…) by default; optional Lambda compute per site.
- Public by default, optional hard-coded access code per site (gated at the edge, not in JS).
- Auto-destroyed 14 days after creation unless a human explicitly approves it as permanent.
- Near-free: one shared CloudFront distribution, S3 prefixes, on-demand DynamoDB,
  Lambda / CloudFront Functions free tier, no per-site DNS / cert / distribution / API Gateway.

## Who does what

- **Agents (this environment):** code, Terraform modules, tests, docs, specs, PRs.
  No AWS credentials, ever; validation stays credential-free (`terraform validate/test`,
  `npm test`, `npm run typecheck`, `npm run lint`).
- **Joe (operator):** authenticated `terraform plan/apply`, `deploy` CLI runs, OAuth client
  approval, permanent-site approvals, Route 53 delegation in `heywegner.com`.

## Architecture

One low-cost data plane + one small control plane, both in the `sites` tenant of the
shared-services workload account (recommended; see Decisions).

```
<slug>.sites.heywegner.com
        │  (wildcard A/AAAA alias + *.sites.heywegner.com ACM cert)
        ▼
  CloudFront distribution  ── viewer-request function (KVS: slug → config)
        │  1. reject any Host not *.sites.heywegner.com (blocks the *.cloudfront.net bypass)
        │  2. slug from Host; missing/disabled slug → 404 straight from the edge
        │  3. access-code sites: cookie must match the per-site gate token, else 302 → /__gate
        │  4. rewrite uri → /sites/<slug><uri>   ← this rewritten uri IS the cache key
        │     (S3 origins cannot be cached on the Host header; rewriting the uri gives
        │      per-site cache isolation for free — verify this empirically in M2)
        │  5. sites with compute: updateRequestOrigin() to the shared runtime Lambda URL
        ├── default behavior → S3 origin (private bucket + OAC, `sites/<slug>/…` prefixes)
        ├── `/__gate*` behavior → gate API Gateway (password form, sets gate cookie)
        └── (M4) compute → shared runtime Lambda Function URL origin

  Control plane (separate origin, API Gateway HTTP API):
    /mcp   → stateless Streamable HTTP MCP Lambda (jev-mcp pattern), OAuth 2.1 + PKCE
    /oauth → authorize/token/revoke + device-code flow for CLI agents
    /__admin/approve → human-only permanent-site approval (single-use signed link)

  Metadata: on-demand DynamoDB `sites` table (creation time, expiry, permanent + approver,
             access-code scrypt hash, gate token, file count/bytes, compute flag).
  Cleanup: one daily EventBridge Scheduler → sweep Lambda (idempotent; deletes S3 prefix,
           metadata, KVS entry, compute bundle, then any leftover log streams).
```

Key mechanics, and why they are what they are:

| Concern | Choice | Why |
| --- | --- | --- |
| Host routing | viewer-request CF Function rewrites uri to `/sites/<slug>/…` | S3 origins can't cache on `Host`; the post-function uri is the cache key, so sites can't bleed into each other |
| Slug registry | CloudFront KeyValueStore (5 MB, 512 B keys / 1 KB values) | Edge-visible, seconds to propagate; no per-site distribution or rule changes |
| Origin privacy | S3 bucket fully private + OAC | Only this distribution can read objects; no direct S3 URLs |
| Updates | `Cache-Control: no-cache` + ETag revalidation (HTML and default assets); optional `immutable` for hashed assets | Agents overwrite files in place; no CloudFront invalidations to pay for, throttle, or grant IAM for. Deletes are enforced at the edge via KVS, so deletes don't need invalidation either |
| Access code | `POST /__gate` verifies an scrypt hash in DynamoDB → sets an HttpOnly, Secure cookie holding the per-site random gate token; the edge function compares it against KVS | Real server-side check, simple, no crypto in the 1 ms / 10 KB CF Function runtime. Gate is behind API Gateway throttling |
| Compute (M4) | Single shared runtime Lambda + Function URL origin, bundles in S3 | One execution role for all sites (no per-site IAM), deleting a site is deleting an object. Viewer-request function uses `updateRequestOrigin()` (supported since Nov 2024) — verify OAC origin-type handling in a spike |
| Expiry | Daily sweep, not DynamoDB TTL | TTL is delayed up to 48 h and only deletes the item; sweep deletes every resource and is idempotent |
| Permanence | Pending request → single-use signed approval link delivered to Joe (Open WebUI notification) → `/__admin/approve` | Approval credential is Joe's, not the agent's. Agent can only ask |

MCP tool surface (stateless, JSON responses, request caps like jev-mcp's 512 KiB):

- `create_site({ slug, title?, access_code?, compute? })` → URL, expiry, limits
- `put_files({ slug, files:[{ path, content_text | content_base64, content_type?, immutable? }] })` (bounded per call; chunk large uploads)
- `delete_files({ slug, paths })`, `set_access_code({ slug, code | null })`
- `get_site({ slug })`, `list_sites()`, `delete_site({ slug })`
- `request_permanent({ slug, reason })`, `get_approval({ request_id })`

Quotas (initial; adjustable): 20 live sites, 500 files / 25 MB per site, 2 MB per file,
bounded per-call payload (~512 KiB total, like jev-mcp), compute: 256 MB / 5 s per request,
log retention 7 days.

Cost expectation: well under $1/month at family traffic — CloudFront free tier (1 TB, 10 M
req/mo), Lambda free tier (1 M req/mo), on-demand DynamoDB ≈ $0, ACM free, Route 53 zone
≈ $0.50/mo if we delegate `sites.heywegner.com`.

## Decisions (resolved 2026-12-30 — see `docs/define.md`)

1. **Tenant placement** — Joe's personal workload account (`joe` tenant, `joe_workload`). No
   new tenant/account; other people use it via MCP but Joe owns it.
2. **DNS shape** — delegate `sites.heywegner.com` as its own hosted zone in `joe_workload`;
   the NS delegation in the platform-owned `heywegner.com` zone is written by the sites stack
   through the `family-paas-joe-dns` role (family-paas tenant-namespace model, issue #2 / PR #3).
   No apex landing page planned.
3. **Module home** — this repo (`family-paas-sites`); family-paas gets no new module.
4. **MCP hostname** — `mcp.sites.heywegner.com` (wildcard-covered; `mcp` reserved).
5. **14-day clock** — 14 days from creation or last update; updates reset the window.
6. **Reserved slugs** — `mcp`, `api`, `gate`, `www`, `admin`, `_*`.

`docs/define.md` is the source of truth for the design and milestones.

## Milestones

### M0 — Decisions + platform issue (done this session)
- Filed family-paas issue (see `issue-draft.md`); confirm decisions above.

### M1 — family-paas platform changes (issue → PRs; Joe merges/applies)
1. ADR/OpenSpec + doc edits: scoped Route 53 / wildcard-domain exception for
   `sites.heywegner.com`; updates to `dns-and-certificates.md`, `accounts-and-state.md`,
   `identity-and-authorization.md`, `costs-and-budgets.md`.
2. `sites` tenant onboarding: management/platform entries, `tenants/sites/` state prefix + role.
3. Operator permission-set additions: EventBridge Scheduler/Events (cleanup sweep), KMS
   (OAuth signing key — currently missing from `WorkloadServices`), Route 53 *scoped to the
   `sites.heywegner.com` zone only* for bootstrap. MCP role gets none of these.
4. `terraform/modules/wildcard-site-hosting` (+ tests, module reference docs).
5. Joe: delegate `sites.heywegner.com` NS in Route 53, apply bootstrap (zone, wildcard cert,
   distribution, bucket).

### M2 — sites app skeleton + static sites (this repo)
1. Scaffold per `scripts/create-app.sh` conventions: `package.json`, `tsconfig`, `eslint`,
   `openspec/changes/add-sites-service/` (proposal, design, tasks, specs), `terraform/`
   pinning family-paas modules by SHA, `docs/`.
2. Terraform: metadata table, control-plane MCP Lambda + HTTP API (incl. OAuth routes),
   gate API + Lambda, KVS wiring, `wildcard-site-hosting` module use.
3. MCP server: `create_site`, `put_files`, `delete_files`, `get_site`, `list_sites`,
   `delete_site`, `set_access_code`, `request_permanent`, `get_approval`; quotas, safe errors,
   no content/secret logging.
4. Edge routing function + KVS sync on every site mutation.
5. Spike/verify early: two test sites cannot read each other's cached objects; the
   `*.cloudfront.net` hostname is rejected; gated assets are 403 without the cookie.
6. Tests: unit (slug rules, scrypt, KVS payloads, tool validation), terraform validate/test,
   IAM policy tests (role limited to this bucket prefix, table, KVS, its own logs).

### M3 — access codes, expiry, approval
1. Gate Lambda + form + cookie; brute-force throttling; cookie rotation on code change.
2. Daily sweep Lambda + EventBridge Scheduler; idempotency, partial-failure retry, safe logs.
3. Approval flow: pending request + single-use signed link + Open WebUI notification;
   audit fields (who/when/reason); pending expiry (e.g. 7 days).
4. Negative tests: agent cannot self-approve; expired site is fully gone; permanent sites survive.

### M4 — optional compute (only if wanted after M3)
1. Shared runtime Lambda + Function URL origin; per-site bundle in S3; handler contract
   (fetch-style request/response); resource caps; no data storage in the runtime role.
2. Origin-modification routing spike: viewer-request `updateRequestOrigin()` with OAC
   (origin-type mismatch handling) → fallback options if it doesn't work: Lambda@Edge
   origin-request, or route only `/api/*` (per-site path rules still need origin selection —
   decide with findings).
3. Timeouts/limits surfaced as safe tool errors; bundle size caps.

### M5 — agent enablement + operator runbook
1. Register Open WebUI tool server / Codex MCP config with the OAuth (or device-code) flow;
   smoke-test create → update → gate → delete; confirm expiry metadata is visible to the agent.
2. Operator runbook: bootstrap, deploy, rotate OAuth signing key, approve permanence,
   manual delete, cost check; verification evidence recorded.

## Risks / open technical questions

- **Cache key semantics** — the design assumes the rewritten uri (post viewer-request function)
  is the cache key. Docs say a viewer-request CF Function can modify the cache key, but this
  must be proven with two live sites before M2 is called done.
- **CloudFront Functions limits** — 10 KB code, 2 MB memory, 1 ms compute utilization; KVS
  values ≤ 1 KB, keys ≤ 512 B, store ≤ 5 MB (fine for thousands of sites). Keep the routing
  function trivial; no crypto, no network calls.
- **`updateRequestOrigin()` + OAC** — changing origin type requires matching OAC config; spike
  before promising compute.
- **Gate bypasses** — default distribution hostname, direct bucket URLs (OAC), cached 403s,
  cookie fixation. Test each.
- **Agent credential storage** — OAuth refresh tokens / device tokens still live in the agent
  platform's connector store; no plaintext secrets in repos or shell history.
- **Discovery** — public sites are visible via DNS, Certificate Transparency and crawlers;
  an access code is a simple gate, not identity. Document this in the tool description so
  agents don't oversell it.
- **Abuse/spend** — bounded site count and sizes, Lambda caps, budget notifications only
  (not a hard cap).

## Reference paths

- `/home/agent/Code/family-paas/docs/architecture/*.md`
- `/home/agent/Code/family-paas/terraform/modules/{frontend-hosting,api-gateway,lambda-function,dynamodb-table}`
- `/home/agent/Code/family-paas/terraform/management/main.tf` (tenant map, permission set)
- `/home/agent/Code/jev-mcp/terraform/main.tf` (MCP + OAuth hosting precedent)
- `issue-draft.md` (posted issue body)
