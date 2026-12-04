data "google_project" "current" {
  project_id = var.project_id
}

locals {
  prefix         = "${lower(var.project_name)}-${lower(var.environment)}"
  stable_api_url = "https://${local.prefix}-api-${data.google_project.current.number}.${var.region}.run.app"
  stable_web_url = "https://${local.prefix}-web-${data.google_project.current.number}.${var.region}.run.app"
}

# 1. FastAPI + LangGraph AI Service
resource "google_cloud_run_v2_service" "ai_service" {
  name                = "${lower(var.project_name)}-${lower(var.environment)}-ai-service"
  location            = var.region
  project             = var.project_id
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  template {
    service_account = var.backend_sa_email

    scaling {
      min_instance_count = var.ai_min_instances
      max_instance_count = var.ai_max_instances
    }

    vpc_access {
      connector = var.vpc_connector_id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = var.ai_service_image

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      ports {
        container_port = 8000
      }

      env {
        name  = "ENVIRONMENT"
        value = var.environment
      }
      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "GCP_REGION"
        value = var.region
      }
      env {
        name  = "GEMINI_MODEL"
        value = var.gemini_model
      }
      env {
        name  = "GEMINI_FLASH_MODEL"
        value = var.gemini_flash_model
      }
      env {
        name  = "GEMINI_PRO_MODEL"
        value = var.gemini_pro_model
      }
      env {
        name  = "GEMINI_EMBEDDING_MODEL"
        value = var.gemini_embedding_model
      }

      # Secrets from Secret Manager
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["database_url"]
            version = "latest"
          }
        }
      }
      env {
        name = "AI_SERVICE_API_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["ai_service_api_key"]
            version = "latest"
          }
        }
      }
      env {
        name  = "DOTNET_API_BASE_URL"
        value = local.stable_api_url
      }
      env {
        name = "DOTNET_API_INTERNAL_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["ai_service_internal_key"]
            version = "latest"
          }
        }
      }
    }
  }
}

# 2. Express API service
resource "google_cloud_run_v2_service" "api" {
  name                = "${lower(var.project_name)}-${lower(var.environment)}-api"
  location            = var.region
  project             = var.project_id
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      traffic,
      client,
      client_version,
    ]
  }

  template {
    service_account = var.backend_sa_email
    timeout         = "300s"

    scaling {
      min_instance_count = var.api_min_instances
      max_instance_count = var.api_max_instances
    }

    vpc_access {
      connector = var.vpc_connector_id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = var.api_image

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      ports {
        container_port = 8080
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "REDIS_URL"
        value = var.redis_url
      }
      env {
        name  = "CORS_ALLOWED_ORIGINS"
        value = join(",", concat([local.stable_web_url], var.api_cors_origins))
      }
      env {
        name  = "TRUST_PROXY_HOPS"
        value = "1"
      }
      env {
        name  = "AiService__BaseUrl"
        value = google_cloud_run_v2_service.ai_service.uri
      }
      env {
        name  = "Storage__Provider"
        value = "GoogleCloudStorage"
      }
      env {
        name  = "Storage__Gcp__BucketName"
        value = var.resume_bucket_name
      }
      env {
        name  = "GoogleCalendar__Enabled"
        value = "true"
      }
      env {
        name  = "Resend__Enabled"
        value = "true"
      }
      env {
        name  = "Clerk__Authority"
        value = var.clerk_issuer
      }

      # Secrets from Secret Manager
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["database_url"]
            version = "latest"
          }
        }
      }
      env {
        name = "CLERK_SECRET_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["clerk_secret_key"]
            version = "latest"
          }
        }
      }
      env {
        name = "AI_SERVICE_INTERNAL_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["ai_service_internal_key"]
            version = "latest"
          }
        }
      }
      env {
        name = "AiService__ApiKey"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["ai_service_api_key"]
            version = "latest"
          }
        }
      }
      env {
        name = "RESEND_API_KEY"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["resend_api_key"]
            version = "latest"
          }
        }
      }
      env {
        name = "Clerk__WebhookSecret"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["clerk_webhook_signing_secret"]
            version = "latest"
          }
        }
      }
      env {
        name = "GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON"
        value_source {
          secret_key_ref {
            secret  = var.secret_names["google_calendar_credentials_json"]
            version = "latest"
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_job" "api_migrate" {
  name                = "${local.prefix}-api-migrate"
  location            = var.region
  project             = var.project_id
  deletion_protection = false

  lifecycle {
    ignore_changes = [template[0].template[0].containers[0].image, client, client_version]
  }

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account = var.backend_sa_email
      max_retries     = 0
      timeout         = "600s"

      vpc_access {
        connector = var.vpc_connector_id
        egress    = "PRIVATE_RANGES_ONLY"
      }

      containers {
        image = var.api_migration_image
        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = var.secret_names["database_url"]
              version = "latest"
            }
          }
        }
      }
    }
  }
}

# 3. React / Vite Web Client (Nginx)
resource "google_cloud_run_v2_service" "web" {
  name                = "${lower(var.project_name)}-${lower(var.environment)}-web"
  location            = var.region
  project             = var.project_id
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  template {
    service_account = var.frontend_sa_email

    scaling {
      min_instance_count = var.web_min_instances
      max_instance_count = var.web_max_instances
    }

    containers {
      image = var.web_image

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      ports {
        container_port = 80
      }

      env {
        name  = "VITE_API_BASE_URL"
        value = google_cloud_run_v2_service.api.uri
      }
      env {
        name  = "VITE_CLERK_PUBLISHABLE_KEY"
        value = var.clerk_publishable_key
      }
    }
  }
}

# Public Invocation IAM Policy Bindings
resource "google_cloud_run_v2_service_iam_member" "api_public" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.api.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service_iam_member" "ai_service_public" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.ai_service.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service_iam_member" "web_public" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.web.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}
