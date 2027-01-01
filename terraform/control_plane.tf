# Metadata table: sites, OAuth codes/tokens (hashed) and device-flow records.
# Single on-demand table, no GSIs, no PITR.
module "table" {
  source = "git::https://github.com/josephwegner/family-paas.git//terraform/modules/dynamodb-table?ref=a59d41e0469d1a1336110fa2d6e46ee07f2eb168"

  table_name  = "${var.app_name}-data-${var.environment}"
  environment = var.environment
  hash_key    = "pk"
  range_key   = "sk"

  attributes = [
    { name = "pk", type = "S" },
    { name = "sk", type = "S" },
  ]

  point_in_time_recovery_enabled = false
  deletion_protection_enabled    = false
}

locals {
  sites_prefix_arn = "${aws_s3_bucket.sites.arn}/sites/*"
  kvs_rw_actions = [
    "cloudfront-keyvaluestore:DescribeKeyValueStore",
    "cloudfront-keyvaluestore:UpdateKeys",
    "cloudfront-keyvaluestore:GetKey",
  ]

  lambda_assume_role = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

# --- roles --------------------------------------------------------------------

resource "aws_iam_role" "mcp" {
  name               = "${var.app_name}-mcp-lambda-${var.environment}"
  assume_role_policy = local.lambda_assume_role
}

resource "aws_iam_role_policy" "mcp" {
  role = aws_iam_role.mcp.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = ["s3:ListBucket"]
        Resource  = aws_s3_bucket.sites.arn
        Condition = { StringLike = { "s3:prefix" = ["sites/*"] } }
      },
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = local.sites_prefix_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem", "dynamodb:Query"]
        Resource = module.table.table_arn
      },
      {
        Effect   = "Allow"
        Action   = local.kvs_rw_actions
        Resource = aws_cloudfront_key_value_store.sites.arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = local.mcp_log_group_arn
      },
    ]
  })
}

resource "aws_iam_role" "gate" {
  name               = "${var.app_name}-gate-lambda-${var.environment}"
  assume_role_policy = local.lambda_assume_role
}

resource "aws_iam_role_policy" "gate" {
  role = aws_iam_role.gate.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = module.table.table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = local.gate_log_group_arn
      },
    ]
  })
}

resource "aws_iam_role" "sweep" {
  name               = "${var.app_name}-sweep-lambda-${var.environment}"
  assume_role_policy = local.lambda_assume_role
}

resource "aws_iam_role_policy" "sweep" {
  role = aws_iam_role.sweep.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = ["s3:ListBucket"]
        Resource  = aws_s3_bucket.sites.arn
        Condition = { StringLike = { "s3:prefix" = ["sites/*"] } }
      },
      {
        Effect   = "Allow"
        Action   = ["s3:DeleteObject"]
        Resource = local.sites_prefix_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:DeleteItem", "dynamodb:Query"]
        Resource = module.table.table_arn
      },
      {
        Effect   = "Allow"
        Action   = local.kvs_rw_actions
        Resource = aws_cloudfront_key_value_store.sites.arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = local.sweep_log_group_arn
      },
    ]
  })
}

# --- lambdas ------------------------------------------------------------------

module "mcp" {
  source = "git::https://github.com/josephwegner/family-paas.git//terraform/modules/lambda-function?ref=a59d41e0469d1a1336110fa2d6e46ee07f2eb168"

  function_name      = "mcp"
  app_name           = var.app_name
  environment        = var.environment
  lambda_role_arn    = aws_iam_role.mcp.arn
  s3_bucket          = local.lambda_bucket
  s3_key             = "${var.app_name}/${var.environment}/mcp.zip"
  timeout            = 25
  memory_size        = 256
  log_retention_days = var.log_retention_days

  environment_variables = {
    SITES_ISSUER            = local.issuer_url
    SITES_RESOURCE          = local.resource_url
    SITES_TABLE             = module.table.table_name
    SITES_BUCKET            = aws_s3_bucket.sites.id
    SITES_KVS_ARN           = aws_cloudfront_key_value_store.sites.arn
    OAUTH_ALLOWED_SUBJECTS  = jsonencode(var.allowed_subjects)
    OAUTH_ALLOWED_REDIRECTS = jsonencode(var.allowed_redirects)
    OAUTH_PASSWORD_HASH     = var.oauth_password_hash
    ALLOWED_ORIGINS         = jsonencode(var.allowed_origins)
  }
}

module "gate" {
  source = "git::https://github.com/josephwegner/family-paas.git//terraform/modules/lambda-function?ref=a59d41e0469d1a1336110fa2d6e46ee07f2eb168"

