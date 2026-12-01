# CLAUDE.md — Agent Evals

Plataforma de evals y observabilidad de agentes (Node 22 + TypeScript estricto, Express 5, SDK de Anthropic, OpenTelemetry v3). Docs: `README.md`, `docs/ARCHITECTURE.md`, `docs/adr/`.

## Comandos

- `pnpm check` — typecheck + lint + prettier + tests. Debe quedar verde antes de dar algo por terminado.
- `pnpm evals run <suite> [--variant regressed|flaky|sloppy|forgetful] [--trials N] [--promote]` — CLI (exit 1 = regresión).
- `pnpm evals calibrate <suite>` — juez vs etiquetas humanas (exit 1 = juez no calibrado).
- `docker compose up -d --build` — dashboard :7500 + Jaeger :16686 (OTLP :4318) + Prometheus :9090 + Grafana :7530 + PostgreSQL :7532.
- Prueba de carga: `docker run --rm --network agent-evals_default -v "$PWD/ops/load:/scripts:ro" grafana/k6:0.57.0 run -e BASE=http://evals:7500 -e API_KEY=<ingest> /scripts/ingest.js`.
- Reglas de Prometheus: `docker run --rm -v "$PWD/ops/prometheus:/r:ro" --entrypoint promtool prom/prometheus:v3.1.0 check rules /r/alerts.yml /r/slo.yml`. Kubernetes: `kubectl kustomize deploy/k8s`.
- `pnpm demo:traffic` — simula tráfico de producción sano y luego degradado (dispara el drift).
- `pnpm evals monitor [<suite>]` — drift en producción (exit 1 = alerta).
- `pnpm evals review queue|stats|export <suite>` · `review label <sampleId> pass|fail --reviewer <r>` — revisión humana (stats: exit 1 = fugas sobre el máximo).
- `pnpm evals experiment <suite> --a <v> --b <v> [--pairwise]` · `experiment --runs <idA> <idB>` — A/B pareado (exit 1 = B significativamente peor).
- `pnpm evals keys create --name <n> --roles <rol,rol>` · `keys list` · `keys revoke <id>` · `audit list` · `audit verify` — claves de API y auditoría. En el contenedor: `docker compose exec evals node dist/src/main/cli.js …`.
- `pnpm evals coverage <suite>` · `candidates generate|list|accept|reject` — cobertura del dataset y casos candidatos (exit 1 bajo el mínimo).
- `pnpm evals storage status|import` — backend, conteos, integridad; migra `.data/` a PostgreSQL.
- Tests de contrato con PostgreSQL: `docker compose up -d postgres && TEST_DATABASE_URL=postgres://evals:evals-dev@localhost:7532/evals pnpm test`.
- `pnpm evals robustness <suite> [--kinds a,b] [--tags] [--variant]` — pruebas metamórficas (exit 1 = frágil).
- `examples/` — archivos de prueba por iteración (`.http`, payloads JSON, `demo.sh`).
- `pnpm dev` — servidor con recarga.

## Reglas

