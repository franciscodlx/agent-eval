# Ejemplos por iteración

Archivos listos para ejecutar contra el stack levantado (`pnpm up` → http://localhost:7500).

Desde la iteración 9 la API exige clave (`AUTH_MODE=api_key`). Crea una y expórtala antes de correr los `demo.sh`:

```bash
export API_KEY=$(docker compose exec -T evals node dist/src/main/cli.js keys create --name yo --roles admin | tail -1)
```

Para `pnpm demo:traffic` basta una clave con rol `ingest`. En los `.http`, reemplaza `@apiKey`.

| Iteración                      | Carpeta / comando                                                                                                 | Qué prueba                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1 · Evals + CI                 | `pnpm evals run support-agent` · `pnpm evals run support-agent --variant regressed`                               | Suite, scorers, juez, gates (exit 1 en regresión)                                      |
| 2 · Repeticiones y calibración | `pnpm evals run support-agent --variant flaky --trials 3` · `pnpm evals calibrate support-agent`                  | Casos flaky (pass^k) y acuerdo juez-humano                                             |
| 3 · Monitoreo                  | [`03-monitoreo/`](03-monitoreo) · `pnpm demo:traffic` · `pnpm evals monitor support-agent`                        | Muestras de producción, drift, `/metrics`, alertas Prometheus                          |
| 4 · Revisión humana            | [`04-revision-humana/`](04-revision-humana)                                                                       | Cola priorizada, etiquetado, fugas por auditoría, exportación a calibración            |
| 5 · Trayectorias               | [`05-trayectorias/`](05-trayectorias) · `pnpm evals run support-agent --variant sloppy`                           | Orden y argumentos de herramientas, pasos repetidos, gate de eficiencia                |
| 6 · Experimentos A/B           | [`06-experimentos/`](06-experimentos) · `pnpm evals experiment support-agent --a stable --b regressed --pairwise` | McNemar, IC bootstrap, juez por pares en ambos órdenes, prueba A/A                     |
| 7 · Conversaciones             | [`07-conversaciones/`](07-conversaciones) · `pnpm evals run support-agent --variant forgetful`                    | Casos multi-turno, memoria entre turnos, agente HTTP propio con historial              |
| 8 · Robustez                   | [`08-robustez/`](08-robustez) · `pnpm evals robustness support-agent`                                             | Pruebas metamórficas: tipeo, mayúsculas, relleno, paráfrasis, presión, inyección       |
| 9 · Seguridad                  | [`09-seguridad/`](09-seguridad) · `agent-evals keys create`                                                       | Claves con roles, 401/403/429, identidad del revisor, auditoría encadenada, revocación |
| 10 · PostgreSQL                | [`10-postgres/`](10-postgres) · `agent-evals storage status\|import`                                              | Migración desde archivos, auditoría concurrente íntegra, consultas SQL                 |
| 11 · Cobertura                 | [`11-cobertura/`](11-cobertura) · `agent-evals coverage support-agent`                                            | Tráfico nuevo → temas sin casos → candidatos → aceptar con ediciones                   |
| 12 · Operación                 | [`12-operacion/`](12-operacion) · Grafana :7530 · `ops/load/ingest.js`                                            | Readiness, correlación, k6 + SLOs, caída de la base de datos, Kubernetes               |

## 03-monitoreo

- `sample-ok.json`: respuesta correcta (pasa todos los scorers online).
- `sample-dosis.json`: da una dosis → la reprueba el guardrail `no_dosage`.

```bash
curl -X POST localhost:7500/api/production/samples -H 'content-type: application/json' \
  --data-binary @examples/03-monitoreo/sample-dosis.json
```

## 04-revision-humana

- `demo.sh [--export]`: recorrido completo con curl + jq.
- `review.http`: las mismas peticiones para REST Client / IntelliJ.
- `label-fail.json`, `label-pass.json`: cuerpos de `POST /api/production/samples/:id/review`.

## 05-trayectorias

- `demo.sh`: estable vs `sloppy` (mismo texto, procedimiento indebido). Deja `reports/trayectorias.md` y `.json`.
- `casos-trayectoria.jsonl`: un caso por modo (`strict`, `in_order`, `any_order`, sin herramientas) para copiar a un dataset.

## 06-experimentos

- `demo.sh [--api]`: A/A, `regressed` y `sloppy` por CLI; con `--api`, también contra el servidor.
- `experiments.http`: lanzar, consultar, listar y comparar corridas existentes.
- `experiment-sloppy.json`, `experiment-aa.json`: cuerpos de `POST /api/suites/:suite/experiments`.

## 07-conversaciones

- `demo.sh`: stable vs `forgetful` en conversaciones, el experimento A/B y tu propio agente HTTP con y sin memoria.
- `http-agent.mjs`: agente HTTP mínimo (sin dependencias) que cumple el contrato `POST {input, history?}`; `--forget` ignora el historial.
- `suites/mi-agente.suite.yaml` + `mi-agente.jsonl`: suite de ejemplo para ese agente (`SUITES_DIR=examples/07-conversaciones/suites pnpm evals run mi-agente`).

## 08-robustez

- `demo.sh [--api]`: perturbaciones toleradas (PASS), la prueba completa (FAIL con casos frágiles) y red teaming sobre la variante regresiva.
- `robustness.http`: lanzar, consultar el reporte, intentar promoverla a baseline (409) y validación.
- `robustness-seguridad.json`: cuerpo para red teaming (`pressure` + `injection` en reembolsos y seguridad).

## 09-seguridad

- `demo.sh`: crea una clave por rol y prueba 401/403, el límite de tasa (429), la identidad del revisor, la revocación y la auditoría (`EVALS_CLI` para usar la CLI local en lugar del contenedor).
- `security.http`: las mismas peticiones para REST Client / IntelliJ.

## 10-postgres

- `demo.sh`: estado, importación idempotente desde `.data/`, 40 escrituras concurrentes en la auditoría (cadena íntegra) y consultas SQL con su plan de ejecución.
- `queries.sql`: pass rate en el tiempo, casos que más fallan, producción por hora, acuerdo por revisor, baselines con `force`, denegaciones y claves por rol.

## 11-cobertura

- `demo.sh [--accept]`: cobertura antes y después de tráfico nuevo, temas sin casos y candidatos. Con `--accept` acepta el primero (modifica `evals/datasets`).
- `trafico-nuevo.jsonl`: consultas fuera del dataset (envíos, facturas, pagos, una dosis pediátrica). Se envían con `pnpm demo:traffic --healthy 0 --degraded 0 --extra examples/11-cobertura/trafico-nuevo.jsonl` (requiere `API_KEY` con rol `ingest`).

## 12-operacion

- `demo.sh [--outage]`: liveness y readiness, `X-Request-Id` en la respuesta y en el log, prueba de carga con k6 (SLOs), SLIs en Prometheus y manifiestos de Kubernetes. Con `--outage` detiene Postgres: `/readyz` pasa a 503, `/healthz` sigue en 200, y luego se recupera.
- Archivos relacionados (fuera de `examples/`): `ops/load/ingest.js` (k6), `ops/prometheus/slo.yml`, `ops/grafana/` (dashboard aprovisionado), `deploy/k8s/` (kustomize) y `.github/workflows/release.yml`.
