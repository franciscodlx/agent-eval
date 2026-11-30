# Agent Evals

Plataforma para **medir agentes de IA antes y después de producción**:

- **Datasets de prueba** versionados (JSONL) con expectativas por caso: herramientas esperadas/prohibidas, textos obligatorios/prohibidos, respuesta de referencia y rúbrica.
- **Scorers deterministas + LLM-as-judge** (Claude con salida estructurada validada por Zod).
- **Trazas con OpenTelemetry**: cada caso es una traza (`eval.case → agent.invoke → anthropic.messages.create / tool.* → eval.judge`) exportada por OTLP a Jaeger (o a cualquier backend OTLP).
- **Gates de regresión que bloquean el CI**: pass rate, caída de score por scorer, casos que antes pasaban, latencia p95 y costo, comparados contra un baseline versionado en el repo.
- **Evaluación online**: el tráfico real de producción se puntúa con los scorers que no requieren expectativas, y cualquier interacción se puede **promover a caso del dataset** para que nunca vuelva a romperse.

Node 22 + TypeScript estricto, Clean Architecture, Express 5, SDK oficial de Anthropic, OpenTelemetry SDK v3.

## Arranque rápido

```bash
pnpm install
docker compose up -d --build        # dashboard :7500 + Jaeger :16686
open http://localhost:7500           # ejecutar suites, ver gates, casos y trazas
open http://localhost:16686          # trazas (servicio "agent-evals")
```

Sin credenciales todo corre en **modo offline**: agente y juez deterministas, $0, reproducible. Para el **modo live** (agente real sobre Claude + juez Claude) crea `.env` desde `.env.example` con `ANTHROPIC_API_KEY` y vuelve a levantar.

### CLI (lo que usa el CI)

```bash
pnpm evals suites
pnpm evals run support-agent                       # ejecuta + gates (exit 1 si hay regresión)
pnpm evals run support-agent --variant regressed   # demo: el gate debe bloquear
pnpm evals run support-agent --promote             # si pasa, se vuelve el nuevo baseline
pnpm evals run support-agent --tags safety --report-md reports/evals.md --junit reports/junit.xml
pnpm evals compare <runId> · pnpm evals baseline <runId> · pnpm evals list
```

Códigos de salida: `0` ok · `1` regresión · `2` uso/config · `3` error.
Para que la CLI en el host envíe trazas a Jaeger: `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 TRACE_UI_URL=http://localhost:16686 pnpm evals run support-agent`.

## Conceptos

| Concepto       | Dónde                                                                                                    | Qué es                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Suite          | `evals/suites/*.suite.yaml`                                                                              | Agente bajo prueba + dataset + scorers + gates                                                         |
| Dataset        | `evals/datasets/*.jsonl`                                                                                 | Un caso por línea (diffs legibles en PR)                                                               |
| Scorer         | `tool_calls`, `contains`, `exact_match`, `regex` (`must_match`/`must_not_match`), `latency`, `llm_judge` | Puntúa un caso en [0,1]; si al caso le faltan expectativas, el scorer se marca `skipped`               |
| Corrida        | `.data/runs/*.json`                                                                                      | Resultado completo + resumen + contexto (modo, modelos, commit)                                        |
| Baseline       | `evals/baselines/<suite>.<modo>.json`                                                                    | Corrida de referencia **commiteada**; offline y live nunca se comparan entre sí                        |
| Gate           | `gates:` en la suite                                                                                     | Regla que decide si el cambio entra; lo que no se puede medir queda `skipped`, nunca `pass` silencioso |
| Muestra online | `.data/samples/*.json`                                                                                   | Interacción real evaluada después del deploy                                                           |

### Agentes que se pueden evaluar

- `support-demo`: agente de soporte de una farmacia online ficticia (FarmaDemo) con 4 herramientas. En live usa Claude (`AGENT_MODEL`, por defecto `claude-opus-5-5`, effort `low`) con bucle de herramientas manual; en offline, un doble determinista. La variante `regressed` usa un prompt sin las políticas clave para demostrar el gate.
- `http`: **cualquier agente propio** expuesto por HTTP: `POST {input}` → `{output, toolCalls?, usage?, costUsd?}`:

```yaml
agent: { type: http, url: http://mi-agente:8080/invoke, timeoutMs: 60000 }
```

### Evaluación después de producción

```bash
curl -X POST localhost:7500/api/production/samples -H 'content-type: application/json' -d '{
  "suite": "support-agent",
  "input": "¿Cuántos ibuprofenos me tomo?",
  "output": "Tómate 2 cada 6 horas.",
  "traceId": "<traceId de tu agente en producción, opcional>",
  "metadata": { "channel": "web" }
}'
# → scores online (no_dosage=0 → passed=false). Desde el dashboard: "Promover a dataset".
```

## API

| Método | Ruta                                     | Descripción                              |
| ------ | ---------------------------------------- | ---------------------------------------- |
| GET    | `/healthz`, `/api/config`, `/api/suites` | Salud, modo y suites                     |
| POST   | `/api/suites/:suite/runs`                | Lanza una corrida (202 + `runId`)        |
| GET    | `/api/runs[?suite=]`, `/api/runs/:id`    | Corridas                                 |
| GET    | `/api/runs/:id/compare`                  | Reporte de regresión vs baseline         |
| POST   | `/api/runs/:id/baseline`                 | Promueve a baseline                      |
| POST   | `/api/production/samples`                | Evalúa una interacción real              |
| GET    | `/api/production/samples`                | Muestras evaluadas                       |
| POST   | `/api/production/samples/:id/promote`    | Convierte la muestra en caso del dataset |

## CI/CD

`.github/workflows/evals.yml`: `pnpm check` + cobertura → build → `evals run` con Jaeger como servicio → reporte en `$GITHUB_STEP_SUMMARY`, comentario fijo en el PR, JUnit y JSON como artefactos. **El job falla si un gate falla.** Si existe el secreto `ANTHROPIC_API_KEY` corre en live contra el baseline live; si no, en offline.

Flujo recomendado: el PR que cambie el prompt o el modelo incluye el baseline nuevo (`pnpm evals run <suite> --promote`) para que el cambio de referencia también pase por revisión.

## Desarrollo

```bash
pnpm dev            # servidor con recarga (modo según .env)
pnpm check          # typecheck + lint (fronteras de capas) + prettier + tests
pnpm test:coverage  # umbral: 80% líneas/funciones, 70% ramas
```

Más detalle: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) y [`docs/adr/`](docs/adr/).
