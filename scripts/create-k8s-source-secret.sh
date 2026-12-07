#!/usr/bin/env bash
set -euo pipefail

SOURCE_NAMESPACE="${SOURCE_NAMESPACE:-external-secrets}"
SOURCE_SECRET_NAME="${SOURCE_SECRET_NAME:-egaop-source-secrets}"
TARGET_NAMESPACE="${TARGET_NAMESPACE:-egaop}"

required_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "Missing required environment variable: $name" >&2
    exit 1
  fi
}

required_env EGAOP_MASTER_ENCRYPTION_KEY
required_env JWT_SECRET
required_env POSTGRES_PASSWORD
required_env REDIS_PASSWORD
required_env OPENAI_API_KEY
required_env GRAFANA_PASSWORD
required_env INTERNAL_SERVICE_TOKEN
required_env DATABASE_URL

kubectl get namespace "$SOURCE_NAMESPACE" >/dev/null 2>&1 ||
  kubectl create namespace "$SOURCE_NAMESPACE"

kubectl -n "$SOURCE_NAMESPACE" create secret generic "$SOURCE_SECRET_NAME" \
  --from-literal=encryption-key="$EGAOP_MASTER_ENCRYPTION_KEY" \
  --from-literal=jwt-secret="$JWT_SECRET" \
  --from-literal=database-url="$DATABASE_URL" \
  --from-literal=postgres-password="$POSTGRES_PASSWORD" \
  --from-literal=redis-password="$REDIS_PASSWORD" \
  --from-literal=openai-api-key="$OPENAI_API_KEY" \
  --from-literal=grafana-password="$GRAFANA_PASSWORD" \
  --from-literal=internal-service-token="$INTERNAL_SERVICE_TOKEN" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl -n "$TARGET_NAMESPACE" get namespace >/dev/null 2>&1 ||
  kubectl create namespace "$TARGET_NAMESPACE"

echo "Source secret '$SOURCE_NAMESPACE/$SOURCE_SECRET_NAME' is ready."
