resource "aws_cloudwatch_log_group" "app" {
  name              = "/aws/eks/${local.name}/application"
  retention_in_days = var.log_retention_days
}

module "cloudwatch_observability_irsa" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
  version = "~> 5.47"

  role_name = "${local.name}-cw-observability"

  role_policy_arns = {
    cloudwatch = "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
  }

  oidc_providers = {
    main = {
      provider_arn               = module.eks.oidc_provider_arn
      namespace_service_accounts = ["amazon-cloudwatch:cloudwatch-agent"]
    }
  }
}

resource "aws_eks_addon" "cloudwatch_observability" {
  cluster_name                = module.eks.cluster_name
  addon_name                  = "amazon-cloudwatch-observability"
  service_account_role_arn    = module.cloudwatch_observability_irsa.iam_role_arn
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"

  depends_on = [module.eks]
}

resource "aws_sns_topic" "alarms" {
  name = "${local.name}-alarms"
}

resource "aws_sns_topic_subscription" "alarm_email" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# Alarms

resource "aws_cloudwatch_metric_alarm" "pod_restarts" {
  alarm_name          = "${local.name}-pod-restarts"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  threshold           = 3
  treat_missing_data  = "notBreaching"
  alarm_description   = "ToolBridge pods are restarting repeatedly, which usually means a crash loop or a failing liveness probe."
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  metric_name = "pod_number_of_container_restarts"
  namespace   = "ContainerInsights"
  period      = 300
  statistic   = "Sum"

  dimensions = {
    ClusterName = module.eks.cluster_name
    Namespace   = "toolbridge"
  }
}

resource "aws_cloudwatch_metric_alarm" "node_cpu" {
  alarm_name          = "${local.name}-node-cpu-high"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  threshold           = 80
  treat_missing_data  = "notBreaching"
  alarm_description   = "Sustained node CPU above 80 percent; the HPA should have scaled out already."
  alarm_actions       = [aws_sns_topic.alarms.arn]

  metric_name = "node_cpu_utilization"
  namespace   = "ContainerInsights"
  period      = 300
  statistic   = "Average"

  dimensions = {
    ClusterName = module.eks.cluster_name
  }
}

resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  alarm_name          = "${local.name}-alb-5xx"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  threshold           = 5
  treat_missing_data  = "notBreaching"
  alarm_description   = "The load balancer is returning 5xx responses from the target group."
  alarm_actions       = [aws_sns_topic.alarms.arn]

  metric_name = "HTTPCode_Target_5XX_Count"
  namespace   = "AWS/ApplicationELB"
  period      = 300
  statistic   = "Sum"
  # No dimensions: the ALB is created later by the Ingress
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.name

  dashboard_body = jsonencode({
    widgets = [
      {
        type = "metric", x = 0, y = 0, width = 12, height = 6
        properties = {
          title  = "Request count and 5xx"
          region = var.region
          view   = "timeSeries"
          metrics = [
            ["AWS/ApplicationELB", "RequestCount"],
            [".", "HTTPCode_Target_5XX_Count"]
          ]
          period = 300
        }
      },
      {
        type = "metric", x = 12, y = 0, width = 12, height = 6
        properties = {
          title  = "Target response time (p50/p99)"
          region = var.region
          view   = "timeSeries"
          metrics = [
            ["AWS/ApplicationELB", "TargetResponseTime", { stat = "p50" }],
            ["...", { stat = "p99" }]
          ]
          period = 300
        }
      },
      {
        type = "metric", x = 0, y = 6, width = 12, height = 6
        properties = {
          title  = "Pod CPU and memory utilisation"
          region = var.region
          view   = "timeSeries"
          metrics = [
            ["ContainerInsights", "pod_cpu_utilization", "ClusterName", local.name, "Namespace", "toolbridge"],
            [".", "pod_memory_utilization", ".", ".", ".", "."]
          ]
          period = 300
        }
      },
      {
        type = "metric", x = 12, y = 6, width = 12, height = 6
        properties = {
          title  = "Running pods and container restarts"
          region = var.region
          view   = "timeSeries"
          metrics = [
            ["ContainerInsights", "service_number_of_running_pods", "ClusterName", local.name, "Namespace", "toolbridge"],
            [".", "pod_number_of_container_restarts", ".", ".", ".", "."]
          ]
          period = 300
        }
      }
    ]
  })
}
