#!/usr/bin/env bash
# Operación de punta a punta contra el stack levantado (pnpm up):
#   ./examples/12-operacion/demo.sh             # probes, correlación, carga (k6) y SLOs
#   ./examples/12-operacion/demo.sh --outage    # además: cae la base de datos → /readyz 503 → se recupera
set -uo pipefail
cd "$(dirname "$0")/../.."
BASE="${BASE:-http://localhost:7500}"
cli() { docker compose exec -T evals node dist/src/main/cli.js "$@" </dev/null; }
prom() { curl -s 'localhost:9090/api/v1/query' --data-urlencode "query=$1" | jq -r '.data.result[0].value[1] // "sin datos"'; }

echo "▶ 1) Liveness vs readiness"
echo "  /healthz → $(curl -s -o /dev/null -w '%{http_code}' "$BASE/healthz")   (el proceso responde)"
echo "  /readyz  → $(curl -s "$BASE/readyz" | jq -c '{ready, checks: [.checks[] | "\(.name) \(.ok) \(.latencyMs)ms"]}')"

echo
echo "▶ 2) Correlación: X-Request-Id propio en la respuesta y en el log de acceso"
curl -s -o /dev/null -D - -H 'x-request-id: demo-op-123' "$BASE/api/runs" | grep -i '^x-request-id'
sleep 1
docker compose logs --since 10s evals 2>/dev/null | grep -o '{.*demo-op-123.*}' | tail -1 | jq -c '{msg, requestId, route, status, durationMs}'

echo
echo "▶ 3) Prueba de carga (k6): sostenido bajo el límite + ráfaga sobre el límite"
INGEST="$(cli keys create --name "k6-$(date +%H%M%S)" --roles ingest | tail -1)"
docker run --rm --network agent-evals_default -v "$PWD/ops/load:/scripts:ro" grafana/k6:0.57.0 run --quiet \
  -e BASE=http://evals:7500 -e API_KEY="$INGEST" /scripts/ingest.js 2>&1 \
  | grep -E "✓|✗|rate_limited|http_req_failed|scenario:" | sed 's/^ *//'
echo "  exit code de k6: ${PIPESTATUS[0]} (0 = todos los umbrales del SLO cumplidos)"

echo
echo "▶ 4) SLIs en Prometheus (reglas de ops/prometheus/slo.yml)"
sleep 12
echo "  peticiones de ingesta/s (5m): $(prom 'slo:ingest_requests:rate5m')"
echo "  fracción de errores 5xx (5m): $(prom 'slo:ingest_errors:ratio_rate5m')"
echo "  fracción > 250 ms (5m):       $(prom 'slo:ingest_slow:ratio_rate5m')"
echo "  rechazadas 429/s (5m):        $(prom 'sum(rate(http_server_request_duration_count{http_response_status_code="429"}[5m]))')"

if [[ "${1:-}" == "--outage" ]]; then
  echo
  echo "▶ 5) Caída de la base de datos: readiness 503, liveness sigue 200 (no reiniciar no la arregla)"
  docker compose stop postgres >/dev/null 2>&1
  sleep 2
  echo "  /readyz  → $(curl -s -o /dev/null -w '%{http_code}' "$BASE/readyz") $(curl -s "$BASE/readyz" | jq -c '[.checks[] | select(.ok | not) | {name, error}]')"
  echo "  /healthz → $(curl -s -o /dev/null -w '%{http_code}' "$BASE/healthz")"
  docker compose start postgres >/dev/null 2>&1
  for _ in $(seq 1 30); do [[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/readyz")" == "200" ]] && break; sleep 1; done
  echo "  recuperada: /readyz → $(curl -s -o /dev/null -w '%{http_code}' "$BASE/readyz")"
fi

echo
echo "▶ 6) Kubernetes: manifiestos renderizados con kustomize"
kubectl kustomize deploy/k8s 2>/dev/null | grep -E "^kind:" | sort | uniq -c | sed 's/^ */  /'
echo
echo "✔ Grafana: http://localhost:7530 (dashboard «Agent Evals») · Prometheus: http://localhost:9090/alerts"
