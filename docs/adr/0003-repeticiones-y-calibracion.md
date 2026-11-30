# ADR 0003 — Repeticiones por caso, calibración del juez y baseline protegido

**Estado:** aceptado · **Fecha:** 2026-11-30

## Contexto

Tres huecos de confianza en la iteración 1:

1. Un agente LLM no es determinista: un caso que aprueba una vez puede fallar en la siguiente, y con una sola ejecución esa inestabilidad es invisible.
2. El LLM-as-judge decide los gates, pero nada medía si el juez coincide con el criterio humano.
3. "Promover a baseline" aceptaba cualquier corrida completada. Se promovió una corrida de la variante `regressed` (64.7%) desde el dashboard y la referencia bajó sin revisión.

## Decisión

- **`trials`** (suite o `--trials`, de 1 a 10): cada caso se ejecuta N veces, cada vez en su propia traza (`eval.trial`). El caso aprueba solo si aprueba en todas (**pass^k**). Se reporta también pass@1 (`attemptPassRate`) y los casos **flaky** (resultados mixtos), con el gate `maxFlakyCases`, que queda `skipped` con 1 repetición. El costo se compara **por ejecución** para que más repeticiones no parezcan una regresión.
- **Calibración** (`calibration:` en la suite + `agent-evals calibrate`): un JSONL de respuestas con veredicto humano binario. Se calcula acuerdo, kappa de Cohen y tasas de falsos aprobados y falsos reprobados, con umbrales propios. En CI solo corre en live, porque en offline mediría el juez heurístico.
- **Baseline protegido**: `PromoteBaseline` compara la corrida contra la referencia actual y rechaza (`baseline_regression`) si algún gate falla, salvo con `force` explícito.

## Consecuencias

- Con `trials: 3` en live el costo de las evals se triplica. Por eso el default es 1 y en CI se activa bajo demanda (`workflow_dispatch`).
- El set de calibración necesita mantenimiento: cada desacuerdo nuevo entre el juez y una revisión humana debería volverse un ejemplo.
- Con pocos ejemplos de una clase, las métricas de calibración son inestables. El reporte lo advierte por debajo de 5 por clase.
- `force` existe para cambios de comportamiento intencionales. Que quede en el diff del baseline es lo que permite revisarlo.
