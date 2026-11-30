variable "project" {
  description = "Short project slug used to name every resource."
  type        = string
  default     = "toolbridge"
}

variable "environment" {
  description = "Deployment environment name."
  type        = string
  default     = "prod"
}

variable "region" {
  description = "AWS region. Matches the operator's configured CLI default so the console and the CLI agree."
  type        = string
  default     = "us-east-1"
}

variable "cluster_version" {
  description = "EKS control-plane Kubernetes version."
  type        = string
  default     = "1.34"
}

variable "vpc_cidr" {
  description = "CIDR block for the VPC."
  type        = string
  default     = "10.40.0.0/16"
}

variable "az_count" {
  description = "Number of availability zones. EKS and the ALB both require at least two."
  type        = number
  default     = 2

  validation {
    condition     = var.az_count >= 2
    error_message = "EKS control plane and the Application Load Balancer both require subnets in at least two availability zones."
  }
}

variable "enable_nat_gateway" {
  description = <<-EOT
    Place worker nodes in private subnets behind a NAT gateway.

    Defaults to false. A managed NAT gateway costs roughly USD 33/month plus data
    processing, which is the single largest line item in this stack and buys little for a
    public-facing stateless proxy whose nodes accept traffic only from the ALB security
    group. Set to true for a production posture where nodes must not hold public IPs.
  EOT
  type        = bool
  default     = false
}

variable "node_instance_types" {
  description = "Instance types offered to the managed node group. Multiple types improve spot capacity availability."
  type        = list(string)
  default     = ["t3.small", "t3a.small", "t2.small"]
}

variable "node_capacity_type" {
  description = "SPOT or ON_DEMAND. Spot is roughly 70 percent cheaper and acceptable here because the workload is stateless and replicated."
  type        = string
  default     = "SPOT"

  validation {
    condition     = contains(["SPOT", "ON_DEMAND"], var.node_capacity_type)
    error_message = "node_capacity_type must be SPOT or ON_DEMAND."
  }
}

variable "node_min_size" {
  description = "Minimum worker nodes. Two keeps a pod available through a single spot reclamation."
  type        = number
  default     = 2
}

variable "node_max_size" {
  description = "Maximum worker nodes."
  type        = number
  default     = 4
}

variable "app_replicas" {
  description = "Baseline ToolBridge replica count before the HPA scales it."
  type        = number
  default     = 2
}

variable "log_retention_days" {
  description = "CloudWatch log retention. Short by default to keep cost near zero."
  type        = number
  default     = 14
}

variable "alarm_email" {
  description = "Optional email subscribed to the SNS alarm topic. Leave empty to skip notification wiring."
  type        = string
  default     = ""
}

variable "backend_llm_api_key" {
  description = <<-EOT
    Backend LLM API key injected into the workload as a Kubernetes Secret.

    Supply via TF_VAR_backend_llm_api_key or a tfvars file that is never committed. Marked
    sensitive so it is redacted from plan and apply output, but note that it is still stored
    in Terraform state - use encrypted remote state.
  EOT
  type        = string
  sensitive   = true
  default     = ""
}

variable "proxy_api_keys" {
  description = <<-EOT
    Client API keys accepted by ToolBridge (sent as `Authorization: Bearer <key>` or
    `x-api-key`). Required: the service is internet-facing and spends backend_llm_api_key on
    every request. Generate with `openssl rand -hex 32`. Stored in Terraform state, like
    backend_llm_api_key.
  EOT
  type        = list(string)
  sensitive   = true

  validation {
    condition     = length(var.proxy_api_keys) > 0 && alltrue([for k in var.proxy_api_keys : length(k) >= 16 && !strcontains(k, ",")])
    error_message = "Provide at least one proxy API key; each must be at least 16 characters and contain no commas."
  }
}

variable "acm_certificate_arn" {
  description = "ACM certificate ARN for the ALB. When set, the ingress serves HTTPS on 443 and redirects HTTP. Leave empty for HTTP only."
  type        = string
  default     = ""
}
