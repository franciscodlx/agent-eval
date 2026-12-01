# ADR 0007 — Experimentos A/B pareados: McNemar, bootstrap y juez por pares en ambos órdenes

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

Los gates de regresión comparan una corrida contra un baseline con umbrales fijos ("el pass rate no baja más de 5 puntos"). Sirven para bloquear, pero no responden la pregunta de producto: "¿el prompt nuevo (o el modelo más barato) es **mejor**, igual o peor?". Con 17 casos, una diferencia de 2 casos puede ser ruido. Además, un juez LLM que compara dos respuestas tiende a preferir la primera que lee (sesgo de posición).

## Decisión

- **Diseño pareado**: A y B corren sobre el mismo dataset, en paralelo para compartir condiciones de carga, y se comparan caso a caso. Comparar dos pass rates independientes desperdiciaría la información de que el caso es el mismo.
- **Una sola métrica decide**: el pass rate, con el **test exacto de McNemar** (binomial sobre pares discordantes). Es la métrica que gobierna el CI. Exacto y no χ² porque los discordantes suelen ser pocos. Se calcula en espacio logarítmico para no desbordar con n grande.
- **Hallazgos secundarios con intervalos**: diferencia media B − A por scorer, pasos, latencia y costo, con bootstrap pareado (2 000 remuestreos, **semilla fija**). No deciden: con varios scorers alguno saldría "significativo" por azar, y el reporte lo advierte.
- **`insufficient_data`** con menos de 5 pares: lo que no se puede medir no se reporta como "sin diferencia".
- **Juez por pares en ambos órdenes**: cada par se juzga (A,B) y (B,A).
  - Si el juez elige la misma respuesta en ambos órdenes, cuenta como **preferencia firme**.
  - Si contradice su elección, cuenta como **inconsistente**: mide el sesgo de posición y no es victoria de nadie.
  - Si hay una preferencia y un empate, cuenta como **empate**.
  - La tasa de victoria usa solo preferencias firmes, con intervalo de Wilson.
- **Comparar corridas existentes** (`--runs`) exige misma suite, mismo modo y ambas completadas. Sirve para comparar modelos evaluados en momentos distintos sin volver a ejecutar.
- **Exit 1 si B es significativamente peor**, para bloquear en CI un cambio que se propone como mejora.

## Consecuencias

- La prueba A/A (`stable` vs `stable`) da "sin diferencia" (p = 1). Es el control del método.
- El juez por pares no reemplaza a las trayectorias: con `sloppy` el texto es idéntico y empata 17 de 17, mientras McNemar y `trajectory` detectan la regresión.
- Las corridas A y B se guardan como corridas normales. El experimento solo referencia sus ids, así que también aparecen en el historial y en Jaeger.
- Con `trials` distintos en A y B, el pass rate pass^k no es comparable, y se advierte.
- No hay corrección por comparaciones múltiples en los hallazgos secundarios (se documenta en lugar de aplicarla). Si en el futuro decidieran, habría que aplicar Holm-Bonferroni.
