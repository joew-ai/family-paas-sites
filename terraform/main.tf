locals {
  site_domain   = "${var.site_label}.${var.parent_domain}"
  mcp_host      = "mcp.${local.site_domain}"
  issuer_url    = "https://${local.mcp_host}"
  resource_url  = "${local.issuer_url}/mcp"
  lambda_bucket = var.lambda_deploy_bucket != "" ? var.lambda_deploy_bucket : "lambda-deployments-${var.workload_account_id}"

  log_prefix          = "/aws/lambda/${var.app_name}-%s-${var.environment}"
  mcp_log_group       = format(local.log_prefix, "mcp")
  gate_log_group      = format(local.log_prefix, "gate")
  sweep_log_group     = format(local.log_prefix, "sweep")
  mcp_log_group_arn   = "arn:aws:logs:${var.region}:${var.workload_account_id}:log-group:${local.mcp_log_group}:*"
  gate_log_group_arn  = "arn:aws:logs:${var.region}:${var.workload_account_id}:log-group:${local.gate_log_group}:*"
  sweep_log_group_arn = "arn:aws:logs:${var.region}:${var.workload_account_id}:log-group:${local.sweep_log_group}:*"

  # family-paas modules are pinned to commit a59d41e0469d1a1336110fa2d6e46ee07f2eb168;
  # a module source cannot interpolate locals, so bump every source string together.
}

data "aws_caller_identity" "current" {}

check "workload_account" {
  assert {
    condition     = data.aws_caller_identity.current.account_id == var.workload_account_id
    error_message = "Refusing to manage resources in an unexpected AWS account."
  }
}
