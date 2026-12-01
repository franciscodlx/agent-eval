# ADR 0013 — Operación en producción: probes, correlación, SLOs, carga y despliegue

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

La plataforma corría bien en el compose, pero le faltaba lo necesario para operarla como servicio:

- `/healthz` decía "ok" aunque la base de datos estuviera caída;
- un reinicio cortaba peticiones en curso;
- los logs no se podían correlacionar con una petición;
- no había métricas de la API ni objetivos (SLO) que vigilar;
- no se sabía cuánta carga aguanta la ingesta;
- no existía un despliegue de referencia fuera del compose.

## Decisión

- **Liveness ≠ readiness**:
  - `/healthz` no toca dependencias: reiniciar el proceso no arregla una base de datos caída.
  - `/readyz` verifica la base de datos (o el directorio de datos) y las suites, con un plazo por verificación. Responde 503 si algo falla o si la instancia está drenando. Es público para las probes, así que los errores van acotados y con las cadenas de conexión censuradas.
- **Apagado ordenado**: SIGTERM → readiness 503 → espera `SHUTDOWN_DRAIN_MS` → `server.close` → se vacían trazas, métricas y el pool. Timeouts de servidor contra clientes lentos, con keep-alive mayor que el del balanceador.
- **Correlación**: `X-Request-Id` (se respeta el del cliente si es válido) en la respuesta y en el log de acceso JSON. Las probes, `/metrics` y los estáticos no se registran.
- **Métrica HTTP con convenciones semánticas de OTel** (`http.server.request.duration`, segundos, buckets recomendados). La ruta va como **plantilla**; lo rechazado antes de una ruta se agrupa como `unauthenticated` o `unmatched`, así la cardinalidad no crece con URLs inventadas.
- **SLOs sobre la ruta crítica**, la ingesta de producción: 99.5% sin 5xx (los 4xx, incluido el 429, son del cliente) y 99% < 250 ms. Alertas por consumo del presupuesto de error en dos ventanas: 14.4× en 1 h y 5 min → page; 6× en 6 h y 30 min → ticket.
- **Prueba de carga con k6** cuyos umbrales son los SLO:
  - sostenido bajo el límite de tasa: 0 errores, 0 rechazos, p95 < 250 ms;
  - ráfaga sobre el límite: debe haber 429 con `Retry-After`, ningún 5xx, y lo aceptado sigue rápido.
- **Grafana aprovisionado desde el repo** (datasource y dashboard en JSON, cambios desde la UI deshabilitados): el dashboard es código y se revisa en PR.
- **Despliegue de referencia en Kubernetes** (kustomize, validado con kubeconform en modo estricto):
  - namespace con Pod Security `restricted`; sin root, sin escalada de privilegios, sin capacidades;
  - sistema de archivos de solo lectura con `emptyDir` para `/tmp` y datos; sin token de service account;
  - probes de arranque, liveness y readiness; rolling update sin pérdida de capacidad;
  - HPA, PDB, spread por nodo y NetworkPolicy que deniega por defecto;
  - sin límite de CPU (evita el throttling), con límite de memoria.
- **Release**: imagen multi-arquitectura en GHCR con SBOM, procedencia y attestation. Trivy escanea la imagen construida localmente **antes** de publicar y bloquea con CRITICAL/HIGH que tengan parche.

## Consecuencias

- Resultado local de la carga: sostenido con p95 de 6.5 ms y 0 errores; ráfaga con 361 respuestas 429 y 0 errores 5xx. La ingesta no es el cuello de botella; el límite de tasa protege sin degradar lo que acepta.
- **Correcciones durante la iteración**:
  - Sin ningún 5xx, la razón de errores daba "sin datos" en Prometheus (el panel quedaba vacío justo cuando todo iba bien); el numerador lleva `or vector(0)`.
  - Con el sistema de archivos de solo lectura, las escrituras a artefactos versionados (dataset, baseline) daban 500; ahora responden 409 `read_only_artifacts`.
  - El exportador de Prometheus de esta versión no agrega el sufijo de unidad: la métrica se llama `http_server_request_duration` (la unidad, segundos, va en `# UNIT`).
- No hay trazas por petición HTTP (solo por caso de eval y muestra online). Agregar la instrumentación HTTP de OTel uniría cada petición con su `requestId`.
- El límite de tasa y el drenaje son por instancia; con varias réplicas el límite efectivo es N veces el configurado (Redis lo resolvería).
