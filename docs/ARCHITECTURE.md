# Arquitectura

## Capas (Clean Architecture)

```
src/
  domain/          Puro, sin I/O. Casos, scores, corridas, resumen, comparación y gates.
  application/     Casos de uso + puertos (interfaces). No conoce Claude, OTel ni el disco.
  infrastructure/  Adaptadores: agentes (Claude, HTTP, doble offline), jueces, archivos, OTel, pino.
  presentation/    CLI, API HTTP y reportes (consola, Markdown, JUnit). Solo usa casos de uso.
  main/            Composition root: config (Zod) + cableado + puntos de entrada.
```

La dependencia solo apunta hacia dentro y **ESLint falla** si se cruza una frontera (`eslint.config.mjs`).

## Flujo de una corrida

```
RunSuite.start(suite)
  ├─ SuiteRepository → suite + dataset (validados con Zod)
  ├─ AgentResolver   → AgentUnderTest (según suite y modo)
  ├─ ScorerFactory   → scorers declarados
  └─ por caso (concurrencia limitada) × trials (en serie), una traza por repetición:
       eval.case                      ← eval.run.id, eval.case.id, eval.trial, eval.passed, eval.score.*, eval.turns
       ├─ agent.invoke                (o un agent.turn por mensaje si el caso tiene followUps;
       │                               el runner pasa el historial: los agentes no guardan estado)
       │   ├─ anthropic.messages.create   (spans del SDK de Anthropic, mismo tracer provider)
       │   └─ tool.<nombre>
       └─ eval.judge                  ← gen_ai.request.model, eval.score
           └─ anthropic.messages.create
  → summarize() → RunRepository.save()
  → aggregateAttempts(): pass^k (aprueba solo si aprueba en todas) + flaky
  → summarize(): incluye pasos por ejecución (avgToolCalls) y llamadas repetidas
scoreTrajectory(caso, salida) → evaluateTrajectory(): strict (alineamiento LCS) | in_order
  (subsecuencia) | any_order (emparejamiento bipartito) + repetidas + maxSteps
CompareWithBaseline → compareRuns(candidata, baseline, gates) → RegressionReport
PromoteBaseline     → exige que la corrida pase los gates (o force explícito)

ProductionSamples.evaluate(muestra) → scorers online → SampleRepository + EvalMetrics
MonitorProduction.health(suite)
  └─ assessDrift(): ventana reciente vs anterior → ok | alert | insufficient_data → gauge de salud
     (el servidor lo recalcula cada 30 s; Prometheus lo lee en /metrics)

DatasetCoverage
  ├─ report(suite): analyzeCoverage(casos, muestras recientes, última corrida) → cobertura, huecos agrupados,
  │                 herramientas sin casos, scorers poco aplicados → gate + métrica
  ├─ generate(suite): huecos + fallos de producción → CaseDrafter (reglas | Claude) → CandidateRepository
  └─ accept/reject: toEvalCase(candidato, ediciones) → SuiteRepository.appendCase (auditado)

Almacenamiento: los casos de uso dependen de puertos (RunRepository, SampleRepository,
ExperimentRepository, ApiKeyStore, AuditLog). El composition root elige el backend:
  STORAGE=file     → JSON en DATA_DIR
  STORAGE=postgres → openDatabase() (pool + migraciones con candado) → repositorios PostgreSQL
  test             → memoria
StorageAdmin.importFromFiles(): archivos → PostgreSQL (upsert idempotente; auditoría copiada con su cadena)

Petición HTTP → observability (X-Request-Id, log de acceso, http.server.request.duration por ruta plantilla)
  → authenticate (Bearer → AccessControl.authenticate: hash + comparación en tiempo constante)
  → guard(permiso) (403 auditado) → caso de uso → audit(acción) → AuditTrail → AuditLog (JSONL encadenado)

RunRobustness.start({kinds})           ← pruebas metamórficas
  ├─ perturbCase(caso, tipo, Perturber)  (reglas deterministas; paráfrasis con Claude en live)
  ├─ RunSuite.start({cases: originales + variantes, purpose: 'robustness'})
  └─ analyzeRobustness(): solo variantes de casos que pasaban → robustez por tipo + casos frágiles → gate

RunExperiment.start({a, b, pairwise})  ← A/B pareado
  ├─ RunSuite.start(A) ∥ RunSuite.start(B)   (mismo dataset, en paralelo)
  ├─ analyzeExperiment(): McNemar exacto (pass rate) + bootstrap con semilla (scorers, pasos, latencia, costo)
  ├─ (pairwise) por caso: PairwiseJudge(A,B) y PairwiseJudge(B,A) → combineOrders → summarizePairwise
  └─ ExperimentRepository + EvalMetrics.experimentFinished

ReviewProduction                       ← human-in-the-loop sobre producción
  ├─ queue(suite)   → buildReviewQueue(): reprobadas → dudosas (juez ≈ umbral) → auditoría (hash del id)
  ├─ review(sample) → HumanReview {verdict, reviewer, reason} en la muestra + EvalMetrics.sampleReviewed
  ├─ stats(suite)   → reviewStats(): acuerdo humano/automático + fugas (solo auditoría, IC Wilson) → gate
  └─ exportToCalibration(suite) → SuiteRepository.appendCalibration(rev-<id>) → alimenta CalibrateJudge

CalibrateJudge.execute(suite)          ← meta-evaluación del juez
  ├─ SuiteRepository.loadCalibration → ejemplos con etiqueta humana (aprueba/reprueba)
  └─ por ejemplo: eval.calibration → eval.judge
  → computeAgreement(): acuerdo, kappa de Cohen, falsos aprobados/reprobados → calibrationGates()
```

