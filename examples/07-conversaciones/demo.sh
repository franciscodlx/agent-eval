#!/usr/bin/env bash
# Conversaciones multi-turno de punta a punta (offline, sin API key):
#   ./examples/07-conversaciones/demo.sh
# 1) agente demo: stable vs forgetful en los casos de conversación
# 2) experimento A/B stable vs forgetful (McNemar)
# 3) tu propio agente por HTTP (con y sin memoria) contra una suite de ejemplo
set -uo pipefail
cd "$(dirname "$0")/../.."

echo "▶ 1a) stable en conversaciones"
pnpm --silent evals run support-agent --tags conversation --no-gate --json reports/conv-stable.json 2>/dev/null \
  | grep -E "^\s+\[|pass rate"
echo
echo "▶ 1b) forgetful (pierde el contexto entre turnos)"
pnpm --silent evals run support-agent --tags conversation --variant forgetful --no-gate \
  --json reports/conv-forgetful.json 2>/dev/null | grep -E "^\s+\[|pass rate"
echo "  Motivos del scorer conversation:"
jq -r '.run.results[] | select(.passed | not)
  | "   · \(.caseId): \([.scores[] | select(.scorer == "conversation")][0].reason)"' reports/conv-forgetful.json
echo "  Transcripción de conv-order-then-refund (forgetful):"
jq -r '.run.results[] | select(.caseId == "conv-order-then-refund") | .output.transcript[]
  | "   usuario: \(.user)\n   agente:  \(.assistant)"' reports/conv-forgetful.json

echo
echo "▶ 2) Experimento A/B: stable vs forgetful"
pnpm --silent evals experiment support-agent --a stable --b forgetful 2>/dev/null | grep -E "pass rate A|VEREDICTO|· Pass rate"

echo
echo "▶ 3) Tu agente por HTTP (examples/07-conversaciones/http-agent.mjs)"
for mode in "" "--forget"; do
  node examples/07-conversaciones/http-agent.mjs $mode >/dev/null &
  PID=$!
  sleep 0.5
  echo "  agente ${mode:-con memoria}:"
  SUITES_DIR=examples/07-conversaciones/suites BASELINES_DIR=reports/baselines-ejemplo \
    pnpm --silent evals run mi-agente --no-gate 2>/dev/null | grep -E "^\s+\[|pass rate"
  kill $PID 2>/dev/null
  wait $PID 2>/dev/null
done
echo
echo "✔ Dashboard: botón «Variante \"forgetful\"» → Ver → despliega un caso conv-* para ver la conversación"
