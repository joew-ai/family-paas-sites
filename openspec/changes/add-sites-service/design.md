# Design

The authoritative design is `docs/define.md`. Implementation map:

| Piece | File |
| --- | --- |
| Slug/path/MIME rules, limits | `src/slugs.ts` |
| Access-code hashing, gate cookie | `src/access.ts` |
| Site records, store (memory + DynamoDB) | `src/store.ts` |
| S3 objects (memory + S3) | `src/objects.ts` |
| CloudFront KVS payload + writer (cloudfront-keyvaluestore `UpdateKeys`) | `src/kvs.ts`, `src/kvs-cloudfront.ts` |
| Viewer-request routing function | `edge/site-router.js.tftpl` (Terraform injects `mcp_origin`) |
| `/__gate*` host check function | `edge/gate-host-check.js` |
| Terraform stack | `terraform/{backend,variables,main,dns,hosting,control_plane,outputs}.tf`, `terraform/tests/plan.tftest.hcl` |
| Site lifecycle, expiry, permanence, sweep | `src/sites.ts`, `src/sweep.ts` |
| OAuth 2.1 AS (opaque tokens, PKCE, device flow) | `src/oauth.ts`, `src/auth.ts` |
| MCP JSON-RPC server + tools | `src/mcp.ts` |
| HTTP router | `src/http.ts` |
| Gate page | `src/gate.ts` |
| Lambdas | `lambdas/{mcp,gate,sweep}` |

Key invariants from research, encoded in code and tests:

- The viewer-request function rejects any Host that is not `*.sites.heywegner.com` (blocks the
  default `*.cloudfront.net` hostname) and rewrites `uri` to `/sites/<slug>/…`; that rewritten
  URI is the CloudFront cache key (S3 origins cannot be cached on `Host`).
- `mcp.sites.heywegner.com` is routed by the same function via `cf.updateRequestOrigin()` to
  the API Gateway origin, disabling OAC for that origin. The origin host is baked into the
  function code by `templatefile()` (`${mcp_origin}`), so there is no KVS chicken-and-egg on
  first deploy.
- Access codes (8+ characters) are stored as scrypt hashes; the gate cookie carries a per-site
  random token held in the KVS, so a code change rotates the token immediately. The `/__gate`
  behavior has a host-check function and its own low-throttle API Gateway.
- Permanence is a plain MCP tool (`make_site_permanent`) whose description requires the agent
  to get explicit user confirmation; there is no server-side approval workflow.
- OAuth access/refresh tokens and auth/device codes are opaque random strings stored as
  SHA-256 hashes in the metadata table (no KMS, no JWT). Redeeming a code or refresh token
  validates first and then consumes it with an atomic `take` (DeleteItem ReturnValues=ALL_OLD),
  so a bad attempt does not burn the credential and two concurrent redemptions cannot both win.
- Errors returned to agents are allowlisted `SiteError` codes/messages; no secrets or content
  are logged.
