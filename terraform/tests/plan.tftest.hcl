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
    condition = toset(aws_cloudfront_distribution.sites.default_cache_behavior[0].allowed_methods) == toset([
      "GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE",
    ])
    error_message = "default behavior must allow the control-plane POSTs (mcp host shares it; site hosts are limited by the function)"
  }

  assert {
    condition = alltrue([
      aws_cloudfront_cache_policy.sites.parameters_in_cache_key_and_forwarded_to_origin[0].headers_config[0].header_behavior == "none",
      aws_cloudfront_cache_policy.sites.parameters_in_cache_key_and_forwarded_to_origin[0].cookies_config[0].cookie_behavior == "none",
      aws_cloudfront_cache_policy.sites.parameters_in_cache_key_and_forwarded_to_origin[0].query_strings_config[0].query_string_behavior == "none",
    ])
    error_message = "cache key must stay URI-only"
  }

  assert {
    condition = alltrue([
      for header in ["Accept", "Authorization", "Content-Type", "Origin", "mcp-protocol-version"] :
      contains(aws_cloudfront_origin_request_policy.sites.headers_config[0].headers[0].items, header)
    ])
    error_message = "origin request policy must forward the control-plane headers"
  }

  assert {
    condition     = !contains(aws_cloudfront_origin_request_policy.sites.headers_config[0].headers[0].items, "Host")
    error_message = "Host must not be whitelisted (API Gateway host comes from updateRequestOrigin)"
  }

  assert {
    condition     = aws_cloudfront_origin_request_policy.sites.query_strings_config[0].query_string_behavior == "all"
    error_message = "query strings must reach the API origin (OAuth /authorize parameters)"
  }

  assert {
    condition     = length(var.allowed_redirects) == 0
    error_message = "default is open registration (empty strict allow-list)"
  }
}

run "strict_allow_list_accepts_loopback_entries" {
  command = plan

  variables {
    allowed_redirects = [
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "http://127.0.0.1/callback",
    ]
  }

  assert {
    condition     = length(var.allowed_redirects) == 2
    error_message = "HTTPS and HTTP loopback entries pass validation"
  }
}
