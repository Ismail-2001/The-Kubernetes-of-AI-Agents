#!/usr/bin/env bash
set -euo pipefail

ENVIRONMENT="${1:-}"
RELEASE="${RELEASE:-egaop}"
NAMESPACE="${NAMESPACE:-egaop}"
IMAGE_TAG="${IMAGE_TAG:-}"
IMAGE_REGISTRY="${IMAGE_REGISTRY:-ghcr.io}"
IMAGE_NAMESPACE="${IMAGE_NAMESPACE:-}"

if [[ -z "$ENVIRONMENT" || -z "$IMAGE_TAG" || -z "$IMAGE_NAMESPACE" ]]; then
  echo "Usage: scripts/deploy-kubernetes.sh <staging|production>" >&2
  echo "Required environment: IMAGE_TAG, IMAGE_NAMESPACE" >&2
  exit 2
fi

if [[ "$ENVIRONMENT" != "staging" && "$ENVIRONMENT" != "production" ]]; then
  echo "Environment must be staging or production" >&2
  exit 2
fi

VALUES_FILE="charts/e-gaop/values-${ENVIRONMENT}.yaml"
if [[ ! -f "$VALUES_FILE" ]]; then
  echo "Missing Helm values file: $VALUES_FILE" >&2
  exit 2
fi

command -v helm >/dev/null || { echo "helm is required" >&2; exit 2; }
command -v kubectl >/dev/null || { echo "kubectl is required" >&2; exit 2; }

kubectl config current-context >/dev/null
kubectl get namespace "$NAMESPACE" >/dev/null 2>&1 ||
  kubectl create namespace "$NAMESPACE"

declare -a image_overrides=(
  "api-server"
  "secret-store"
  "workflow-engine"
  "llm-router"
  "tool-proxy"
  "sandbox-runtime"
  "memory-plane"
  "observability-plane"
  "policy-plane"
  "admin-console"
)

helm_args=(
  upgrade --install "$RELEASE" charts/e-gaop
  --namespace "$NAMESPACE"
  --create-namespace
  --values charts/e-gaop/values.yaml
  --values "$VALUES_FILE"
  --wait
  --atomic
  --timeout 15m
)

for service in "${image_overrides[@]}"; do
  helm_args+=(
    "--set" "${service}.image=${IMAGE_REGISTRY}/${IMAGE_NAMESPACE}/${service}"
    "--set" "${service}.tag=${IMAGE_TAG}"
  )
done

echo "Deploying $RELEASE to $NAMESPACE with image tag $IMAGE_TAG"
helm "${helm_args[@]}"

kubectl rollout status -n "$NAMESPACE" \
  deploy/"$RELEASE"-api-server \
  deploy/"$RELEASE"-llm-router \
  deploy/"$RELEASE"-workflow-engine \
  --timeout=10m
