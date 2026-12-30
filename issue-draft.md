## Context

We are building a small ChatGPT-Sites-like service: an agent creates, deploys, updates and
deletes tiny sites at `https://<slug>.sites.heywegner.com`. Static files by default, optional
Lambda compute per site, public by default with an optional hard-coded access code, destroyed
14 days after creation **or last update** unless a human explicitly approves the site as
permanent. Agents drive it through an AWS-hosted MCP server (`mcp.sites.heywegner.com`); agents
never hold AWS credentials.

Owner decisions (2026-12-30) narrow what family-paas needs to do:

- **Everything lives in Joe's personal workload account (`joe` tenant, `joe_workload`).** No new
  tenant, no new account, no management/platform change.
- **The sites app and its shared wildcard hosting module live in the sites app repo**
  (`family-paas-sites`), pinned to existing family-paas modules by SHA (jev-mcp style). **No new
  family-paas module.**
- **DNS**: delegate `sites.heywegner.com` as its own hosted zone in `joe_workload`; the owner adds
  one NS record in the `heywegner.com` zone. `heywegner.com` stays free for other family-paas
  use.
- Reserved slugs: `mcp`, `api`, `gate`, `www`, `admin`, `_*`.

So what remains for family-paas is small: **one scoped DNS/TLS exception, a few operator
permission additions, and the docs to go with them.**

## Changes requested

### 1. Scoped Route 53 / wildcard-TLS exception for a tenant-owned subdomain

Today `docs/architecture/dns-and-certificates.md` and the multi-account OpenSpec state that DNS
remains external and tenants get no DNS permissions; custom domains use manual ACM validation
CNAMEs and manual external CNAMEs. That can't support agent-created hosts without a human in the
loop on every create/delete.

Requested exception, recorded in an ADR/OpenSpec and the architecture docs, deliberately narrow:

- Allow **one tenant-owned subdomain hosted zone**, `sites.heywegner.com`, in `joe_workload`.
  The owner adds the `heywegner.com → sites.heywegner.com` NS delegation record as a separate,
  one-time action.
- Allow **one wildcard ACM certificate** `*.sites.heywegner.com` (us-east-1, DNS-validated from
  that zone and renewed by operator-owned bootstrap Terraform) and **one wildcard alias record**
  `*.sites.heywegner.com` pointing at a single shared CloudFront distribution.
- After bootstrap, site create/delete must never touch Route 53, ACM, or CloudFront aliases.
- The general tenant permission set and the platform spec **keep** "no Route 53" as the default;
  this exception is scoped to this zone and this service's operator bootstrap only. The sites
  MCP role (application-owned) gets no Route 53 permissions.

Notes for the ADR reviewers (from research, so the constraint is on record):

- One shared distribution is required to keep this free: per-site distributions, certs, zones
  or API Gateways would each add cost and lifecycle work.
- Host-based routing is done by a viewer-request CloudFront Function that maps the host to a slug
  and rewrites `uri` to `/sites/<slug>/…`. S3 origins can't be cached on the `Host` header
  (custom origins only), so the rewritten URI is what gives per-site cache isolation — this is
  why the wildcard DNS + one distribution pattern is the right primitive.
- `mcp.sites.heywegner.com` is covered by the same wildcard; `mcp` stays a reserved slug.

### 2. Operator permission-set additions (Joe's workload operator role)

The workload permission set in `terraform/management/main.tf` currently lacks a few actions this
service needs at apply/bootstrap time. All scoped:

- **Route 53**: hosted-zone and record permissions limited to the `sites.heywegner.com` zone
  (bootstrap only; see §1).
- **EventBridge Scheduler / Events**: for the daily cleanup sweep that destroys expired sites
  (currently no `scheduler:*`/`events:*` in the workload policy).
- **KMS**: for the control plane's OAuth signing key (jev-mcp already creates an `aws_kms_key`
  in its Terraform, but `kms:*` isn't in the workload policy today — worth confirming how
  jev-mcp is deployed / whether this is already handled elsewhere).

Note: IAM Identity Center is not enabled today (`identity_center_instance_arn = null`), so these
permission-set definitions are inert until it is; Joe currently applies via management-account
Switch Role. The Terraform should still be correct for when permission sets are used.

### 3. Documentation

- `docs/architecture/dns-and-certificates.md`: the scoped tenant-subdomain-zone exception.
- `docs/architecture/costs-and-budgets.md`: cost expectations for this service (shared
  distribution, S3 prefixes, on-demand DynamoDB, Lambda / CloudFront Functions free tier, free
  ACM, ~$0.50/month for the delegated zone, no per-site distribution/API Gateway/cert/record).
- `docs/architecture/identity-and-authorization.md`: note the boundary — agent credentials can
  create/update/delete sites, but marking a site permanent requires a separate human-held
  approval credential.

## Explicitly not requested

- A new tenant or AWS account.
- A `wildcard-site-hosting` module in family-paas (owned by the sites app repo).
- Changes to `frontend-hosting`, `api-gateway`, `lambda-function` or `dynamodb-table`.
- Per-site DNS, certificates, or API Gateways.

## Out of scope for the first slice

Hosted persistent data, custom domains outside `*.sites.heywegner.com`, paid observability,
agent-run AWS deployments.

## Acceptance criteria

- The scoped DNS/wildcard exception is recorded in an ADR/OpenSpec and the architecture docs.
- Joe's operator role definitions include the scoped Route 53, EventBridge Scheduler and KMS
  permissions; the rest of the tenant model is unchanged.
- After the one-time bootstrap (zone, wildcard cert, wildcard alias, shared distribution),
  creating, updating and deleting sites requires no DNS, ACM, or distribution changes and no
  human involvement except permanent-site approval.
- Cost expectations are documented and stay within the free/low-cost tier.
