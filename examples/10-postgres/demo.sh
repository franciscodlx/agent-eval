#!/usr/bin/env bash
# PostgreSQL de punta a punta contra el stack levantado (pnpm up → STORAGE=postgres):
#   ./examples/10-postgres/demo.sh
# 1) estado y migración de los archivos JSON a PostgreSQL (idempotente)
# 2) concurrencia: 40 escrituras simultáneas en la auditoría → cadena íntegra
# 3) consultas SQL sobre los datos (ver queries.sql)
set -uo pipefail
cd "$(dirname "$0")/../.."
BASE="${BASE:-http://localhost:7500}"
cli() { docker compose exec -T evals node dist/src/main/cli.js "$@" </dev/null; }
psql_q() { docker compose exec -T postgres psql -U evals -d evals -P pager=off -c "$1"; }

echo "▶ 1a) Estado del almacenamiento"
cli storage status
echo
echo "▶ 1b) Importar los datos de .data/ (archivos) a PostgreSQL — se puede repetir sin duplicar"
cli storage import
cli storage import
echo
cli storage status

echo
echo "▶ 2) 40 peticiones simultáneas con claves inválidas: cada una se audita en paralelo"
for i in $(seq 1 40); do
  curl -s -o /dev/null -H "authorization: Bearer ae_concurre${i}x_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" "$BASE/api/runs" &
done
wait
echo "  …y a la vez, desde la CLI (otro proceso):"
cli audit verify
psql_q "SELECT count(*) AS entradas, max(seq) AS ultimo_seq, count(DISTINCT seq) = max(seq) AS sin_huecos FROM audit_log;"

echo
echo "▶ 3) Consultas SQL (examples/10-postgres/queries.sql)"
psql_q "SELECT suite, mode, count(*) AS corridas, round(avg((data->'summary'->>'passRate')::numeric), 3) AS pass_rate_medio
        FROM runs WHERE status = 'completed' GROUP BY suite, mode ORDER BY suite, mode;"
psql_q "SELECT action, outcome, count(*) FROM audit_log GROUP BY action, outcome ORDER BY count(*) DESC LIMIT 8;"
echo "  Plan de la consulta del dashboard (usa el índice por suite y fecha):"
psql_q "EXPLAIN SELECT data FROM production_samples WHERE suite = 'support-agent' ORDER BY received_at DESC, id DESC LIMIT 50;" \
  | grep -E "Index|Seq Scan|Limit"
echo
echo "✔ Postgres en 127.0.0.1:7532 (usuario evals). Volver a archivos: STORAGE=file docker compose up -d evals"
