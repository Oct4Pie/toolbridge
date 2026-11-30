
variable "image_tag" {
  description = "Container image tag to deploy. CI sets this to the commit SHA."
  type        = string
  default     = "latest"
}

resource "kubernetes_namespace" "app" {
  metadata {
    name = "toolbridge"
    labels = {
      "app.kubernetes.io/name" = "toolbridge"
    }
  }
}

resource "kubernetes_secret" "backend" {
  metadata {
    name      = "toolbridge-backend"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  data = {
    BACKEND_LLM_API_KEY = var.backend_llm_api_key
    TOOLBRIDGE_API_KEYS = join(",", var.proxy_api_keys)
  }

  type = "Opaque"
}

resource "kubernetes_config_map" "app" {
  metadata {
    name      = "toolbridge-config"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  data = {
    PROXY_PORT = "3100"
    NODE_ENV   = "production"
    DEBUG_MODE = "false"
  }
}

resource "kubernetes_deployment" "app" {
  metadata {
    name      = "toolbridge"
    namespace = kubernetes_namespace.app.metadata[0].name
    labels    = { "app.kubernetes.io/name" = "toolbridge" }
  }

  spec {
    replicas = var.app_replicas

    selector {
      match_labels = { "app.kubernetes.io/name" = "toolbridge" }
    }

    strategy {
      type = "RollingUpdate"
      rolling_update {
        max_surge       = 1
        max_unavailable = 0 # never drop below the current replica count during a rollout
      }
    }

    template {
      metadata {
        labels = { "app.kubernetes.io/name" = "toolbridge" }
      }

      spec {
        topology_spread_constraint {
          max_skew           = 1
          topology_key       = "kubernetes.io/hostname"
          when_unsatisfiable = "ScheduleAnyway"
          label_selector {
            match_labels = { "app.kubernetes.io/name" = "toolbridge" }
          }
        }

        security_context {
          run_as_non_root = true
          run_as_user     = 1000
          fs_group        = 1000
          seccomp_profile { type = "RuntimeDefault" }
        }

        container {
          name  = "toolbridge"
          image = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"

          port {
            name           = "http"
            container_port = 3100
          }

          env_from {
            config_map_ref { name = kubernetes_config_map.app.metadata[0].name }
          }
          env_from {
            secret_ref { name = kubernetes_secret.backend.metadata[0].name }
          }

          resources {
            requests = { cpu = "100m", memory = "192Mi" }
            limits   = { cpu = "500m", memory = "192Mi" }
          }

          liveness_probe {
            http_get {
              path = "/healthz"
              port = "http"
            }
            initial_delay_seconds = 10
            period_seconds        = 15
            timeout_seconds       = 3
            failure_threshold     = 3
          }

          readiness_probe {
            http_get {
              path = "/readyz"
              port = "http"
            }
            initial_delay_seconds = 3
            period_seconds        = 5
            timeout_seconds       = 3
            failure_threshold     = 2
          }

          startup_probe {
            http_get {
              path = "/healthz"
              port = "http"
            }
            period_seconds    = 3
            failure_threshold = 20
          }

          security_context {
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities { drop = ["ALL"] }
          }

          volume_mount {
            name       = "tmp"
            mount_path = "/tmp"
          }
        }

        volume {
          name = "tmp"
          empty_dir {}
        }
      }
    }
  }

  # Image is rolled forward with kubectl set image
  lifecycle {
    ignore_changes = [spec[0].template[0].spec[0].container[0].image]
  }

  depends_on = [module.eks]
}

resource "kubernetes_service" "app" {
  metadata {
    name      = "toolbridge"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    selector = { "app.kubernetes.io/name" = "toolbridge" }
    port {
      name        = "http"
      port        = 80
      target_port = "http"
    }
    type = "ClusterIP"
  }
}

resource "kubernetes_ingress_v1" "app" {
  metadata {
    name      = "toolbridge"
    namespace = kubernetes_namespace.app.metadata[0].name

    annotations = merge(
      {
        "alb.ingress.kubernetes.io/scheme"           = "internet-facing"
        "alb.ingress.kubernetes.io/target-type"      = "ip"
        "alb.ingress.kubernetes.io/healthcheck-path" = "/healthz"
        # Long idle timeout for streaming responses
        "alb.ingress.kubernetes.io/load-balancer-attributes" = "idle_timeout.timeout_seconds=600"
      },
      # HTTPS with redirect when a certificate is set
      var.acm_certificate_arn == "" ? {
        "alb.ingress.kubernetes.io/listen-ports" = jsonencode([{ HTTP = 80 }])
        } : {
        "alb.ingress.kubernetes.io/listen-ports"    = jsonencode([{ HTTP = 80 }, { HTTPS = 443 }])
        "alb.ingress.kubernetes.io/certificate-arn" = var.acm_certificate_arn
        "alb.ingress.kubernetes.io/ssl-redirect"    = "443"
        "alb.ingress.kubernetes.io/ssl-policy"      = "ELBSecurityPolicy-TLS13-1-2-2021-06"
      },
    )
  }

  spec {
    ingress_class_name = "alb"

    rule {
      http {
        path {
          path      = "/"
          path_type = "Prefix"
          backend {
            service {
              name = kubernetes_service.app.metadata[0].name
              port { number = 80 }
            }
          }
        }
      }
    }
  }

  depends_on = [helm_release.alb_controller]
}

resource "kubernetes_horizontal_pod_autoscaler_v2" "app" {
  metadata {
    name      = "toolbridge"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    min_replicas = var.app_replicas
    max_replicas = 10

    scale_target_ref {
      api_version = "apps/v1"
      kind        = "Deployment"
      name        = kubernetes_deployment.app.metadata[0].name
    }

    metric {
      type = "Resource"
      resource {
        name = "cpu"
        target {
          type                = "Utilization"
          average_utilization = 70
        }
      }
    }

    behavior {
      scale_down {
        stabilization_window_seconds = 300
        policy {
          type           = "Percent"
          value          = 50
          period_seconds = 60
        }
      }
    }
  }
}

resource "kubernetes_pod_disruption_budget_v1" "app" {
  metadata {
    name      = "toolbridge"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    min_available = 1
    selector {
      match_labels = { "app.kubernetes.io/name" = "toolbridge" }
    }
  }
}
