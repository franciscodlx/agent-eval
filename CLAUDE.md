# CLAUDE.md — Agent Evals

Plataforma de evals y observabilidad de agentes (Node 22 + TypeScript estricto, Express 5, SDK de Anthropic, OpenTelemetry v3). Docs: `README.md`, `docs/ARCHITECTURE.md`, `docs/adr/`.

## Comandos

- `pnpm check` — typecheck + lint + prettier + tests. Debe quedar verde antes de dar algo por terminado.
- `pnpm evals run <suite> [--variant regressed] [--promote]` — CLI (exit 1 = regresión).
- `docker compose up -d --build` — dashboard :7500 + Jaeger :16686 (OTLP :4318).
- `pnpm dev` — servidor con recarga.

## Reglas

- Clean Architecture: `domain` puro → `application` (casos de uso + puertos) → `infrastructure` / `presentation` → `main`. ESLint falla si se cruza una frontera.
- Un scorer nuevo necesita: variante en `ScorerSpec` (dominio), esquema Zod en `suite-schema.ts`, rama en `ScorerFactory` y tests.
- Un gate que no se puede medir es `skipped`, nunca `pass`. Offline y live no se comparan.
- Los baselines (`evals/baselines/`) se commitean. Si cambias la suite, el dataset, el prompt o el modelo, regenera el baseline con `--promote` en el mismo PR.
- Modelos por defecto: `claude-opus-5-5` para el agente y el juez (configurables por env). Las llamadas usan `fallbacks: 'default'` (beta `server-side-fallback-2026-07-01`).
- Prosa y comentarios en español; identificadores en inglés.
- Puertos ocupados en esta máquina: 4000 (otro proceso) y 7400/7401/7432 (mcp-gateway). Este proyecto usa 7500.
