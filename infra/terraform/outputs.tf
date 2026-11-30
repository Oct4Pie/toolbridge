output "cluster_name" {
  description = "EKS cluster name."
  value       = module.eks.cluster_name
}

output "region" {
  description = "AWS region the stack is deployed in."
  value       = var.region
}

output "ecr_repository_url" {
  description = "Push target for the container image."
  value       = aws_ecr_repository.app.repository_url
}

output "kubeconfig_command" {
  description = "Run this to point kubectl at the new cluster."
  value       = "aws eks update-kubeconfig --region ${var.region} --name ${module.eks.cluster_name}"
}

output "service_url" {
  description = "Public URL of the proxy. Empty until the ALB finishes provisioning (about two minutes after apply)."
  value = try(
    "${var.acm_certificate_arn == "" ? "http" : "https"}://${kubernetes_ingress_v1.app.status[0].load_balancer[0].ingress[0].hostname}",
    "pending - re-run 'terraform refresh' or 'kubectl -n toolbridge get ingress' in ~2 minutes"
  )
}

output "dashboard_url" {
  description = "CloudWatch dashboard."
  value       = "https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#dashboards:name=${aws_cloudwatch_dashboard.main.dashboard_name}"
}

locals {
  # Rough USD/month, excluding data transfer
  cost_eks_control_plane = 73
  cost_worker_nodes      = var.node_capacity_type == "SPOT" ? 5 * var.node_min_size : 15 * var.node_min_size
  cost_load_balancer     = 17
  cost_nat_gateway       = var.enable_nat_gateway ? 33 : 0
  cost_ebs_and_logs      = 5
}

output "estimated_monthly_cost_usd" {
  description = "Rough steady-state cost. Excludes data transfer and per-request charges; verify against the AWS pricing calculator before relying on it."
  value = {
    eks_control_plane = local.cost_eks_control_plane
    worker_nodes      = local.cost_worker_nodes
    load_balancer     = local.cost_load_balancer
    nat_gateway       = local.cost_nat_gateway
    ebs_and_logs      = local.cost_ebs_and_logs
    total = (
      local.cost_eks_control_plane +
      local.cost_worker_nodes +
      local.cost_load_balancer +
      local.cost_nat_gateway +
      local.cost_ebs_and_logs
    )
  }
}
