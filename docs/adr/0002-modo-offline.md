# ADR 0002 — Modo offline con dobles deterministas

**Estado:** aceptado · **Fecha:** 2026-11-27

## Contexto

Las evals reales cuestan dinero, requieren secretos (no disponibles en PRs de forks) y no son deterministas. Aun así, el pipeline (carga de datasets, scorers, gates, reportes, trazas) debe probarse siempre.

## Decisión

`EVAL_MODE=auto` elige `live` si hay credenciales de Anthropic y `offline` si no. En offline, el agente demo es un doble determinista (`ScriptedSupportAgent`) y el juez es heurístico (`HeuristicJudge`, recall de términos de la referencia). Ambos se identifican como tales en la corrida (`context.agent`, `context.judgeModel`).

## Consecuencias

- El CI siempre ejecuta el pipeline completo y el gate, con o sin secreto.
- El juez offline **no mide calidad real**: sin referencia devuelve una nota neutral. Por eso las reglas críticas (p. ej. no dar dosis) se expresan también como scorers deterministas, que valen igual en ambos modos.
- La variante `regressed` existe en los dos modos (doble con errores / prompt sin políticas) para demostrar que el gate bloquea.
