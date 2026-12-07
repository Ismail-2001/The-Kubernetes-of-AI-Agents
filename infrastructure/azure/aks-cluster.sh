#!/usr/bin/env bash
# ==============================================================================
# E-GAOP AKS Provisioner (Azure for Students, zero-LB design)
# ==============================================================================
# Usage:
#   bash infrastructure/azure/aks-cluster.sh
#
# What it does (idempotent — safe to re-run):
#   1. Pre-flight: az login, subscription, ContainerService provider registered
#   2. Resource group  egaop-rg  (eastus2)
#   3. AKS cluster     egaop-aks (Free control-plane tier, Spot D2as_v5 system
#      pool, node public IP — ~24 USD/month burn vs 100 credit)
#   4. kubectl credentials (+ az aks install-cli when kubectl missing)
#   5. NSG: idempotent allow rules for TCP 80/443 (hostNetwork ingress)
#   6. ingress-nginx (hostNetwork + ClusterIP service => no Azure LB = $0 LB)
#   7. Verify: ingress pod Ready + node-IP.nip.io hosts hint
#
# Cost guardrails (docs/AZURE-SETUP.md):
#   - Spot node: Azure may evict => VMSS replaces node => NEW public IP.
#     Runbook: update *.nip.io hosts entries after any eviction.
#   - Never switch service type to LoadBalancer (creates ~$18/mo Azure LB).
# ==============================================================================

set -euo pipefail

# --------------------------------------------------------------- color helpers
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

info()  { echo -e "${CYAN}[i]${NC} $*"; }
ok()    { echo -e "${GREEN}[✓]${NC} $*"; }
warn()  { echo -e "${YELLOW}[!]${NC} $*"; }
fail()  { echo -e "${RED}[✗]${NC} $*" >&2; exit 1; }

# ------------------------------------------------------------------- variables
REGION="${AZURE_REGION:-eastus2}"
RG="${EGAOP_RG:-egaop-rg}"
CLUSTER="${EGAOP_AKS:-egaop-aks}"
VM_SIZE="${EGAOP_VM_SIZE:-Standard_D2as_v5}"
INGRESS_NS="ingress-nginx"
INGRESS_CHART_VERSION="${INGRESS_CHART_VERSION:-4.11.3}"
INGRESS_APP_VERSION="${INGRESS_APP_VERSION:-v1.11.3}"

# ============================================================ 1. pre-flight
info "Pre-flight checks..."

command -v az >/dev/null 2>&1 || fail "Azure CLI not found — install: https://aka.ms/azure-cli"
az account show >/dev/null 2>&1 || fail "Not logged in — run: az login"
SUB_ID="$(az account show --query id -o tsv)"
SUB_NAME="$(az account show --query name -o tsv)"
ok "Subscription: ${SUB_NAME} (${SUB_ID})"

PROV_STATE="$(az provider show -n Microsoft.ContainerService --query registrationState -o tsv 2>/dev/null || echo unknown)"
if [ "$PROV_STATE" != "Registered" ]; then
  warn "Microsoft.ContainerService is '${PROV_STATE}' — registering (takes a few minutes)..."
  az provider register -n Microsoft.ContainerService --wait >/dev/null
  ok "Provider registered"
else
  ok "Provider Microsoft.ContainerService registered"
fi

command -v kubectl >/dev/null 2>&1 || {
  info "kubectl missing — installing via 'az aks install-cli'..."
  az aks install-cli
  ok "kubectl installed"
}

# ======================================================== 2. resource group
if az group show -n "$RG" >/dev/null 2>&1; then
  ok "Resource group ${RG} exists"
else
  az group create -n "$RG" -l "$REGION" --tags project=egaop purpose=student-credit >/dev/null
  ok "Resource group ${RG} created (${REGION})"
fi

# ================================================================ 3. AKS
if az aks show -g "$RG" -n "$CLUSTER" >/dev/null 2>&1; then
  ok "AKS ${CLUSTER} exists — skipping create"
else
  info "Creating AKS ${CLUSTER} (Free tier, Spot ${VM_SIZE} x1, node public IP)..."
  info "First create takes ~5-8 minutes."
  az aks create \
    --resource-group "$RG" \
    --name "$CLUSTER" \
    --location "$REGION" \
    --tier free \
    --node-count 1 \
    --node-vm-size "$VM_SIZE" \
    --enable-node-public-ip \
    --priority Spot \
    --eviction-policy Delete \
    --spot-max-price -1 \
    --generate-ssh-keys \
    --tags purpose=student-credit >/dev/null
  ok "AKS ${CLUSTER} created"
