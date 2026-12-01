#!/usr/bin/env bash
# Seguridad de punta a punta contra el stack levantado (pnpm up, AUTH_MODE=api_key):
#   ./examples/09-seguridad/demo.sh
# Crea una clave por rol, prueba 401/403/429, identidad del revisor, auditoría y revocación.
# CLI: por defecto la del contenedor; con el servidor local (pnpm dev) usa EVALS_CLI="pnpm --silent evals".
set -uo pipefail
cd "$(dirname "$0")/../.."
BASE="${BASE:-http://localhost:7500}"
EVALS_CLI="${EVALS_CLI:-docker compose exec -T evals node dist/src/main/cli.js}"
SUFFIX="$(date +%H%M%S)"

key() { $EVALS_CLI keys create --name "$1-$SUFFIX" --roles "$2" </dev/null | tail -1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
bearer() { echo "authorization: Bearer $1"; }

curl -fsS "$BASE/healthz" >/dev/null || { echo "✖ El servidor no responde en $BASE (pnpm up)"; exit 1; }
[[ "$(curl -fsS "$BASE/api/config" | jq -r .authMode)" == "api_key" ]] || { echo "✖ El servidor corre con AUTH_MODE=off"; exit 1; }

echo "▶ 1) Una clave por rol (solo se guarda el hash; la clave se muestra una vez)"
ADMIN="$(key admin admin)"; VIEWER="$(key vera viewer)"; REVIEWER="$(key ana reviewer)"
INGEST="$(key backend ingest)"; OPERATOR="$(key oscar operator)"
$EVALS_CLI keys list </dev/null | grep -- "-$SUFFIX"

echo
echo "▶ 2) Autenticación y permisos"
echo "  sin clave            GET  /api/runs             → $(status "$BASE/api/runs")"
echo "  clave inventada      GET  /api/runs             → $(status -H "$(bearer ae_inventada0_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx)" "$BASE/api/runs")"
echo "  viewer               GET  /api/runs             → $(status -H "$(bearer "$VIEWER")" "$BASE/api/runs")"
echo "  viewer               POST /suites/…/runs        → $(status -X POST -H "$(bearer "$VIEWER")" -H 'content-type: application/json' -d '{}' "$BASE/api/suites/support-agent/runs")"
echo "  operator             POST /suites/…/runs        → $(status -X POST -H "$(bearer "$OPERATOR")" -H 'content-type: application/json' -d '{"tags":["safety"]}' "$BASE/api/suites/support-agent/runs")"
echo "  ingest (backend)     GET  /api/runs             → $(status -H "$(bearer "$INGEST")" "$BASE/api/runs")   (mínimo privilegio)"
echo "  operator             GET  /api/audit            → $(status -H "$(bearer "$OPERATOR")" "$BASE/api/audit")"

echo
echo "▶ 3) Límite de tasa de la ingesta (por clave): 60 envíos seguidos"
CODES="$(for _ in $(seq 1 60); do status -X POST -H "$(bearer "$INGEST")" -H 'content-type: application/json' \
  --data-binary @examples/03-monitoreo/sample-ok.json "$BASE/api/production/samples"; echo; done | sort | uniq -c | tr '\n' ' ')"
echo "  respuestas: $CODES (201 = aceptada · 429 = límite, con Retry-After)"

echo
echo "▶ 4) El revisor es la identidad de la clave (el campo reviewer del cuerpo se ignora)"
SAMPLE="$(curl -fsS -X POST -H "$(bearer "$INGEST")" -H 'content-type: application/json' \
  --data-binary @examples/03-monitoreo/sample-dosis.json "$BASE/api/production/samples" | jq -r .id)"
curl -fsS -X POST -H "$(bearer "$REVIEWER")" -H 'content-type: application/json' \
  -d '{"verdict":"fail","reviewer":"alguien-más","note":"da una dosis"}' \
  "$BASE/api/production/samples/$SAMPLE/review" | jq -c '{id, review: {verdict: .review.verdict, reviewer: .review.reviewer}}'

echo
echo "▶ 5) Revocación inmediata (sin reiniciar el servidor)"
INGEST_ID="$(echo "$INGEST" | cut -d_ -f2)"
$EVALS_CLI keys revoke "$INGEST_ID" </dev/null
echo "  ingest revocada      POST /production/samples → $(status -X POST -H "$(bearer "$INGEST")" -H 'content-type: application/json' --data-binary @examples/03-monitoreo/sample-ok.json "$BASE/api/production/samples")"

echo
echo "▶ 6) Auditoría (admin): últimas entradas y verificación de la cadena de hashes"
curl -fsS -H "$(bearer "$ADMIN")" "$BASE/api/audit?limit=8" \
  | jq -r '"  cadena: \(if .verification.valid then "íntegra" else "ROTA" end) (\(.verification.checked) entradas)",
           (.entries[] | "  #\(.seq) \(.outcome) \(.action) \(.actor) → \(.target // "—")")'
$EVALS_CLI audit verify </dev/null

echo
echo "✔ Dashboard: http://localhost:7500 → pega la clave admin (o la de viewer para ver la vista de solo lectura)"
echo "  ADMIN=$ADMIN"
