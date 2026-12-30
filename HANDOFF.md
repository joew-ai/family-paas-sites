# Handoff: family-paas issue for agent-deployed sites

**Status:** Issue filed: https://github.com/josephwegner/family-paas/issues/2
(`joew-ai`, enhancement label did not apply — no triage permission). Decisions 1–6 resolved
and the full milestone plan written up in `docs/define.md` (source of truth). Next step is M1:
start the residual family-paas PRs listed in `docs/define.md` §9 / the issue.

**Relevant workspaces:**

- `/home/agent/Code/family-paas` — clean clone of the platform repo. Local `origin` is the
  `joew-ai/family-paas` fork; the canonical repository (and the one used by templates and
  PRs) is `josephwegner/family-paas`.
- `/home/agent/Code/family-paas-sites` — currently empty directory; this handoff lives here.
- `/home/agent/Code/jev-mcp` — reference app showing a remote MCP server built on
  family-paas modules.

## Original request

The owner wants a small new service like ChatGPT Sites (no hosted data for now):

- Tiny **agent-built and agent-deployed** sites under `*.sites.heywegner.com`.
- Each site can serve static files (HTML/CSS/JS/etc.) and optionally run compute via
  Lambda functions. The full family-paas API Gateway setup is optional.
- Each site must be fully created, deployed, updated, and deleted by an agent through an
  **MCP server (or similar) hosted on AWS** — no AWS credentials in the agent environment.
- Public by default, with an optional hard-coded access code per site.
- Automatically destroyed after **2 weeks** (14 days), with an MCP option to make a site
  **permanent only after explicit user approval**.
- Extremely cheap or free to operate.
- `heywegner.com` is owned in Route 53 but is not yet set up in family-paas; the owner
  says they will handle that separately.
- Deliverable requested: **open a GitHub issue on `family-paas`** describing the changes
  needed to support this and the `sites.heywegner.com` domain.

## Next action: file the GitHub issue

Use the canonical repo `josephwegner/family-paas` (issues are enabled, currently no open
issues). Note that the local fork `joew-ai/family-paas` has issues disabled. `gh` is
authenticated as `joew-ai` with `repo` scope. Try:

```bash
gh issue create -R josephwegner/family-paas \
  --title "Support agent-built, auto-expiring sites on *.sites.heywegner.com" \
  --body-file <path-to-draft-body.md>
```

If upstream issue creation unexpectedly fails due to permissions, do not silently enable
issues on the fork or post elsewhere; confirm the desired target with the owner.

