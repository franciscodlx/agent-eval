-- Consultas útiles sobre el almacenamiento operativo de agent-evals (PostgreSQL).
--   docker compose exec postgres psql -U evals -d evals -f /dev/stdin < examples/10-postgres/queries.sql
-- Las columnas indexadas sirven para filtrar/ordenar; el documento completo está en `data` (JSONB).

-- 1) Pass rate por suite y modo a lo largo del tiempo (corridas estándar, no de robustez).
SELECT suite, mode, date_trunc('day', started_at) AS dia,
       count(*) AS corridas,
       round(avg((data->'summary'->>'passRate')::numeric), 3) AS pass_rate
FROM runs
WHERE status = 'completed' AND purpose = 'standard'
GROUP BY suite, mode, dia
ORDER BY dia DESC, suite;

-- 2) Casos que más fallan en las últimas 20 corridas de cada suite.
WITH recientes AS (
  SELECT id, suite, data FROM runs
  WHERE status = 'completed' AND purpose = 'standard'
  ORDER BY started_at DESC LIMIT 20
)
SELECT r.suite, c->>'caseId' AS caso, count(*) FILTER (WHERE (c->>'passed')::boolean = false) AS fallos
FROM recientes r, jsonb_array_elements(r.data->'results') AS c
GROUP BY r.suite, caso
HAVING count(*) FILTER (WHERE (c->>'passed')::boolean = false) > 0
ORDER BY fallos DESC LIMIT 10;

-- 3) Producción: pass rate por hora y muestras pendientes de revisión.
SELECT suite, date_trunc('hour', received_at) AS hora, count(*) AS muestras,
       round(avg(passed::int), 3) AS pass_rate,
       count(*) FILTER (WHERE NOT reviewed AND NOT passed) AS reprobadas_sin_revisar
FROM production_samples
GROUP BY suite, hora ORDER BY hora DESC LIMIT 24;

-- 4) Acuerdo humano vs automático por revisor.
SELECT data->'review'->>'reviewer' AS revisor, count(*) AS etiquetas,
       round(avg(((data->'review'->>'verdict') = 'pass')::int = passed::int)::numeric, 3) AS acuerdo
FROM production_samples WHERE reviewed GROUP BY revisor ORDER BY etiquetas DESC;

-- 5) Auditoría: quién promovió baselines con force (bajar la vara) y accesos denegados por actor.
SELECT seq, at, actor, data->>'target' AS corrida FROM audit_log
WHERE action = 'baseline.promote' AND (data->'details'->>'force')::boolean ORDER BY seq DESC;

SELECT actor, count(*) AS denegaciones, max(at) AS ultima FROM audit_log
WHERE outcome = 'denied' GROUP BY actor ORDER BY denegaciones DESC LIMIT 10;

-- 6) Claves activas por rol.
SELECT r AS rol, count(*) AS claves FROM api_keys, jsonb_array_elements_text(data->'roles') AS r
WHERE revoked_at IS NULL GROUP BY rol ORDER BY rol;