`traceId` se guarda en cada `CaseResult`: del reporte del PR o del dashboard se salta directo a la traza en Jaeger.

## Decisiones clave

- **Scorers deterministas primero; juez LLM después.** Las reglas (herramientas, textos, regex, latencia) son baratas y no son ambiguas; el juez cubre lo que no se expresa como regla. Un scorer sin expectativas para el caso queda `skipped` y no cuenta.
- **Juez robusto.** Salida estructurada (`messages.parse` + Zod), razonamiento antes que nota, escala 1–5 normalizada, el texto del agente se trata como dato (anti prompt injection) y fallbacks del servidor ante negativas. Si el juez falla, el scorer puntúa 0 con la causa; la corrida no se cae.
- **Gates honestos.** Lo que no se puede medir (sin baseline, base 0, modos distintos) queda `skipped`, nunca `pass`. Offline y live jamás se comparan.
- **Baseline en git y protegido.** Cambiar la referencia es un diff revisable; el CI no necesita base de datos. Promover una corrida que no pasa los gates exige `force` (ADR 0003).
- **Trazas + métricas.** Las trazas (OTLP → Jaeger) explican un caso; las métricas (OTel → `/metrics` → Prometheus) muestran tendencias y alimentan alertas. Las métricas no llevan ids de caso, de corrida ni de traza, para no disparar la cardinalidad (ADR 0004).
- **Operable**: liveness ≠ readiness, drenaje en el apagado, SLOs con alertas por consumo del presupuesto, prueba de carga con umbrales = SLO y despliegue de referencia endurecido (ADR 0013).
- **Dataset que sigue al tráfico real.** La cobertura se mide sin LLM (similitud de términos con entidades normalizadas); los huecos se convierten en candidatos que una persona decide (ADR 0012).
- **Puertos con contrato verificado.** Memoria, archivos y PostgreSQL pasan la misma batería de tests; cambiar de backend es configuración, no código (ADR 0011).
- **Seguridad por defecto.** Claves con roles de mínimo privilegio, identidad tomada de la clave, auditoría encadenada y límite de tasa en la ingesta. RBAC y cadena son dominio puro; la criptografía es un puerto (ADR 0010).
- **Robustez sin escribir casos nuevos.** Relaciones metamórficas: la variante hereda las expectativas del caso. Las perturbaciones están controladas (un tipo de cambio a la vez) y son reproducibles (ADR 0009).
- **Conversaciones con agentes sin estado.** El runner conduce los turnos y pasa el historial, igual que una API de chat. Las expectativas finales, las de cada turno y la trayectoria de toda la conversación se evalúan por separado (ADR 0008).
- **Experimentos con estadística honesta.** Diseño pareado, decisión por McNemar en una sola métrica, intervalos como hallazgos secundarios y juez por pares en ambos órdenes contra el sesgo de posición (ADR 0007).
- **Trayectorias, no solo respuestas.** El scorer `trajectory` evalúa orden y argumentos de las herramientas y la eficiencia del camino; el gate `tool_calls_increase` bloquea agentes que se vuelven más largos (ADR 0006).
- **Repeticiones y calibración.** Un agente LLM no es determinista y un juez LLM puede equivocarse: `trials` mide estabilidad (pass^k, casos flaky) y `calibrate` mide al juez contra etiquetas humanas (ADR 0003).
- **Humanos como referencia, con estadística honesta.** La cola prioriza lo útil (fallos y dudas), pero la tasa de fugas se mide solo en una auditoría aleatoria, porque la cola está sesgada a propósito. Las etiquetas vuelven al set de calibración del juez (ADR 0005).
- **Modo offline de primera clase.** El mismo pipeline corre sin secretos (PRs de forks, desarrollo local) con dobles deterministas claramente etiquetados.

## Extender

- **Nuevo agente**: implementar `AgentUnderTest` en `infrastructure/agents/` y añadir su `AgentSpec` (dominio + esquema Zod + `DefaultAgentResolver`). Para agentes externos basta `type: http`.
- **Nuevo scorer**: función pura en `domain/scoring/` (o clase en `application/scoring/` si usa puertos), variante en `ScorerSpec` + esquema Zod + `ScorerFactory`. El `switch` exhaustivo obliga a cubrir el caso.
- **Otra persistencia** (Postgres, S3): implementar `RunRepository` / `SampleRepository` / `BaselineStore` y cablear en `main/container.ts`.
- **Otro backend de trazas**: solo `OTEL_EXPORTER_OTLP_ENDPOINT` (Honeycomb, Grafana, Datadog, Langfuse… cualquiera con OTLP/HTTP).
