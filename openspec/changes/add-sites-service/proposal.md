## Why

Agents should be able to publish tiny throwaway sites under `*.sites.heywegner.com` without
AWS credentials, with a 14-day lifetime that the user can make permanent after explicitly
confirming with the agent. The design
decisions and milestones live in `docs/define.md`; this change tracks the build.

## What Changes

- Static sites at `https://<slug>.sites.heywegner.com` created, updated and deleted through a
  stateless Streamable HTTP MCP server (`mcp.sites.heywegner.com`), authenticated with OAuth
  2.1 (PKCE + device-code) and opaque tokens hashed in DynamoDB.
- Optional per-site access code enforced by a viewer-request CloudFront Function (cookie token
  checked against a CloudFront KeyValueStore) plus a small gate page; content stays private in
  S3 behind OAC.
- 14-day lifetime from creation or last update; a daily sweep deletes expired sites completely.
  Permanent status is set by the `make_site_permanent` MCP tool after explicit user
  confirmation; no separate approval workflow.
- No KMS signing key, no CloudFront invalidations, no per-site DNS/cert/distribution.

## Impact

New app in `joe_workload` (`joe` tenant) plus a `sites.heywegner.com` delegated zone claimed
through the family-paas tenant-namespace role. Requires the family-paas changes tracked in
issue #2 / PR #3 (parent `heywegner.com` zone, `family-paas-joe-dns` role, workload permission
additions). Nothing is deployed until Joe applies the Terraform.
