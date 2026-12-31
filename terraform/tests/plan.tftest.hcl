# Offline plan test. Mocks every AWS call; no credentials are used.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "123456789012"
    }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
}

mock_provider "aws" {
  alias = "parent_dns"
}

variables {
  workload_account_id = "123456789012"
  platform_account_id = "210987654321"
  parent_zone_id      = "Z1234567890ABC"
  parent_dns_role_arn = "arn:aws:iam::210987654321:role/family-paas-joe-dns"
  allowed_subjects    = ["joe"]
  oauth_password_hash = "scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
}

run "wiring" {
  command = plan

  assert {
    condition     = output.site_domain == "*.sites.heywegner.com"
    error_message = "wildcard site domain"
  }

  assert {
    condition     = output.mcp_url == "https://mcp.sites.heywegner.com/mcp"
    error_message = "MCP endpoint"
  }

  assert {
    condition     = output.issuer_url == "https://mcp.sites.heywegner.com"
    error_message = "issuer origin"
  }

  assert {
    condition     = aws_cloudfront_distribution.sites.aliases == toset(["*.sites.heywegner.com"])
    error_message = "distribution must claim only the wildcard alias"
  }

  assert {
    condition     = aws_route53_zone.sites.name == "sites.heywegner.com"
    error_message = "child zone name"
  }

  assert {
    condition = toset(aws_cloudfront_distribution.sites.ordered_cache_behavior[0].allowed_methods) == toset([
      "GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE",
    ])
    error_message = "CloudFront only accepts GET/HEAD, GET/HEAD/OPTIONS, or all seven methods per behavior"
  }

  assert {
    condition     = toset(aws_cloudfront_distribution.sites.default_cache_behavior[0].allowed_methods) == toset(["GET", "HEAD", "OPTIONS"])
    error_message = "default behavior stays GET/HEAD/OPTIONS"
  }
}
