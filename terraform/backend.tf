terraform {
  required_version = ">= 1.10.0"

  backend "s3" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.workload_account_id]
}

# CloudFront certificates must live in us-east-1.
provider "aws" {
  alias               = "us_east_1"
  region              = "us-east-1"
  allowed_account_ids = [var.workload_account_id]
}

# Writes the NS delegation for the sites namespace into the platform-owned
# heywegner.com zone (family-paas tenant-namespace model, issue #2 / PR #3).
# Assumed by the operator only; the MCP role never gets this permission.
provider "aws" {
  alias  = "parent_dns"
  region = var.region

  assume_role {
    role_arn     = var.parent_dns_role_arn
    session_name = "family-paas-sites-delegation"
  }

  allowed_account_ids = [var.platform_account_id]
}
