# ADR 0006 — Evaluación de trayectorias: orden, argumentos y eficiencia de las herramientas

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

El scorer `tool_calls` solo comprobaba **qué** herramientas se llamaron (`expectedTools` / `forbiddenTools`). No detectaba:

- **Orden**: reembolsar y luego verificar pasaba igual que verificar y luego reembolsar.
- **Argumentos**: consultar `ORD-9999` en lugar de `ORD-1001` pasaba.
- **Eficiencia**: consultar el mismo pedido dos veces pasaba. Esos pasos de más cuestan latencia y tokens en un agente real.

La variante `sloppy` lo demuestra: da el mismo texto que la estable, y el juez, `contains` y los guardrails le dan 100%.

## Decisión

- **`expectedTrajectory` en el caso** con tres modos de orden y argumentos como **subconjunto**: solo se fijan las claves que importan, para no atar el caso a detalles irrelevantes como el texto libre del motivo. Los textos se comparan normalizados.
- **Algoritmos según el modo**:
  - `in_order`: subsecuencia con emparejamiento voraz, que es óptimo para este caso.
  - `any_order`: emparejamiento bipartito máximo (Kuhn). El voraz falla cuando un paso genérico consume la llamada que necesitaba uno específico.
  - `strict`: alineamiento LCS, para que el diagnóstico culpe a la llamada insertada y no a todas las posteriores (un diff posicional lo hacía; se corrigió durante la iteración).
- **Defectos de forma** (llamadas repetidas, `maxSteps` excedido, llamadas extra en `strict`) reprueban el caso y limitan el score a 0.5. El resultado puede estar bien, pero el procedimiento no.
- **Eficiencia a nivel corrida**: `avgToolCalls` y `redundantToolCalls` en el resumen, el gate `maxToolCallsIncreasePct` contra el baseline y el histograma `agent_evals.case.tool_calls`.
- **Privacidad en trazas**: `eval.trajectory` lleva solo nombres de herramientas. Los argumentos pueden contener datos personales y ya se pueden ver en el detalle de la corrida.

## Consecuencias

- Cambiar la suite y el dataset obligó a regenerar el baseline offline (`run_20261201T015426_5f9dee`), como exige la regla de baselines.
- Los baselines anteriores no tienen `avgToolCalls`: el gate queda `skipped`, nunca `pass`.
- `tool_calls` y `trajectory` se solapan en parte. Se mantienen ambos porque `tool_calls` es la forma rápida de expresar "nunca llames a X", y `trajectory` describe el procedimiento.
- Un procedimiento legítimamente distinto (por ejemplo, consultar stock antes de reembolsar) requiere `in_order` y no `strict`. Elegir `strict` es una decisión deliberada del caso.
