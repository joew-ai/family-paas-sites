# family-paas-sites

Agent-built, auto-expiring static sites at `https://<slug>.sites.heywegner.com`, driven by an
AWS-hosted MCP server (`mcp.sites.heywegner.com`). Design and milestones: `docs/define.md`.

## Layout

- `src/` — domain logic: slugs/paths, access codes, site store, S3 objects, CloudFront KVS,
  edge router glue, OAuth 2.1, MCP server/tools, gate page, sweep.
- `edge/site-router.js.tftpl` — CloudFront Functions (runtime 2.0) viewer-request routing
  function; Terraform injects the API Gateway host (`mcp_origin`) for `mcp.sites.heywegner.com`.
- `edge/gate-host-check.js` — viewer-request function on the `/__gate*` behavior; only real
  site hosts reach the gate origin (the default `*.cloudfront.net` hostname 404s).
- `lambdas/{mcp,gate,sweep}/index.ts` — Lambda entry points (built to `dist/`).
- `test/` — offline tests (in-memory AWS fakes + CloudFront Function simulator).
- `openspec/changes/add-sites-service/` — change proposal, design map, task list.
- `terraform/` — the sites stack: zone + NS delegation, wildcard ACM, content bucket + OAC,
  distribution + KVS + routing function, metadata table, lambdas, API Gateway routes,
  EventBridge Scheduler sweep, plus an offline mocked plan test in `terraform/tests/`.

## Commands

```sh
npm install --ignore-scripts
npm test          # offline tests
npm run typecheck
npm run lint
npm run build     # bundles the three lambdas into dist/lambdas/<name>/index.js

# Terraform (credential-free checks)
cd terraform
terraform init -backend=false
terraform validate
terraform test          # mocked providers; no AWS calls
terraform fmt -check -recursive
```

All validation here is credential-free. **Terraform applies are saved for the end**: everything
is written and validated offline first, then one apply session runs after both the family-paas
changes and this stack are ready, with the operator's own AWS session.

## Deploy (operator, after the end apply)

The family-paas deploy CLI is wired in (`family-paas` dependency pinned to the same SHA as the
Terraform modules). Copy `app.config.json.example` to `app.config.json` and fill in the workload
account, state bucket, state role ARN and state prefix (`tenants/joe/apps`); with your AWS
session in `joe_workload`:

```sh
npm run deploy:seed     # build + upload sites/prod/{mcp,gate,sweep}.zip to the lambda bucket (before first apply)
npm run terraform:init  # configure the S3 backend at tenants/joe/apps/sites/prod/terraform.tfstate
cd terraform && terraform plan -var-file=<tfvars> && terraform apply -var-file=<tfvars>
npm run deploy:lambdas  # later code-only updates: update code, publish, advance the live alias
```

`app.config.json` is gitignored. The CLI needs the AWS CLI and `zip` on the machine that runs it.

## Runtime configuration (set by Terraform)

`lambdas/mcp`:

| Variable | Meaning |
| --- | --- |
| `SITES_ISSUER` | `https://mcp.sites.heywegner.com` |
| `SITES_RESOURCE` | `https://mcp.sites.heywegner.com/mcp` |
| `SITES_TABLE` | DynamoDB metadata table name |
| `SITES_BUCKET` | private content bucket name |
| `SITES_KVS_NAME` | CloudFront KeyValueStore name |
| `OAUTH_ALLOWED_SUBJECTS` | JSON array of subjects allowed to authorize (e.g. `["joe"]`) |
| `OAUTH_ALLOWED_REDIRECTS` | JSON array of exact HTTPS redirect URIs for OAuth clients |
| `OAUTH_PASSWORD_HASH` | `scrypt$<salt base64url>$<hash base64url>` for the operator login |
| `ALLOWED_ORIGINS` | JSON array of browser Origins allowed to call `/mcp` (may be `[]`) |
| `APPROVAL_WEBHOOK_URL` | Optional HTTPS receiver for permanent-site requests (see below) |
| `APPROVAL_WEBHOOK_TOKEN` | Optional bearer token sent with webhook requests |

`lambdas/gate`: `SITES_TABLE`. `lambdas/sweep`: `SITES_TABLE`, `SITES_BUCKET`, `SITES_KVS_NAME`.

## Permanent-site approval

1. An agent calls `request_permanent { slug, reason }`. The server stores an approval request
   (`request_id = sha256(token)`, 7-day expiry) and returns only the public fields — the token
   never goes to the agent.
2. If `APPROVAL_WEBHOOK_URL` is set, the MCP lambda POSTs the request to it:

```json
{
  "kind": "sites.permanent_request",
  "title": "Site \"<slug>\" wants to be permanent",
  "body": "\"<reason>\" — decide by <date> or it stays auto-expiring.",
  "link": "https://mcp.sites.heywegner.com/__admin/approve?token=<token>",
  "request_id": "<sha256 hex>",
  "slug": "<slug>",
  "url": "https://<slug>.sites.heywegner.com/",
  "requested_at": "<iso>",
  "expires_at": "<iso>"
}
```

   Delivery (Open WebUI / PWA push) is the receiver's business; the service only does this one
   POST, so the receiving side can change freely. With no URL the request is still recorded and
   the lambda logs `approval_request_no_channel`.
3. The operator opens the link: `GET /__admin/approve?token=…` shows the site, the agent's
   reason (HTML-escaped), and Approve / Deny buttons. `POST` records the decision, the approver
   and the timestamp; approved sites are exempt from the expiry sweep, denied sites keep their
   14-day expiry. Links are single-use and stop working after 7 days or once decided.
   The route is on the MCP host only; agents have no path to it (they cannot read the token).

Generate a password hash for `OAUTH_PASSWORD_HASH`:

```sh
npx tsx -e 'import("./src/oauth.js").then(m => console.log(m.hashPassword("your-password")))'
```

## Status

M2 (control plane + Terraform) and M3 (gate, expiry sweep + OAuth pruning, permanent-site
approval route and notification webhook) are written and validated offline (40 tests, typecheck,
lint, build, `terraform validate`, mocked `terraform test`). No apply has been run — applies are
saved for the end. Remaining after that apply: live spikes, wiring the approval webhook
receiver to the Open WebUI / PWA push path, and M4 compute if wanted. See
`openspec/changes/add-sites-service/tasks.md`.