- Clean Architecture: `domain` puro → `application` (casos de uso + puertos) → `infrastructure` / `presentation` → `main`. ESLint falla si se cruza una frontera.
- Trayectorias: los casos con herramientas deben declarar `expectedTrajectory` (orden + argumentos clave). Usa `strict` con `steps: []` para "no debe llamar herramientas". En las trazas solo van los nombres de herramientas, nunca los argumentos.
- Operación: `/healthz` no toca dependencias; `/readyz` sí, sin filtrar detalles (es público). Las métricas HTTP usan la ruta como plantilla (nunca ids). Las razones de error en PromQL llevan `or vector(0)` en el numerador. El dashboard de Grafana se edita en `ops/grafana/dashboards/*.json` (la UI no persiste). Los puertos 3000 y 7400-7402 están ocupados; Grafana usa 7530.
- Cobertura: un candidato nunca entra solo al dataset; aceptar exige expectativas y queda auditado. El redactor offline no propone `mustInclude`/`expectedTools` a partir de lo que respondió el agente (fijaría su comportamiento).
- Almacenamiento: un repositorio nuevo implementa el puerto en memoria, archivos y PostgreSQL, y se agrega a `storage-contract.test.ts` (los tres deben pasar el mismo contrato). Cambios de esquema: una migración nueva en `postgres/database.ts`, nunca editar una existente. SQL siempre parametrizado. Puerto de Postgres 7532 (7432/7632 están ocupados).
- Seguridad: toda ruta nueva bajo `/api` necesita su permiso (`can('<permiso>')` en `app.ts`) y, si cambia estado, una entrada de auditoría (`audit(...)`). Nunca guardes claves en claro ni las registres en logs. La identidad (revisor, actor) sale de la clave, nunca del cuerpo. `createHttpApp` usa `auth: off` por defecto (tests); el servidor real lo toma de `AUTH_MODE` (por defecto `api_key`).
- Robustez: una perturbación nunca debe cambiar el significado (no toques entidades: `ORD-XXXX`, números) y debe ser determinista (semilla por caso/tipo). Para regex sobre texto en español usa límites Unicode (`(?<!\p{L})…(?!\p{L})`), no `\b`: `\b` es ASCII y falla con acentos. No "arregles" el doble offline para que pase robustez: su fragilidad es la demo.
- Conversaciones: los agentes son sin estado; el historial lo pasa el runner (`invoke(input, signal, history)`). No guardes estado entre llamadas en un `AgentUnderTest`: rompería la reproducibilidad y mezclaría casos. Las expectativas del caso aplican a la respuesta final; las de cada turno van en `followUps`.
- Gates que comparan con el baseline: si el dataset puede haber cambiado, compara solo los casos comunes (como `tool_calls_increase`).
- Experimentos: la decisión es solo por pass rate (McNemar). Los intervalos de scorers son hallazgos secundarios, no los uses para decidir. El bootstrap lleva semilla fija: no la quites, el reporte debe ser reproducible. El juez por pares se consulta siempre en ambos órdenes.
- Un scorer nuevo necesita: variante en `ScorerSpec` (dominio), esquema Zod en `suite-schema.ts`, rama en `ScorerFactory` y tests.
- Un gate que no se puede medir es `skipped`, nunca `pass`. Offline y live no se comparan.
- Los baselines (`evals/baselines/`) se commitean. Si cambias la suite, el dataset, el prompt o el modelo, regenera el baseline con `--promote` en el mismo PR. Promover una corrida que no pasa los gates exige `--force`/`{force: true}`: no lo uses para "arreglar" un CI rojo.
- Si cambias la rúbrica, el prompt o el modelo del juez, corre `calibrate` y amplía `evals/calibration/` con los desacuerdos nuevos.
- Los tests no deben escribir en `evals/` del repo (usa un directorio temporal): el dataset y los baselines son fuente de verdad.
- Modelos por defecto: `claude-opus-5-5` para el agente y el juez (configurables por env). Las llamadas usan `fallbacks: 'default'` (beta `server-side-fallback-2026-07-01`).
- Prosa y comentarios en español; identificadores en inglés.
- Puertos ocupados en esta máquina: 4000 (otro proceso) y 7400/7401/7432 (mcp-gateway). Este proyecto usa 7500 (app), 16686/4318 (Jaeger), 9090 (Prometheus), 7530 (Grafana) y 7532 (PostgreSQL).
- Revisión humana: la tasa de fugas solo se estima con la auditoría aleatoria (`reason: audit`); no mezcles muestras de la cola priorizada en esa estimación. La exportación a calibración escribe en `evals/calibration/` (se commitea).
- Métricas: un evento nuevo se añade al puerto `EvalMetrics` (application) y se implementa en `infrastructure/telemetry/metrics.ts`. Los nombres siguen `agent_evals.*`; no uses etiquetas de alta cardinalidad (ids de caso, de corrida o de traza): eso va en las trazas.