fi

az aks get-credentials -g "$RG" -n "$CLUSTER" --overwrite-existing >/dev/null 2>&1
ok "kubeconfig set to ${CLUSTER}"

NODE_IP="$(kubectl get no -l kubernetes.io/os=linux -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')"
[ -n "$NODE_IP" ] || fail "Could not read node IP — check: kubectl get no -o wide"
ok "Node public IP: ${NODE_IP}"

# ====================================================== 4. NSG 80/443 rules
MC_RG="$(az aks show -g "$RG" -n "$CLUSTER" --query nodeResourceGroup -o tsv)"
NSG_NAME="$(az network nsg list -g "$MC_RG" --query "[0].name" -o tsv)"
[ -n "$NSG_NAME" ] && [ "$NSG_NAME" != "null" ] || fail "No NSG found in ${MC_RG}"

ensure_rule() {
  local name="$1" port="$2" prio="$3"
  if az network nsg rule show -g "$MC_RG" --nsg-name "$NSG_NAME" -n "$name" >/dev/null 2>&1; then
    ok "NSG rule ${name} exists"
  else
    az network nsg rule create -g "$MC_RG" --nsg-name "$NSG_NAME" -n "$name" \
      --priority "$prio" --destination-port-ranges "$port" --protocol Tcp \
      --source-address-prefixes Internet --direction Inbound \
      --access Allow >/dev/null
    ok "NSG rule ${name} created (TCP ${port})"
  fi
}
ensure_rule "allow-egaop-http"  80  3000
ensure_rule "allow-egaop-https" 443 3001

# ======================================================== 5. ingress-nginx
if command -v helm >/dev/null 2>&1; then
  ok "helm present"
else
  info "helm missing — installing via official get-helm-3..."
  curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
  ok "helm installed"
fi

helm repo add ingress-nginx https://kubernetes.github.io/ingress-nginx >/dev/null 2>&1 || true
helm repo update ingress-nginx >/dev/null 2>&1 || helm repo update >/dev/null

if helm status ingress-nginx -n "$INGRESS_NS" >/dev/null 2>&1; then
  ok "ingress-nginx release exists — upgrading with hostNetwork values"
else
  info "Installing ingress-nginx (hostNetwork, ClusterIP => no Azure LB)..."
fi

helm upgrade --install ingress-nginx ingress-nginx/ingress-nginx \
  --namespace "$INGRESS_NS" --create-namespace \
  --version "$INGRESS_CHART_VERSION" \
  --set controller.hostNetwork=true \
  --set controller.dnsPolicy=ClusterFirstWithHostNet \
  --set controller.hostPort.enabled=true \
  --set controller.service.type=ClusterIP \
  --set controller.replicaCount=1 \
  --wait --timeout 180s >/dev/null
ok "ingress-nginx deployed (app ${INGRESS_APP_VERSION}, hostNetwork)"

# ================================================================ 6. verify
info "Waiting for ingress-nginx controller..."
kubectl -n "$INGRESS_NS" rollout status deployment/ingress-nginx-controller --timeout=180s >/dev/null 2>&1 \
  || warn "Rollout not confirmed yet — check: kubectl -n ingress-nginx get po -o wide"
ok "Controller pods:"
kubectl -n "$INGRESS_NS" get po -o wide | sed 's/^/    /'

echo ""
ok "=== Phase C complete ==="
echo ""
echo "    Cluster:  ${CLUSTER} (${REGION}, ${VM_SIZE} Spot x1, Free tier)"
echo "    Node IP:  ${NODE_IP}"
echo "    Ingress:  hostNetwork on ${NODE_IP}:80/:443 (no Azure LB)"
echo ""
echo "    Add to your hosts file / DNS now:"
echo "      ${NODE_IP}.nip.io       # api + grafana (path-based, Phase D)"
echo ""
warn "Spot eviction => node replaced => NEW IP. Re-run this script's"
warn "node-IP hint (or: kubectl get no -o wide) and update *.nip.io hosts."
echo ""
echo "    Next: Phase D — charts/e-gaop/values-single-node.yaml + first deploy"
