# Shared content bucket: every site is the prefix sites/<slug>/ inside this one
# private bucket. Only the distribution (OAC) and the site lambdas can read or
# write it.

resource "aws_s3_bucket" "sites" {
  bucket = "${var.app_name}-content-${var.environment}-${var.workload_account_id}"

  tags = {
    Name        = "${var.app_name}-content"
    Environment = var.environment
    ManagedBy   = "terraform"
  }
}

resource "aws_s3_bucket_public_access_block" "sites" {
  bucket = aws_s3_bucket.sites.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "sites" {
  bucket = aws_s3_bucket.sites.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_cloudfront_origin_access_control" "sites" {
  name                              = "${var.app_name}-sites-oac-${var.environment}"
  description                       = "OAC for the ${var.app_name} content bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_s3_bucket_policy" "sites" {
  bucket = aws_s3_bucket.sites.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowCloudFrontDistribution"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.sites.arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.sites.arn
          }
        }
      },
      {
        # Without ListBucket an OAC miss comes back as 403 AccessDenied; with it
        # S3 returns 404 for a missing object, so no error-code remapping is needed.
        Sid       = "AllowCloudFrontListBucketFor404s"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:ListBucket"
        Resource  = aws_s3_bucket.sites.arn
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.sites.arn
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.sites]
}

# Slug registry + per-site gate flags/tokens, read by the viewer-request
# function. Written at runtime by the mcp and sweep lambdas.
resource "aws_cloudfront_key_value_store" "sites" {
  name    = "${var.app_name}-routing-${var.environment}"
  comment = "Site slug -> routing config for *.${local.site_domain}"
}

resource "aws_cloudfront_function" "site_router" {
  name    = "${var.app_name}-site-router-${var.environment}"
  runtime = "cloudfront-js-2.0"
  comment = "Host routing and access-code gate for *.${local.site_domain}"
  publish = true

  code = templatefile("${path.module}/../edge/site-router.js.tftpl", {
    mcp_origin = "${module.api.api_id}.execute-api.${var.region}.amazonaws.com"
  })

  key_value_store_associations = [aws_cloudfront_key_value_store.sites.arn]
}

# Behavior matching is path-only, so without this the /__gate page would also
# answer on the distribution's default *.cloudfront.net hostname. Only real,
# non-reserved site hosts reach the gate origin.
resource "aws_cloudfront_function" "gate_host_check" {
  name    = "${var.app_name}-gate-host-${var.environment}"
  runtime = "cloudfront-js-2.0"
  comment = "Allow /__gate only on site hosts under *.${local.site_domain}"
  publish = true

  code = file("${path.module}/../edge/gate-host-check.js")
}

# The default behavior serves static sites AND the mcp control-plane host (the
# viewer-request function repoints mcp.* at the API origin). CloudFront only
# accepts [GET, HEAD], [GET, HEAD, OPTIONS], or the full seven-method set per
# behavior, so the behavior allows all seven; site hosts are still limited to
# GET/HEAD by the routing function. The cache key stays URI-only, and the
# origin request policy forwards the headers and query strings the OAuth/MCP
# routes read (Host is deliberately not forwarded: the API Gateway host comes
# from cf.updateRequestOrigin()).
resource "aws_cloudfront_cache_policy" "sites" {
  name        = "${var.app_name}-sites-cache-${var.environment}"
  comment     = "URI-only cache key; TTLs come from origin Cache-Control"
  default_ttl = 0
  min_ttl     = 0
  max_ttl     = 31536000

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip = true

    cookies_config {
      cookie_behavior = "none"
    }

    headers_config {
      header_behavior = "none"
    }

    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

resource "aws_cloudfront_origin_request_policy" "sites" {
  name    = "${var.app_name}-sites-origin-request-${var.environment}"
  comment = "Forward control-plane headers and query strings to the API origin; Host stays the origin domain"

  cookies_config {
    cookie_behavior = "none"
  }

  headers_config {
    header_behavior = "whitelist"
    headers {
      items = ["Accept", "Authorization", "Content-Type", "Origin", "mcp-protocol-version"]
    }
  }

  # Forwarded to the origin (so OAuth GET /authorize?... params arrive) but not
  # part of the cache key (which stays URI-only via the cache policy).
  query_strings_config {
    query_string_behavior = "all"
  }
}

resource "aws_cloudfront_distribution" "sites" {
  enabled         = true
  is_ipv6_enabled = true
  price_class     = "PriceClass_100"
  aliases         = ["*.${local.site_domain}"]
  comment         = "Family-PaaS sites (${local.site_domain})"

  origin {
    domain_name              = aws_s3_bucket.sites.bucket_regional_domain_name
    origin_id                = "sites-content"
    origin_access_control_id = aws_cloudfront_origin_access_control.sites.id
  }

  # Gate API origin. The control plane is reached through cf.updateRequestOrigin()
  # (mcp_origin baked into the routing function), while /__gate uses the ordered
  # behavior below and its own throttled API.
  origin {
    domain_name = "${module.gate_api.api_id}.execute-api.${var.region}.amazonaws.com"
    origin_id   = "sites-gate"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  # Static sites. The viewer-request function rewrites the URI to
  # /sites/<slug>/..., which is what the cache key is built from, so sites can
  # never share a cache entry. TTLs are left to the origin Cache-Control values
  # written by put_files (no-cache, or immutable for hashed assets).
  default_cache_behavior {
    # All seven because the mcp host shares this behavior; site hosts get a
    # 405 from the routing function for anything but GET/HEAD.
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    target_origin_id         = "sites-content"
    viewer_protocol_policy   = "redirect-to-https"
    compress                 = true
    cache_policy_id          = aws_cloudfront_cache_policy.sites.id
    origin_request_policy_id = aws_cloudfront_origin_request_policy.sites.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.site_router.arn
    }
  }

  # Access-code gate: never cached, never rewritten, POST allowed so the code
  # can be submitted. Cookies are forwarded so Set-Cookie reaches the viewer.
  ordered_cache_behavior {
    path_pattern = "/__gate*"
    # CloudFront only accepts [GET, HEAD], [GET, HEAD, OPTIONS], or the full
    # seven-method set. The gate posts a form, so this behavior takes the full
    # set; the gate API itself only routes GET/POST /__gate.
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "sites-gate"
    viewer_protocol_policy = "redirect-to-https"
    compress               = false

    forwarded_values {
      query_string = true
      headers      = ["content-type"]
      cookies {
        forward = "all"
      }
    }

    min_ttl     = 0
    default_ttl = 0
    max_ttl     = 0

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.gate_host_check.arn
    }
  }

  # Error caching only: no response_code / response_page_path (CloudFront requires
  # both together and would replace origin bodies). Missing objects are a real 404
  # because the bucket policy grants ListBucket to the distribution.
  # CloudFront rejects custom error responses for any ErrorCode outside
  # [400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504], so a throttled gate
  # request (429) cannot be configured here and may sit in the default error
  # cache briefly; the gate's 2 rps / burst 5 limits make that rare.
  custom_error_response {
    error_code            = 403
    error_caching_min_ttl = 10
  }

  custom_error_response {
    error_code            = 404
    error_caching_min_ttl = 10
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.wildcard.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  tags = {
    Name        = "${var.app_name}-cdn"
    Environment = var.environment
    ManagedBy   = "terraform"
  }
}
