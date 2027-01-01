variable "app_name" {
  description = "Application name"
  type        = string
  default     = "sites"
}

variable "environment" {
  description = "Environment name"
  type        = string
  default     = "prod"
}

variable "region" {
  description = "Workload deployment region (sites infrastructure runs in us-east-1)"
  type        = string
  default     = "us-east-1"

  validation {
    condition     = var.region == "us-east-1"
    error_message = "The sites stack is designed for us-east-1 (CloudFront certificate region)."
  }
}

variable "workload_account_id" {
  description = "Tenant workload account that owns this app (joe_workload)"
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.workload_account_id))
    error_message = "Supply the 12-digit workload account ID."
  }
}

variable "platform_account_id" {
  description = "Platform account that holds the heywegner.com parent zone and the per-tenant DNS role"
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.platform_account_id))
    error_message = "Supply the 12-digit platform account ID."
  }
}

variable "parent_domain" {
  description = "Platform-owned Route 53 parent domain"
  type        = string
  default     = "heywegner.com"

  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.parent_domain))
    error_message = "Supply the parent domain (for example heywegner.com)."
  }
}

variable "site_label" {
  description = "Single label claimed under the parent domain for this service"
  type        = string
  default     = "sites"

  validation {
    condition = (
      can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.site_label)) &&
      !contains(["www", "api", "admin", "mail", "mcp"], var.site_label)
    )
    error_message = "site_label must be a single lowercase DNS label and not a reserved platform name."
  }
}

variable "parent_zone_id" {
  description = "Hosted zone ID of the parent domain in the platform account (output of family-paas terraform/domains)"
  type        = string

  validation {
    condition     = can(regex("^Z[A-Z0-9]{1,31}$", var.parent_zone_id))
    error_message = "Supply the parent hosted zone ID."
  }
}

variable "parent_dns_role_arn" {
  description = "Cross-account role in the platform account that allows NS delegations under the parent domain (family-paas-joe-dns)"
  type        = string

  validation {
    condition     = can(regex("^arn:aws:iam::[0-9]{12}:role/family-paas-[a-z0-9-]+-dns$", var.parent_dns_role_arn))
    error_message = "Supply the per-tenant family-paas-<tenant>-dns role ARN."
  }
}

variable "allowed_subjects" {
  description = "OAuth subjects (the operator) allowed to authorize access to the control plane"
  type        = list(string)

  validation {
    condition     = length(var.allowed_subjects) > 0 && alltrue([for s in var.allowed_subjects : length(s) > 0 && length(s) <= 128])
    error_message = "Provide at least one explicit subject."
  }
}

variable "allowed_redirects" {
  description = "Optional strict allow-list of OAuth redirect URIs. Empty (the default) accepts any HTTPS or HTTP loopback redirect URI."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for uri in var.allowed_redirects :
      can(regex("^https://[^\\s]+$", uri)) || can(regex("^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]+)?(/[^\\s#]*)?$", uri))
    ])
    error_message = "Redirect URIs must be HTTPS URLs or HTTP loopback addresses (127.0.0.1, localhost or [::1])."
  }
}

variable "allowed_origins" {
  description = "Browser Origins allowed to call /mcp (and the CORS allowlist on the API)"
  type        = list(string)
  default     = ["https://chatgpt.com"]

  validation {
    condition     = length(var.allowed_origins) > 0 && alltrue([for o in var.allowed_origins : can(regex("^https://[^/\\s]+$", o))])
    error_message = "Use explicit HTTPS origins; no wildcards or paths."
  }
}

variable "oauth_password_hash" {
  description = "scrypt hash of the operator login password. Generate with: npx tsx -e 'import(\"./src/oauth.js\").then(m => console.log(m.hashPassword(\"password\")))'"
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^scrypt\\$[A-Za-z0-9_-]{16,64}\\$[A-Za-z0-9_-]{32,128}$", var.oauth_password_hash))
    error_message = "Supply a scrypt$<salt>$<hash> value produced by hashPassword()."
  }
}

variable "throttling_rate_limit" {
  description = "Steady-state requests per second for the API's $default stage (also throttles gate attempts)"
  type        = number
  default     = 5
}

variable "throttling_burst_limit" {
  description = "Burst request limit for the API's $default stage"
  type        = number
  default     = 10
}

variable "sweep_schedule_expression" {
  description = "EventBridge Scheduler cron for the expiry sweep"
  type        = string
  default     = "cron(17 4 * * ? *)"
}

variable "sweep_schedule_timezone" {
  description = "Timezone for the sweep schedule"
  type        = string
  default     = "America/Chicago"
}

variable "lambda_deploy_bucket" {
  description = "Existing family-paas Lambda deployment bucket; empty uses lambda-deployments-<workload account>"
  type        = string
  default     = ""
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention for the site lambdas"
  type        = number
  default     = 7
}

variable "gate_throttling_rate_limit" {
  description = "Steady-state requests per second for the gate API's $default stage (separate from the control plane). 2 rps leaves room for a form GET + POST plus a retry while keeping brute force hopeless against 8+ character codes."
  type        = number
  default     = 2
}

variable "gate_throttling_burst_limit" {
  description = "Burst request limit for the gate API's $default stage"
  type        = number
  default     = 5
}
