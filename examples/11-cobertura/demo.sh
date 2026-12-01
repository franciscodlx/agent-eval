#!/usr/bin/env bash
# Cobertura del dataset de punta a punta contra el stack levantado (pnpm up):
#   ./examples/11-cobertura/demo.sh            # tráfico nuevo → cobertura → candidatos
#   ./examples/11-cobertura/demo.sh --accept   # además acepta el primer candidato (modifica evals/datasets)
set -uo pipefail
cd "$(dirname "$0")/../.."
BASE="${BASE:-http://localhost:7500}"
cli() { docker compose exec -T evals node dist/src/main/cli.js "$@" </dev/null; }
SUFFIX="$(date +%H%M%S)"

curl -fsS "$BASE/healthz" >/dev/null || { echo "✖ El servidor no responde en $BASE (pnpm up)"; exit 1; }

echo "▶ 1) Cobertura antes: el tráfico simulado sale del propio dataset (todo cubierto)"
cli coverage support-agent | grep -E "producción:|min_production_coverage"

echo
echo "▶ 2) Llega tráfico con temas nuevos (envíos, facturas, pagos, pediatría) — clave de ingesta"
INGEST="$(cli keys create --name "ingesta-$SUFFIX" --roles ingest | tail -1)"
API_KEY="$INGEST" pnpm --silent demo:traffic --healthy 0 --degraded 0 \
  --extra examples/11-cobertura/trafico-nuevo.jsonl --extra-count 60 2>/dev/null | grep -E "nueva|✔"

echo
echo "▶ 3) Cobertura después: temas sin casos, agrupados y ordenados por frecuencia"
cli coverage support-agent --json /tmp/cobertura.json
echo "  exit code: $? (1 = bajo el mínimo de cobertura)"

echo
echo "▶ 4) Casos candidatos (propuestas: nunca entran solos al dataset)"
cli candidates generate support-agent --max 4

if [[ "${1:-}" == "--accept" ]]; then
  FIRST="$(cli candidates list --suite support-agent --status pending | grep -oE 'cand_[A-Za-z0-9_]+' | head -1)"
  echo
  echo "▶ 5) Acepto $FIRST con mis expectativas (queda auditado; mira git diff evals/datasets)"
  cli candidates accept "$FIRST" --must-include "envío" --tags shipping,candidate
  git --no-pager diff --stat evals/datasets
fi
echo
echo "✔ Dashboard: sección «Cobertura del dataset» → edita la rúbrica/expectativas y «Aceptar al dataset»"
