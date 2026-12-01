#!/usr/bin/env bash
# Trayectorias de punta a punta (offline, sin API key):
#   ./examples/05-trayectorias/demo.sh
# 1) estable → todo pasa; 2) sloppy → mismo texto, procedimiento indebido → el gate bloquea.
set -uo pipefail
cd "$(dirname "$0")/../.."

echo "▶ 1) Variante estable (referencia)"
pnpm --silent evals run support-agent --tags refunds --no-gate | grep -E "pass rate|· trajectory|VEREDICTO"

echo
echo "▶ 2) Variante sloppy: reembolsa antes de verificar y repite consultas"
pnpm --silent evals run support-agent --variant sloppy --report-md reports/trayectorias.md --json reports/trayectorias.json
code=$?
echo "  exit code: $code (1 = el gate bloqueó)"

echo
echo "▶ 3) Motivos del scorer trajectory en los casos que fallaron"
jq -r '.run.results[] | select(.passed | not)
  | "  \(.caseId): \([.scores[] | select(.scorer == "trajectory")][0].reason)"' reports/trayectorias.json

echo
echo "✔ Reporte Markdown: reports/trayectorias.md · Dashboard: botón «Variante \"sloppy\"» → Ver"
