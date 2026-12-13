#!/usr/bin/env bash
# E-GAOP Integration Tests
# Run: bash tests/integration.sh
set -euo pipefail

NAMESPACE="egaop"
PASS=0
FAIL=0
SKIPPED=0
TOTAL=0

green() { printf "\033[32m✓ %s\033[0m\n" "$1"; }
red()   { printf "\033[31m✗ %s\033[0m\n" "$1"; }
header() { printf "\n\033[1m── %s ──\033[0m\n" "$1"; }

assert_eq() {
  TOTAL=$((TOTAL + 1))
  if [ "$1" = "$2" ]; then
    PASS=$((PASS + 1))
    green "$3"
  else
    FAIL=$((FAIL + 1))
    red "$3 (expected '$1', got '$2')"
  fi
}

assert_json() {
  TOTAL=$((TOTAL + 1))
  if printf '%s' "$1" | jq -e "$2" >/dev/null 2>&1; then
    PASS=$((PASS + 1))
    green "$3"
  else
    FAIL=$((FAIL + 1))
    red "$3 (response: $1)"
  fi
}

skip_check() {
  TOTAL=$((TOTAL + 1))
  SKIPPED=$((SKIPPED + 1))
  printf "SKIP: %s (%s)\n" "$1" "$2"
}

HELM_VALUES=$(helm get values egaop -n "$NAMESPACE" --all --output json)
printf '%s' "$HELM_VALUES" | jq -e 'type == "object"' >/dev/null

config_is_false() {
  printf '%s' "$HELM_VALUES" | jq -e --arg key "$1" 'getpath($key | split(".")) == false' >/dev/null
}

get_pod() {
  kubectl get pod -n "$NAMESPACE" \
    -l "app.kubernetes.io/name=$1" \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true
}

