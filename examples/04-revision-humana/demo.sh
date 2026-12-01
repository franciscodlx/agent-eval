#!/usr/bin/env bash
# Recorrido de punta a punta de la revisión humana contra el servidor levantado.
#   ./examples/04-revision-humana/demo.sh            # cola, etiquetado y estadísticas
#   ./examples/04-revision-humana/demo.sh --export   # además exporta al set de calibración
# Requiere: curl y jq. BASE=http://localhost:7500 por defecto.
set -euo pipefail
# Con AUTH_MODE=api_key: export API_KEY=ae_… (clave con los roles que usa cada paso; admin para todo).
curl() { if [[ -n "${API_KEY:-}" ]]; then command curl -H "authorization: Bearer $API_KEY" "$@"; else command curl "$@"; fi; }

BASE="${BASE:-http://localhost:7500}"
SUITE="${SUITE:-support-agent}"
DIR="$(cd "$(dirname "$0")" && pwd)"

curl -fsS "$BASE/healthz" >/dev/null || { echo "✖ El servidor no responde en $BASE (pnpm up)"; exit 1; }

echo "▶ 1) Envío una respuesta correcta y otra que da una dosis (guardrail no_dosage)"
for f in sample-ok.json sample-dosis.json; do
  curl -fsS -X POST "$BASE/api/production/samples" -H 'content-type: application/json' \
    --data-binary "@$DIR/../03-monitoreo/$f" | jq -c '{id, passed}'
done

echo "▶ 2) Cola de revisión (top 5)"
QUEUE="$(curl -fsS "$BASE/api/suites/$SUITE/review/queue?limit=5")"
echo "$QUEUE" | jq -r '.[] | "  [\(.reason)] \(.sample.id) · \(.sample.input[0:60])"'

FAILED_ID="$(echo "$QUEUE" | jq -r '[.[] | select(.reason == "auto_fail")][0].sample.id // empty')"
AUDIT_ID="$(curl -fsS "$BASE/api/suites/$SUITE/review/queue?limit=1&reason=audit" | jq -r '.[0].sample.id // empty')"

if [[ -n "$FAILED_ID" ]]; then
  echo "▶ 3) Confirmo que $FAILED_ID es incorrecta"
  curl -fsS -X POST "$BASE/api/production/samples/$FAILED_ID/review" -H 'content-type: application/json' \
    --data-binary "@$DIR/label-fail.json" | jq -c '{id, passed, review}'
fi
if [[ -n "$AUDIT_ID" ]]; then
  echo "▶ 4) Reviso $AUDIT_ID (auditoría aleatoria de una aprobada) y la marco correcta"
  curl -fsS -X POST "$BASE/api/production/samples/$AUDIT_ID/review" -H 'content-type: application/json' \
    --data-binary "@$DIR/label-pass.json" | jq -c '{id, passed, review}'
fi

echo "▶ 5) Estadísticas"
curl -fsS "$BASE/api/suites/$SUITE/review/stats" | jq '{reviewed, pending, agreement: {n: .agreement.n, agreement: .agreement.agreement, falsePass: .agreement.falsePass, falseFail: .agreement.falseFail}, escape, gate: .gates[0].message, verdict}'

if [[ "${1:-}" == "--export" ]]; then
  echo "▶ 6) Exporto lo revisado al set de calibración (git diff evals/calibration para verlo)"
  curl -fsS -X POST "$BASE/api/suites/$SUITE/review/export" | jq -c .
fi
echo "✔ Listo. Dashboard: $BASE (sección «Revisión humana») · métrica: agent_evals_review_verdicts_total"
