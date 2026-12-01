#!/usr/bin/env bash
# Experimentos A/B de punta a punta (offline, sin API key):
#   ./examples/06-experimentos/demo.sh          # CLI: A/A, regressed y sloppy
#   ./examples/06-experimentos/demo.sh --api    # además, vía API contra el servidor (pnpm up)
set -uo pipefail
# Con AUTH_MODE=api_key: export API_KEY=ae_… (clave con los roles que usa cada paso; admin para todo).
curl() { if [[ -n "${API_KEY:-}" ]]; then command curl -H "authorization: Bearer $API_KEY" "$@"; else command curl "$@"; fi; }
cd "$(dirname "$0")/../.."
BASE="${BASE:-http://localhost:7500}"

run() {
  echo
  echo "▶ $1"
  shift
  pnpm --silent evals experiment support-agent "$@" 2>/dev/null \
    | grep -E "pass rate A|VEREDICTO|^  · (Pass rate|trajectory|contains|quality|Pasos)|B gana|victoria"
  echo "  exit code: ${PIPESTATUS[0]}"
}

run "A/A: stable vs stable (control: no debe haber diferencia)" --a stable --b stable
run "stable vs regressed, con juez por pares" --a stable --b regressed --pairwise \
  --report-md reports/experimento.md --json reports/experimento.json
run "stable vs sloppy: el juez por pares no ve el procedimiento" --a stable --b sloppy --pairwise

if [[ "${1:-}" == "--api" ]]; then
  echo
  echo "▶ Vía API: POST /api/suites/support-agent/experiments"
  ID="$(curl -fsS -X POST "$BASE/api/suites/support-agent/experiments" -H 'content-type: application/json' \
    --data-binary @examples/06-experimentos/experiment-sloppy.json | jq -r .experimentId)"
  for _ in $(seq 1 60); do
    STATUS="$(curl -fsS "$BASE/api/experiments/$ID" | jq -r .status)"
    [[ "$STATUS" != "running" ]] && break
    sleep 1
  done
  curl -fsS "$BASE/api/experiments/$ID" | jq '{id, status, verdict: .analysis.verdict, pValue: .analysis.passRate.pValue, pairwise: (.pairwise | {aWins, bWins, ties, inconsistent})}'
fi
echo
echo "✔ Reporte Markdown: reports/experimento.md · Dashboard: sección «Experimentos A/B»"