  function_name      = "gate"
  app_name           = var.app_name
  environment        = var.environment
  lambda_role_arn    = aws_iam_role.gate.arn
  s3_bucket          = local.lambda_bucket
  s3_key             = "${var.app_name}/${var.environment}/gate.zip"
  timeout            = 10
  memory_size        = 256
  log_retention_days = var.log_retention_days

  environment_variables = {
    SITES_TABLE = module.table.table_name
  }
}

module "sweep" {
  source = "git::https://github.com/josephwegner/family-paas.git//terraform/modules/lambda-function?ref=a59d41e0469d1a1336110fa2d6e46ee07f2eb168"

  function_name      = "sweep"
  app_name           = var.app_name
  environment        = var.environment
  lambda_role_arn    = aws_iam_role.sweep.arn
  s3_bucket          = local.lambda_bucket
  s3_key             = "${var.app_name}/${var.environment}/sweep.zip"
  timeout            = 60
  memory_size        = 256
  log_retention_days = var.log_retention_days

  environment_variables = {
    SITES_TABLE   = module.table.table_name
    SITES_BUCKET  = aws_s3_bucket.sites.id
    SITES_KVS_ARN = aws_cloudfront_key_value_store.sites.arn
  }
}

# --- API Gateway --------------------------------------------------------------

locals {
  # Everything the MCP lambda serves: /mcp, OAuth 2.1 endpoints and the device
  # flow pages.
  mcp_route_keys = [
    "ANY /mcp",
    "GET /.well-known/oauth-protected-resource/mcp",
    "GET /.well-known/oauth-authorization-server",
    "GET /authorize",
    "POST /authorize",
    "POST /token",
    "POST /revoke",
    "POST /register",
    "POST /device_authorization",
    "GET /device",
    "POST /device",
  ]
  gate_route_keys = ["GET /__gate", "POST /__gate"]
}

module "api" {
  source = "git::https://github.com/josephwegner/family-paas.git//terraform/modules/api-gateway?ref=a59d41e0469d1a1336110fa2d6e46ee07f2eb168"

  app_name               = var.app_name
  environment            = var.environment
  throttling_rate_limit  = var.throttling_rate_limit
  throttling_burst_limit = var.throttling_burst_limit
  cors_allowed_origins   = var.allowed_origins
  enable_access_logging  = false

  routes = [
    for route in local.mcp_route_keys : {
      route_key     = route
      function_arn  = module.mcp.alias_invoke_arn
      function_name = module.mcp.qualified_arn
    }
  ]
}

# The access-code gate gets its own HTTP API and its own (much lower) throttle,
# so unauthenticated gate traffic can never starve /mcp, OAuth or the device flow.
module "gate_api" {
  source = "git::https://github.com/josephwegner/family-paas.git//terraform/modules/api-gateway?ref=a59d41e0469d1a1336110fa2d6e46ee07f2eb168"

  app_name               = "${var.app_name}-gate"
  environment            = var.environment
  throttling_rate_limit  = var.gate_throttling_rate_limit
  throttling_burst_limit = var.gate_throttling_burst_limit
  cors_allowed_origins   = var.allowed_origins
  enable_access_logging  = false

  routes = [
    for route in local.gate_route_keys : {
      route_key     = route
      function_arn  = module.gate.alias_invoke_arn
      function_name = module.gate.qualified_arn
    }
  ]
}

# --- expiry sweep schedule ----------------------------------------------------

resource "aws_iam_role" "scheduler" {
  name = "${var.app_name}-sweep-scheduler-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "scheduler" {
  role = aws_iam_role.scheduler.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = ["lambda:InvokeFunction"]
      Resource = [
        module.sweep.function_arn,
        "${module.sweep.function_arn}:*",
      ]
    }]
  })
}

resource "aws_scheduler_schedule" "sweep" {
  name                         = "${var.app_name}-sweep-${var.environment}"
  description                  = "Delete expired sites (14-day lifetime) and expired OAuth records"
  schedule_expression          = var.sweep_schedule_expression
  schedule_expression_timezone = var.sweep_schedule_timezone

  flexible_time_window {
    mode = "OFF"
  }

  target {
    # The published `live` alias. If Scheduler rejects an alias ARN on first
    # apply, switch this to module.sweep.function_arn.
    arn      = module.sweep.qualified_arn
    role_arn = aws_iam_role.scheduler.arn

    retry_policy {
      maximum_retry_attempts = 2
    }
  }
}
