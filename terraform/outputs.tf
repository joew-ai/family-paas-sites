output "site_domain" {
  description = "Wildcard site hostname suffix"
  value       = "*.${local.site_domain}"
}

output "site_url_example" {
  description = "Shape of a site URL (<slug> is chosen by the agent)"
  value       = "https://<slug>.${local.site_domain}/"
}

output "mcp_url" {
  description = "MCP endpoint agents connect to"
  value       = local.resource_url
}

output "issuer_url" {
  description = "OAuth issuer / control plane origin"
  value       = local.issuer_url
}

output "cloudfront_distribution_id" {
  description = "Shared sites CloudFront distribution"
  value       = aws_cloudfront_distribution.sites.id
}

output "cloudfront_domain" {
  description = "Shared sites CloudFront domain name"
  value       = aws_cloudfront_distribution.sites.domain_name
}

output "content_bucket" {
  description = "Private content bucket (prefixes sites/<slug>/)"
  value       = aws_s3_bucket.sites.id
}

output "metadata_table" {
  description = "DynamoDB metadata table"
  value       = module.table.table_name
}

output "key_value_store_name" {
  description = "CloudFront KeyValueStore used by the routing function"
  value       = aws_cloudfront_key_value_store.sites.name
}

output "api_endpoint" {
  description = "API Gateway endpoint backing mcp.sites.heywegner.com and /__gate"
  value       = module.api.api_endpoint
}

output "delegation_record_fqdn" {
  description = "NS delegation record written into the parent zone"
  value       = aws_route53_record.delegation.fqdn
}

output "lambda_function_names" {
  description = "Deployed lambda function names"
  value = {
    mcp   = module.mcp.function_name
    gate  = module.gate.function_name
    sweep = module.sweep.function_name
  }
}
