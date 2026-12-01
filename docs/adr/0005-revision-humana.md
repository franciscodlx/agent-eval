# ADR 0005 — Revisión humana: cola priorizada, auditoría aleatoria y retorno a la calibración

**Estado:** aceptado · **Fecha:** 2026-11-30

## Contexto

La evaluación online (scorers deterministas + juez) decide qué muestra de producción "pasa", y el drift (ADR 0004) alerta cuando ese veredicto empeora. Pero si el evaluador automático se equivoca, el drift también: una respuesta mala que el juez aprueba nunca aparece en ninguna alerta. La calibración del juez (ADR 0003) usa un set fijo, armado a mano, que no ve los fallos nuevos de producción.

## Decisión

- **La etiqueta humana vive en la muestra** (`ProductionSample.review`): veredicto binario, quién revisó, nota, fecha y **motivo por el que entró a la revisión**. Binario por la misma razón que en la calibración: es lo que distintas personas asignan de forma consistente.
- **Cola priorizada** (`buildReviewQueue`, dominio puro): primero las reprobadas, luego las dudosas (un `llm_judge` a menos de `borderlineMargin` de su umbral) y por último una auditoría aleatoria de las aprobadas (`auditRate`).
- **Auditoría determinista**: `auditBucket(id)`, un hash FNV-1a con finalizador fmix32, decide si una muestra se audita. Nadie elige qué auditar y el resultado es reproducible. Sin el finalizador, ids secuenciales caían en la misma franja (lo detectó un test de uniformidad).
- **Dos métricas, dos poblaciones**:
  - _Acuerdo humano-automático_ sobre todo lo revisado. Está sesgado hacia los casos difíciles y así se documenta.
  - _Tasa de fugas_ (aprobadas que una persona reprueba) **solo sobre la auditoría**, con intervalo de Wilson al 95%. Gate `max_escape_rate`, `skipped` hasta reunir `minAuditSamples`.
- **Una corrección conserva el motivo original**: re-etiquetar no saca una muestra de la auditoría.
- **Retorno a la calibración**: `exportToCalibration` agrega lo revisado como `rev-<sampleId>` al JSONL de calibración (idempotente). Los desacuerdos de producción se vuelven ejemplos de la meta-evaluación del juez.
- **Métrica** `agent_evals.review.verdicts` {suite, reason, agreement}: sin ids, respeta la regla de cardinalidad.

## Consecuencias

- La API de revisión no autentica; `reviewer` es declarativo. Se documenta que en producción debe ir detrás del SSO de la organización.
- El juez heurístico offline sin referencia ahora da 0.8 (antes 0.75, justo el umbral). Si no, todo el tráfico offline sería "dudoso" e inundaría la cola. No afecta al modo live.
- La exportación escribe en `evals/calibration/` del repo: el cambio se revisa y commitea como cualquier cambio de dataset.
- Las estadísticas se calculan sobre las últimas 5 000 muestras. Con más volumen conviene un repositorio con consultas agregadas en lugar de archivos JSON.
