# ADR 0004 — Monitoreo de producción: drift en la app y métricas OTel en Prometheus

**Estado:** aceptado · **Fecha:** 2026-11-30

## Contexto

Las muestras de producción se puntuaban una por una, pero nada avisaba si la calidad del agente empezaba a degradarse después de un deploy. Las trazas sirven para investigar un caso concreto, no para alertar sobre una tendencia.

## Decisión

- **Drift en el dominio** (`assessDrift`): compara la ventana de las últimas N muestras con la ventana anterior y aplica los umbrales de `monitoring:` de la suite. Se reutilizan los `GateResult` de CI. Sin muestras suficientes el estado es `insufficient_data`, nunca `ok`.
- **Métricas OTel con lector Prometheus (pull)**, montadas en la app como `GET /metrics`, sin abrir un puerto aparte. El puerto `EvalMetrics` aísla a la aplicación del SDK. Para empujar por OTLP basta añadir un `PeriodicExportingMetricReader` en `infrastructure/telemetry/metrics.ts`.
- **Dos niveles de alerta**: el estado calculado por la app (`agent_evals_production_health`), que entiende ventanas y scorers, y reglas PromQL sobre contadores crudos para quien prefiera definir umbrales en Prometheus.
- **`agent-evals monitor`** sale con 1 cuando hay alerta, para ejecutarlo desde cron o un job programado sin depender de Prometheus.

## Consecuencias

- Las ventanas son por número de muestras, no por tiempo. Eso hace el veredicto estable con tráfico irregular; un tráfico muy bajo tarda más en detectar el drift.
- El gauge de salud se recalcula cada 30 s en el servidor. La CLI no expone métricas porque no tiene a quién servirlas.
- Etiquetas de baja cardinalidad (suite, modo, scorer, resultado). El detalle por caso queda en las trazas.
