# ADR 0001 — Baselines versionados en el repositorio

**Estado:** aceptado · **Fecha:** 2026-11-27

## Contexto

Los gates de regresión comparan cada corrida contra una referencia. Esa referencia podría vivir en una base de datos o en el repositorio.

## Decisión

El baseline de cada suite y modo se guarda como JSON en `evals/baselines/<suite>.<modo>.json` y se commitea junto con el código. Se actualiza explícitamente (`evals run --promote` o `evals baseline <id>`).

## Consecuencias

- Cambiar la referencia es un diff visible en el PR: nadie "baja la vara" sin revisión.
- El CI compara sin infraestructura extra (sin base de datos ni red).
- Offline y live tienen baselines separados y nunca se comparan entre sí.
- Costo: los archivos crecen con el dataset (unos KB por caso). Si molesta, se puede guardar solo el resumen y los veredictos por caso.