run_postgres_query() {
  local database="$1"
  local query="$2"
  local stderr_file
  local output
  local status
  local error_line

  stderr_file=$(mktemp)
  if output=$(kubectl exec -n "$NAMESPACE" "$POSTGRES_POD" -- \
    env "PGPASSWORD=$POSTGRES_PASSWORD" psql \
      --host=127.0.0.1 --connect-timeout=5 --username=egaop --dbname="$database" \
      --no-align --tuples-only \
      --command="$query" 2>"$stderr_file"); then
    status=0
  else
    status=$?
  fi

  error_line=$(head -n 1 "$stderr_file")
  if [ -n "$POSTGRES_PASSWORD" ]; then
    error_line=${error_line//"$POSTGRES_PASSWORD"/[REDACTED]}
  fi
  if [ -n "$error_line" ]; then
    printf 'PostgreSQL stderr (database=%s): %s\n' "$database" "$error_line" >&2
  elif [ "$status" -ne 0 ]; then
    printf 'PostgreSQL query failed (database=%s): no stderr captured\n' "$database" >&2
  fi
  rm -f -- "$stderr_file"

  if [ "$status" -ne 0 ]; then
    return "$status"
  fi
  printf '%s' "$output"
}

request_health() {
  kubectl exec -n "$NAMESPACE" "$1" -- node -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then(async (response) => {
      process.stdout.write(JSON.stringify({
        httpStatus: response.status,
        body: await response.text(),
      }));
    }).catch((error) => {
      process.stdout.write(JSON.stringify({ error: error.message }));
      process.exitCode = 1;
    });
  ' "http://127.0.0.1:$2/$3" 2>/dev/null || printf '%s' '{"error":"health request failed"}'
}

header "1. Pod Readiness"
POD_JSON=$(kubectl get pods -n "$NAMESPACE" -o json)
POD_COUNT=$(printf '%s' "$POD_JSON" | jq '.items | length')
NOT_READY=$(printf '%s' "$POD_JSON" | jq -r '
  .items[]
  | select(.status.phase != "Succeeded")
  | select([.status.conditions[]? | select(.type == "Ready" and .status == "True")] | length == 0)
  | "\(.metadata.name) (\(.status.phase))"
')
assert_eq "true" "$([ "$POD_COUNT" -gt 0 ] && echo true || echo false)" "Cluster has deployed pods"
assert_eq "" "$NOT_READY" "All non-completed pods are Ready"

header "2. Liveness and Health Contract"
SERVICES=(
  "api-server:15051"
  "tool-proxy:15052"
  "llm-router:15053"
  "sandbox-runtime:15054"
  "memory-plane:15055"
  "observability-plane:15056"
  "secret-store:15057"
  "workflow-engine:15058"
  "policy-plane:15059"
)

API_POD=""
WF_POD=""
SANDBOX_POD=""
for service_port in "${SERVICES[@]}"; do
  service="${service_port%%:*}"
  port="${service_port##*:}"
  pod=$(get_pod "$service")
  if [ -z "$pod" ]; then
    if [ "$service" = "observability-plane" ] && config_is_false "observability-plane.enabled"; then
      skip_check "$service pod exists" "observability-plane.enabled=false"
    else
      assert_eq "present" "" "$service pod exists"
    fi
    continue
  fi
  [ "$service" != "api-server" ] || API_POD="$pod"
  [ "$service" != "workflow-engine" ] || WF_POD="$pod"
  [ "$service" != "sandbox-runtime" ] || SANDBOX_POD="$pod"

  response=$(request_health "$pod" "$port" healthz)
  assert_json "$response" '.httpStatus == 200 and (.body | fromjson | .status == "SERVING")' \
    "$service liveness returns SERVING"
  assert_json "$response" '.body | fromjson | (.version | type == "string") and (.uptime_s | type == "number") and (.timestamp | type == "string")' \
    "$service health response matches contract"
done

header "3. Readiness Checks"
if [ -n "$API_POD" ]; then
  API_READY=$(request_health "$API_POD" 15051 readyz)
  assert_json "$API_READY" '.httpStatus == 200 and (.body | fromjson | .status == "SERVING" and (.checks | any(.[]; .name == "postgres")))' \
    "api-server readiness reports PostgreSQL"
else
  assert_eq "present" "" "api-server pod exists for readiness check"
fi

if [ -n "$WF_POD" ]; then
  WF_READY=$(request_health "$WF_POD" 15058 readyz)
  assert_json "$WF_READY" '.httpStatus == 200 and (.body | fromjson | .status == "SERVING" and (.checks | any(.[]; .name == "postgres")) and (.checks | any(.[]; .name == "temporal")))' \
    "workflow-engine readiness reports PostgreSQL and Temporal"
  TEMPORAL_NAMESPACE=$(kubectl exec -n "$NAMESPACE" "$WF_POD" -- node -e \
    'process.stdout.write(process.env.TEMPORAL_NAMESPACE || "")' 2>/dev/null || true)
  assert_eq "default" "$TEMPORAL_NAMESPACE" "workflow-engine is configured for the default Temporal namespace"
else
  assert_eq "present" "" "workflow-engine pod exists for readiness check"
fi

TEMPORAL_NAMESPACE_JOB=$(kubectl get job "${NAMESPACE}-temporal-namespace" -n "$NAMESPACE" \
  -o jsonpath='{.status.succeeded}' 2>/dev/null || true)
assert_eq "1" "$TEMPORAL_NAMESPACE_JOB" "Temporal namespace registration job completed"

header "4. Dependency and Sandbox Kubernetes Access"
if [ -n "$API_POD" ]; then
  assert_json "$API_READY" '.body | fromjson | (.checks | any(.[]; .name == "postgres" and .status == "healthy"))' \
    "api-server can query PostgreSQL"
else
  assert_eq "present" "" "api-server pod exists for PostgreSQL check"
fi

if [ -n "$WF_POD" ]; then
  assert_json "$WF_READY" '.body | fromjson | (.checks | any(.[]; .name == "postgres" and .status == "healthy")) and (.checks | any(.[]; .name == "temporal" and .status == "healthy"))' \
    "workflow-engine can reach PostgreSQL and Temporal"
else
  assert_eq "present" "" "workflow-engine pod exists for dependency check"
fi

if [ -n "$SANDBOX_POD" ]; then
  SANDBOX_READY=$(request_health "$SANDBOX_POD" 15054 readyz)
  assert_json "$SANDBOX_READY" '.httpStatus == 200 and (.body | fromjson | .status == "SERVING")' \
    "sandbox-runtime can access the Kubernetes API"
else
  assert_eq "present" "" "sandbox-runtime pod exists for Kubernetes API check"
fi

SANDBOX_SUBJECT="system:serviceaccount:${NAMESPACE}:${NAMESPACE}-sandbox-runtime"
APP_SUBJECT="system:serviceaccount:${NAMESPACE}:${NAMESPACE}-e-gaop-app"
APP_SA_AUTOMOUNT=$(kubectl get serviceaccount "${NAMESPACE}-e-gaop-app" -n "$NAMESPACE" \
  -o jsonpath='{.automountServiceAccountToken}')
assert_eq "false" "$APP_SA_AUTOMOUNT" "shared application account does not mount Kubernetes tokens"
APP_CAN_CREATE_PODS=$(kubectl auth can-i create pods --as="$APP_SUBJECT" -n "$NAMESPACE" || true)
assert_eq "no" "$APP_CAN_CREATE_PODS" "shared application account cannot create Kubernetes pods"
for permission in "get pods" "list pods" "create pods" "delete pods" "create pods/exec"; do
  verb="${permission%% *}"
  resource="${permission#* }"
  result=$(kubectl auth can-i "$verb" "$resource" --as="$SANDBOX_SUBJECT" -n "$NAMESPACE" || true)
  assert_eq "yes" "$result" "sandbox service account may $permission"
done

header "5. Application Database Schema"
POSTGRES_POD=$(get_pod postgresql)
if [ -n "$POSTGRES_POD" ]; then
  POSTGRES_PASSWORD=$(kubectl get secret egaop-e-gaop-managed-secrets -n "$NAMESPACE" \
    -o jsonpath='{.data.postgres-password}' | base64 --decode)
  if config_is_false "migration.enabled"; then
    skip_check "users table exists in the application database" "migration.enabled=false"
  else
    if USERS_TABLE=$(run_postgres_query egaop "SELECT to_regclass('public.users') IS NOT NULL"); then
      :
    else
      USERS_TABLE="query-failed"
    fi
    assert_eq "t" "$USERS_TABLE" "users table exists in the application database"
  fi
  for database in temporal temporal_visibility; do
    if SCHEMA_TABLE=$(run_postgres_query "$database" "SELECT to_regclass('public.schema_version') IS NOT NULL"); then
      :
    else
      SCHEMA_TABLE="query-failed"
    fi
    assert_eq "t" "$SCHEMA_TABLE" "$database Temporal schema is initialized"
  done
  unset POSTGRES_PASSWORD
else
  assert_eq "present" "" "PostgreSQL pod exists for schema check"
fi

echo ""
printf "\033[1m══════════════════════════════════════\033[0m\n"
printf "  Total: %d  Passed: \033[32m%d\033[0m  Failed: \033[31m%d\033[0m  Skipped: %d\n" "$TOTAL" "$PASS" "$FAIL" "$SKIPPED"
printf "\033[1m══════════════════════════════════════\033[0m\n"
printf "Passed: %d  Failed: %d  Skipped: %d\n" "$PASS" "$FAIL" "$SKIPPED"

if [ "$FAIL" -gt 0 ]; then
  exit 1
fi