A ready-to-post draft body is in [Suggested issue body](#suggested-issue-body) below.

## Research findings: current family-paas constraints

### Architecture and accounts

- Three account roles (`docs/architecture/accounts-and-state.md`):
  - **Management** — Organizations, billing, Identity Center; no workloads.
  - **Platform** — central Terraform state S3 bucket and per-tenant state roles.
  - **Workload** — one account per tenant; all app resources, certs, logs, artifacts live there.
- Tenant state is limited to `tenants/<tenant>/` in the platform state bucket. Apps receive
  non-secret config; they do not read platform state.
- `terraform/management/main.tf` currently hard-codes a tenant account map containing only
  `joe` and `scott` (`local.tenant_account_keys`). Adding a dedicated sites workload
  account/tenant will need management/platform onboarding (and likely generalizing or
  updating that map).
- The workload developer permission set allows broad app services (`acm`, `apigateway`,
  `cloudfront`, `cloudwatch`, `dynamodb`, `ec2:Describe*`, select IAM, `lambda`, `logs`,
  `s3`, `sts:GetCallerIdentity`, plus recent `sns:CreateTopic`/`TagResource`) but **no
  Route 53 permissions**.

### DNS / domain policy (needs an explicit exception)

- Current policy deliberately keeps DNS external: `docs/architecture/dns-and-certificates.md`
  and `openspec/changes/add-multi-account-tenancy/specs/external-dns-publication/spec.md`
  state family-paas creates no Route 53 hosted zones and grants tenants no DNS permissions.
- Custom domains currently rely on manual ACM DNS-validation CNAMEs and manual external
  CNAMEs created by the platform owner; the CloudFront alias is enabled on a later apply.
- The multi-account design explicitly says DNS is external and rejects Route 53 because the
  existing domain was outside AWS and record volume was expected to be low.
- `sites.heywegner.com` will require a scoped architecture/ADR exception and handling for a
  wildcard certificate + wildcard DNS, ideally created once at bootstrap so per-site
  create/delete never needs DNS or ACM changes.

### Existing Terraform / deploy primitives

- `terraform/modules/frontend-hosting`: one app bucket + OAC + one CloudFront distribution
  (PriceClass_100), SPA fallback CloudFront Function, `/api/*` origin, optional single custom
  hostname with a workload-owned ACM cert. No wildcard/multi-tenant host routing, dynamic
  site lifecycle, or per-site metadata.
- `terraform/modules/lambda-function`: Lambda + log group + immutable published version +
  stable `live` alias.
- `terraform/modules/api-gateway`: HTTP API, routes, Lambda integrations/permissions,
  optional JWT authorizer, CORS, throttling, privacy-safe access logs.
- `terraform/modules/dynamodb-table`: workload table with optional GSIs, PITR, deletion
  protection.
- `packages/deploy/src/index.ts`: local Node CLI that builds/uploads Lambda ZIPs and syncs a
  frontend. It validates the active AWS account but requires an AWS profile/SSO session on
  the operator machine — not a remote agent-facing deployment control plane.
- `terraform/modules/cognito-app-client` is legacy and not part of new-tenant onboarding.
- New apps are scaffolded into separate repos via `scripts/create-app.sh` and pin family-paas
  modules to a Git ref; `templates/new-app` is the standard Terraform shape.

### MCP hosting precedent

- `/home/agent/Code/jev-mcp` is an existing Family-PaaS app that hosts a remote MCP server:
  - `lambda-function` + `api-gateway` modules, `ANY /mcp` plus OAuth discovery/authorize/token/revoke routes.
  - Stateless Streamable HTTP MCP (JSON responses), stateless Lambda, OAuth/JWT implemented
    in app code with DynamoDB auth codes and KMS signing keys; allowlisted subjects/origins.
  - `terraform/main.tf` shows the module usage and IAM policy style.
  - Relevant if the new MCP control plane should reuse the same hosting/auth pattern.
- Note the platform's credential boundary: agents must not receive AWS credentials, and the
  human operator owns authenticated Terraform plans/applies. The sites control plane will
  therefore need its own narrowly scoped AWS role and an agent-facing remote API/MCP, plus a
  separate human approval mechanism for permanent status.

### Cost context

- `docs/architecture/costs-and-budgets.md`: AWS Organizations consolidated billing; one
  configurable organization monthly budget with actual/forecast notifications (monitoring
  only, not a hard cap). No per-account budgets/actions or SCPs yet.
- To stay near free: prefer shared infrastructure (one CloudFront distribution, S3 prefixes,
  on-demand DynamoDB, Lambda free-tier usage, minimal log retention, no paid analytics/tracing)
  and avoid per-site CloudFront/API Gateway/ACM/Route 53 records/certs.
- Verified external facts:
  - CloudFront supports wildcard alternate domain names starting with `*.` when covered by the
    certificate SAN; `*.sites.heywegner.com` covers only one label
    (`<site>.sites.heywegner.com`), not the apex or multi-level subdomains.
    https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/alternate-domain-names-wildcard.html
  - ACM public certificates have no direct charge; a Route 53 hosted zone is roughly
    $0.50/month if a new zone is needed. Using the existing `heywegner.com` hosted zone (if
    usable) avoids an extra zone charge; DNS query charges are small.

## Suggested issue body

```markdown
## Summary

We want a small Sites-like service where agents can create, deploy, and update tiny sites
under `<site>.sites.heywegner.com`. Sites can contain static assets (HTML/CSS/JS/etc.) and
optionally run compute via Lambda functions, and are deployed by an agent through an
AWS-hosted MCP control plane (no AWS credentials in the agent environment). Sites should be
public by default with an optional hard-coded access code, auto-destroy after 14 days unless
explicitly approved as permanent by a human, and be extremely cheap or free to operate.

`heywegner.com` is already in Route 53 but is not yet represented in family-paas. The owner
will handle the Route 53/domain setup separately; this issue tracks the family-paas platform
changes needed to consume `sites.heywegner.com`.

## Current platform gaps

- **DNS is deliberately external.** `docs/architecture/dns-and-certificates.md` and the
  multi-account OpenSpec prohibit Route 53 hosted zones and tenant DNS permissions; custom
  domains rely on manual ACM validation and manual external CNAMEs. Dynamic agent-created
  sites cannot use that workflow.
- **`frontend-hosting` is single-app/single-hostname.** It does not support wildcard
  subdomains, shared multi-site host routing, or site lifecycle.
- **No agent-facing deployment path.** `packages/deploy` and Terraform require a human AWS
  SSO profile; there is no remote MCP deployment control plane or separation between agent
  actions and human approval.
- **No expiry/cleanup mechanism** for ephemeral sites, and budgets are monitoring-only.
- **Tenant onboarding is per-person.** Adding a dedicated sites workload account/tenant would
  require management/platform onboarding (the management root currently maps only `joe` and
  `scott`; its permission set has no Route 53 access).

## Changes needed in family-paas

### 1. `sites.heywegner.com` domain, DNS, and wildcard TLS

- Treat the owner-provided Route 53 setup as a prerequisite and document the handoff (hosted
  zone ID, owning account, NS delegation, and whether the existing `heywegner.com` zone or a
  delegated `sites.heywegner.com` zone is used).
- Provision one wildcard ACM certificate for `*.sites.heywegner.com` in `us-east-1` via DNS
  validation (include the apex `sites.heywegner.com` only if a landing page is wanted).
- Create one wildcard DNS record `*.sites.heywegner.com` pointing at a single shared
  CloudFront distribution (Route 53 alias A/AAAA or CNAME) so creating/deleting sites never
  requires DNS, ACM, or CloudFront alias changes. Prefer no ongoing Route 53 permissions for
  the MCP control plane; keep DNS changes in one-time bootstrap/operator-managed Terraform.
- Keep site hostnames single-label (`<slug>.sites.heywegner.com`) so the wildcard cert/DNS
  covers them; validate/reserve slugs (e.g. avoid `www`, `api`, etc.).
- Record a scoped exception in the architecture docs/ADR/OpenSpec for this platform-owned
  wildcard domain and permissions.

### 2. Shared site hosting and optional compute baseline

- Add a reusable module/pattern (or documented app baseline) for one shared, low-cost data
  plane instead of per-site heavy resources:
  - single private S3 bucket with one prefix per site and CloudFront OAC;
  - single CloudFront distribution with the wildcard alias/cert, host-based routing to the
    site prefix, canonical HTTPS/host behavior, safe caching/404/SPA handling and short TTLs
    for updates;
  - optional compute path for per-site Lambda handlers (for example a shared router Lambda
    origin or per-site Lambda functions without per-site API Gateways), invoked lazily only
    for sites that need compute;
  - shared on-demand DynamoDB metadata for site slug, timestamps/expiry/permanent state,
    approval audit data, access-code hash, and artifact references.
- Reuse or extend existing `lambda-function`/`api-gateway`/`frontend-hosting` modules where
  appropriate; avoid per-site CloudFront/API Gateway/ACM/Route 53 overhead.
- Ensure direct origin/Functions URLs cannot bypass access-code enforcement.

### 3. AWS-hosted MCP control plane for agents

- Host a remote MCP server on AWS (reuse `lambda-function` + `api-gateway`; `/home/agent/Code/jev-mcp`
  is an existing stateless Streamable HTTP MCP precedent) with tools for agents to create,
  upload/publish static files, deploy/update optional Lambda compute, list/get,
  delete, and request permanent status for sites.
- Agents must not receive AWS credentials. The MCP server runs with a narrowly scoped IAM
  role (scoped to the sites bucket/prefixes, metadata table, site Lambda names/prefixes,
  logs and fixed execution role; avoid Route 53/CloudFront/IAM/wildcard permissions) and
  enforces authentication/authorization, quotas, rate limits, safe errors, and no secret/
  content logging.
- **Human approval for permanent sites must be separate from the agent credential.**
  Design an explicit owner approval path/action (owner-authenticated UI/route/CLI or signed
  one-time approval) that the agent cannot self-approve; record who approved and when, with
  pending-approval expiry/audit. Clarify whether this should be a reusable platform pattern.

### 4. Ephemeral lifecycle and reliable cleanup

- Default lifetime is 14 days; clarify whether the clock starts at creation or last update
  (recommended default: creation time).
- Add scheduled, idempotent cleanup (EventBridge Scheduler/EventBridge rule -> cleanup Lambda)
  that deletes metadata, S3 objects/prefixes, per-site Lambda/functions/aliases/config, and
  other site-specific resources, with retries/logging and no orphaned billable resources.
  Do not rely solely on DynamoDB TTL, which is delayed and only deletes table items.
- Expiry/deletion must be isolated per site, handle in-flight deployments, and invalidate
  cached content as needed. Permanent sites are exempt after explicit human approval.

### 5. Public by default with optional access code

- Sites are public unless an access code is configured. Store only a derived hash/secret,
  never plaintext in code, logs, URLs, history, or artifacts.
- Enforce the gate at CloudFront edge or origin (not only client-side JS) so direct asset or
  function URLs cannot bypass it; consider cookie/session handling, throttling/brute-force
  limits, and safe denial responses. Document that public sites remain discoverable via DNS,
  Certificate Transparency, and crawlers; an access code is a simple gate, not strong
  identity.

### 6. Cost and guardrails

- Target free/cheap operation: one shared CloudFront distribution, S3 prefixes, on-demand
  DynamoDB, Lambda within free tier, minimal CloudWatch retention, no paid analytics/tracing,
  no per-site API Gateway/CloudFront/ACM/Route 53 records.
- ACM public certs are free; Route 53 hosted zones cost about $0.50/month if a new zone is
  created (using the existing `heywegner.com` zone avoids that). AWS Budgets remain
  monitoring, not hard caps; add bounded site count/size/file limits, Lambda timeout/memory
  limits, and log retention. Keep cost attribution via tags/account separation if a dedicated
  sites workload account is used.

### 7. Documentation, tests, and decisions

- Add/update ADR/OpenSpec and docs: DNS/certificate exception, accounts/state, agent vs human
  authorization, costs/budgets, module reference, and operator/agent workflow.
- Add Terraform validation/unit/policy tests for module behavior and IAM boundaries, and
  negative tests for auth, approval separation, access-code bypass, and expiry cleanup.
  Validation must remain credential-free; the human operator owns authenticated plans,
  applies, and deployment evidence.
- Confirm open decisions:
  - dedicated sites workload account/tenant vs reusing the `joe` workload account;
  - Route 53 zone ownership/delegation and DNS record management handoff;
  - shared router Lambda vs per-site Lambda compute model;
  - 14-day clock semantics (creation vs last update);
  - human approval channel for permanence;
  - quotas, slug naming, and reserved names.

## Out of scope for the initial slice

- Hosted persistent data for sites (assumed out of scope for now); stateless Lambda compute.
- Custom domains outside `*.sites.heywegner.com`, per-site TLS/DNS.
- Paid analytics, tracing, or monitoring.
- Agent-run production AWS deployments or AWS credentials in agent environments.

## Acceptance criteria

- An authenticated agent can call the AWS-hosted MCP server to create, deploy, update, list,
  and delete a site under `<slug>.sites.heywegner.com` without AWS credentials, using static
  files and optionally Lambda compute.
- Public sites serve over HTTPS through the wildcard certificate/DNS. An access-code site
  blocks unauthenticated access at edge/origin and does not leak through direct origins or
  logs.
- Sites are automatically and completely cleaned up after 14 days unless an explicit,
  auditable human approval marks them permanent; the agent cannot self-approve.
- Shared infrastructure stays in the free/low-cost tier with no per-site DNS/certificate/
  CloudFront/API Gateway overhead and documented cost expectations.
- family-paas docs/specs record the Route 53/wildcard-domain exception and the platform
  support.
```

## Useful reference paths

- `/home/agent/Code/family-paas/README.md`
- `/home/agent/Code/family-paas/docs/architecture/accounts-and-state.md`
- `/home/agent/Code/family-paas/docs/architecture/dns-and-certificates.md`
- `/home/agent/Code/family-paas/docs/architecture/costs-and-budgets.md`
- `/home/agent/Code/family-paas/docs/architecture/identity-and-authorization.md`
- `/home/agent/Code/family-paas/docs/reference/terraform-modules.md`
- `/home/agent/Code/family-paas/openspec/changes/add-multi-account-tenancy/design.md`
- `/home/agent/Code/family-paas/openspec/changes/add-multi-account-tenancy/specs/external-dns-publication/spec.md`
- `/home/agent/Code/family-paas/terraform/modules/frontend-hosting/main.tf`
- `/home/agent/Code/family-paas/terraform/modules/api-gateway/main.tf`
- `/home/agent/Code/family-paas/terraform/modules/lambda-function/main.tf`
- `/home/agent/Code/family-paas/terraform/management/main.tf`
- `/home/agent/Code/family-paas/packages/deploy/src/index.ts`
- `/home/agent/Code/jev-mcp/terraform/main.tf` and `/home/agent/Code/jev-mcp/README.md`
