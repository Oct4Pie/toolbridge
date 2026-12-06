variable "name" {
  description = "Name prefix for this dedicated gateway stack"
  type        = string
  default     = "toolbridge-gateway"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name))
    error_message = "Use 3–31 lowercase ASCII letters, digits and hyphens."
  }
}

variable "region" {
  description = "AWS region"
  type        = string
  default     = "us-east-1"
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z0-9]+)+-[0-9]+$", var.region))
    error_message = "Provide an AWS region code such as us-east-1."
  }
}

variable "domain" {
  description = "Public DNS hostname for Caddy TLS, with an A record pointed to the stack output"
  type        = string
  validation {
    condition     = can(regex("^([a-zA-Z0-9][a-zA-Z0-9-]*\\.)+[a-zA-Z]{2,}$", var.domain))
    error_message = "Provide a DNS hostname without a port or scheme."
  }
}

variable "gateway_image" {
  description = "Pullable ARM64 image by digest, or an image preloaded into the chosen AMI"
  type        = string
  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$", var.gateway_image))
    error_message = "Provide an OCI image pinned by its SHA-256 digest."
  }
}

variable "secret_parameter_name" {
  description = "Existing SSM SecureString containing the gateway and Postgres runtime env file"
  type        = string
  validation {
    condition     = can(regex("^/[a-zA-Z0-9/_-]+$", var.secret_parameter_name))
    error_message = "Provide an absolute SSM parameter path."
  }
}

variable "ami_id" {
  description = "Optional explicit Amazon Linux 2023 ARM64 AMI ID"
  type        = string
  default     = null
  validation {
    condition     = var.ami_id == null || can(regex("^ami-[0-9a-f]+$", var.ami_id))
    error_message = "Use an AMI ID such as ami-0123456789abcdef0."
  }
}

variable "instance_type" {
  description = "Graviton EC2 instance type"
  type        = string
  default     = "t4g.small"
}
