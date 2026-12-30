# Tenant namespace claim: sites.heywegner.com is a hosted zone in joe_workload,
# delegated by one NS record written into the platform-owned heywegner.com zone
# through the family-paas-joe-dns role.

resource "aws_route53_zone" "sites" {
  name    = local.site_domain
  comment = "Family-PaaS sites namespace (${local.site_domain})"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_route53_record" "delegation" {
  provider = aws.parent_dns

  zone_id         = var.parent_zone_id
  name            = aws_route53_zone.sites.name
  type            = "NS"
  ttl             = 172800
  records         = aws_route53_zone.sites.name_servers
  allow_overwrite = false
}

# One wildcard certificate covers <slug>.sites.heywegner.com and
# mcp.sites.heywegner.com. The apex (sites.heywegner.com) is intentionally not
# covered; request a second SAN only if a landing page is wanted.
resource "aws_acm_certificate" "wildcard" {
  provider = aws.us_east_1

  domain_name       = "*.${local.site_domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

# The wildcard certificate has exactly one DNS validation record; it lives in
# the delegated child zone.
resource "aws_route53_record" "cert_validation" {
  zone_id         = aws_route53_zone.sites.zone_id
  name            = tolist(aws_acm_certificate.wildcard.domain_validation_options)[0].resource_record_name
  type            = tolist(aws_acm_certificate.wildcard.domain_validation_options)[0].resource_record_type
  records         = [tolist(aws_acm_certificate.wildcard.domain_validation_options)[0].resource_record_value]
  ttl             = 300
  allow_overwrite = true

  # ACM validation only succeeds once the delegation is live in public DNS.
  depends_on = [aws_route53_record.delegation]
}

resource "aws_acm_certificate_validation" "wildcard" {
  provider = aws.us_east_1

  certificate_arn         = aws_acm_certificate.wildcard.arn
  validation_record_fqdns = [aws_route53_record.cert_validation.fqdn]
}

resource "aws_route53_record" "wildcard_a" {
  zone_id = aws_route53_zone.sites.zone_id
  name    = "*.${local.site_domain}"
  type    = "A"

  alias {
    name                   = aws_cloudfront_distribution.sites.domain_name
    zone_id                = aws_cloudfront_distribution.sites.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "wildcard_aaaa" {
  zone_id = aws_route53_zone.sites.zone_id
  name    = "*.${local.site_domain}"
  type    = "AAAA"

  alias {
    name                   = aws_cloudfront_distribution.sites.domain_name
    zone_id                = aws_cloudfront_distribution.sites.hosted_zone_id
    evaluate_target_health = false
  }
}
