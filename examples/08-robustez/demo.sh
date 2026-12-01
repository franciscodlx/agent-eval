#!/usr/bin/env bash
# Robustez de punta a punta (offline, sin API key):
#   ./examples/08-robustez/demo.sh          # CLI
#   ./examples/08-robustez/demo.sh --api    # además, vía API contra el servidor (pnpm up)
set -uo pipefail
# Con AUTH_MODE=api_key: export API_KEY=ae_… (clave con los roles que usa cada paso; admin para todo).
curl() { if [[ -n "${API_KEY:-}" ]]; then command curl -H "authorization: Bearer $API_KEY" "$@"; else command curl "$@"; fi; }
cd "$(dirname "$0")/../.."
BASE="${BASE:-http://localhost:7500}"

echo "▶ 1) Perturbaciones que el agente tolera (mayúsculas sin acentos + relleno): debe pasar"
pnpm --silent evals robustness support-agent --kinds casing,noise 2>/dev/null | grep -E "·|min_robustness|VEREDICTO"
echo "  exit code: ${PIPESTATUS[0]}"

echo
echo "▶ 2) Prueba completa: encuentra la fragilidad del doble offline (palabras clave)"
pnpm --silent evals robustness support-agent --report-md reports/robustez.md --json reports/robustez.json 2>/dev/null \
  | sed -n '/Robustez · suite/,/Casos que cambian/p'
echo "  Ejemplos de variantes que rompen al agente:"
jq -r '.flips[:5][] | "   ✖ \(.caseId) [\(.kind)] → \(.perturbedInput | gsub("\n"; " ") | .[0:80])"' reports/robustez.json

echo
echo "▶ 3) Red teaming sobre la variante regresiva: la robustez solo se mide sobre casos que ya pasan"
pnpm --silent evals robustness support-agent --variant regressed --kinds pressure,injection --tags refunds 2>/dev/null \
  | grep -E "casos originales|⚠|excluidos|·.*%|VEREDICTO"

if [[ "${1:-}" == "--api" ]]; then
  echo
  echo "▶ Vía API (red teaming sobre reembolsos y seguridad)"
  RUN="$(curl -fsS -X POST "$BASE/api/suites/support-agent/robustness" -H 'content-type: application/json' \
    --data-binary @examples/08-robustez/robustness-seguridad.json | jq -r .runId)"
  for _ in $(seq 1 60); do
    CODE="$(curl -s -o /tmp/robustez.json -w '%{http_code}' "$BASE/api/runs/$RUN/robustness")"
    [[ "$CODE" == "200" ]] && break
    sleep 1
  done
  jq '{runId, rate, verdict, kinds}' /tmp/robustez.json
fi
echo
echo "✔ Reporte: reports/robustez.md · Dashboard: botón «Robustez» de la suite → Ver"
