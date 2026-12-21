data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

data "aws_ssm_parameter" "ami" {
  count = var.ami_id == null ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_vpc" "gateway" {
  cidr_block           = "10.67.0.0/24"
  enable_dns_support   = true
  enable_dns_hostnames = true
}

resource "aws_subnet" "gateway" {
  vpc_id     = aws_vpc.gateway.id
  cidr_block = "10.67.0.0/27"
}

resource "aws_internet_gateway" "gateway" {
  vpc_id = aws_vpc.gateway.id
}

resource "aws_route_table" "gateway" {
  vpc_id = aws_vpc.gateway.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.gateway.id
  }
}

resource "aws_route_table_association" "gateway" {
  subnet_id      = aws_subnet.gateway.id
  route_table_id = aws_route_table.gateway.id
}

resource "aws_security_group" "gateway" {
  name_prefix = "${var.name}-"
  description = "Public HTTP and HTTPS to Caddy. Administration through SSM."
  vpc_id      = aws_vpc.gateway.id

  dynamic "ingress" {
    for_each = { http = 80, https = 443 }
    content {
      description = ingress.key
      from_port   = ingress.value
      to_port     = ingress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }

  egress {
    description = "Provider HTTPS, AWS APIs, registries and package repositories"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_dynamodb_table" "usage" {
  name         = "${var.name}-usage"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }
}

resource "aws_iam_role" "gateway" {
  name_prefix = "${var.name}-"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.gateway.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

locals {
  registry      = split("/", var.gateway_image)[0]
  uses_ecr      = can(regex("^[0-9]+\\.dkr\\.ecr\\.", local.registry))
  image_path    = split("/", split("@", var.gateway_image)[0])
  ecr_repo_name = split(":", join("/", slice(local.image_path, 1, length(local.image_path))))[0]
  ecr_account   = split(".", local.registry)[0]
  ecr_region    = try(split(".", local.registry)[3], var.region)
}

resource "aws_iam_role_policy" "runtime" {
  role = aws_iam_role.gateway.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Effect   = "Allow"
        Action   = ["dynamodb:DescribeTable", "dynamodb:PutItem", "dynamodb:Query"]
        Resource = aws_dynamodb_table.usage.arn
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${var.secret_parameter_name}"
      }
      ], local.uses_ecr ? [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = "arn:${data.aws_partition.current.partition}:ecr:${local.ecr_region}:${local.ecr_account}:repository/${local.ecr_repo_name}"
      }
    ] : [])
  })
}

resource "aws_iam_instance_profile" "gateway" {
  name_prefix = "${var.name}-"
  role        = aws_iam_role.gateway.name
}

resource "aws_instance" "gateway" {
  ami                         = var.ami_id != null ? var.ami_id : data.aws_ssm_parameter.ami[0].value
  instance_type               = var.instance_type
  subnet_id                   = aws_subnet.gateway.id
  associate_public_ip_address = true
  vpc_security_group_ids      = [aws_security_group.gateway.id]
  iam_instance_profile        = aws_iam_instance_profile.gateway.name
  user_data_replace_on_change = true

  # A fixed CPU baseline avoids surprise surplus-credit charges.
  credit_specification {
    cpu_credits = "standard"
  }

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_size           = 20
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = true
  }

  user_data = templatefile("${path.module}/cloud-init.tftpl", {
    compose = indent(6, file("${path.module}/stack.compose.yml"))
    caddy   = indent(6, templatefile("${path.module}/Caddyfile.tftpl", { domain = var.domain }))
    env = indent(6, join("\n", [
      "GATEWAY_IMAGE=${var.gateway_image}",
      "GATEWAY_USAGE_TABLE=${aws_dynamodb_table.usage.name}",
      "AWS_REGION=${var.region}",
      "SSM_PARAMETER=${var.secret_parameter_name}",
      "ECR_REGISTRY=${local.uses_ecr ? local.registry : ""}",
      "ECR_REGION=${local.ecr_region}",
    ]))
  })

  depends_on = [
    aws_route_table_association.gateway,
    aws_iam_role_policy.runtime,
    aws_iam_role_policy_attachment.ssm,
  ]
}

resource "aws_eip" "gateway" {
  domain   = "vpc"
  instance = aws_instance.gateway.id
}
