# ADR 0011 — PostgreSQL como almacenamiento operativo, con contrato verificado

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

Los datos operativos (corridas, muestras, experimentos, claves, auditoría) vivían en archivos JSON bajo `.data/`. Varios ADR anteriores dejaron anotados sus límites:

- las estadísticas de revisión recorren hasta 5 000 muestras (ADR 0005);
- la bitácora de auditoría podía tener una carrera entre el servidor y la CLI (ADR 0010);
- no hay forma de consultar los datos sin código;
- con varias réplicas, los archivos no se comparten.

## Decisión

- **Mismos puertos, nuevo adaptador**: los casos de uso no cambian. El composition root elige `STORAGE=file|postgres`, y el compose usa PostgreSQL por defecto. Los archivos siguen siendo el modo sin dependencias (desarrollo, CI de evals).
- **Lo versionado sigue en git**: suites, datasets, calibración y baselines se revisan en PR. La base de datos guarda solo lo operativo.
- **Documento JSONB + columnas indexadas**: el objeto de dominio completo en `data` y, aparte, las columnas por las que se filtra y ordena (suite, fechas, estado, `passed`, `reviewed`). Se eligió esto frente a normalizar cada resultado de caso porque el dominio cambió en casi cada iteración (trials, transcripts, trayectorias). Con JSONB, un campo nuevo no exige migración, y las consultas analíticas siguen siendo posibles (`jsonb_array_elements`, ver `examples/10-postgres/queries.sql`).
- **Migraciones versionadas** (`schema_migrations`), aplicadas al arrancar dentro de una transacción y con candado consultivo: si varias réplicas arrancan a la vez, solo una migra. Una migración publicada nunca se edita.
- **Auditoría transaccional**: `pg_advisory_xact_lock` + leer el último eslabón + insertar, todo en una transacción, con `seq` como clave primaria. Cierra la carrera entre procesos que el JSONL solo podía detectar.
- **Restricciones en la base de datos además del dominio**: índice único parcial para "una clave activa por nombre".
- **Tests de contrato**: una batería común contra memoria, archivos y PostgreSQL (upsert, orden, filtros, límites, viaje completo del documento, auditoría concurrente, importación). Con PostgreSQL usa `TEST_DATABASE_URL`, un esquema propio por corrida que se borra al final, y un servicio en CI. Sin la variable, esos tests se omiten; no fallan.
- **Migración de datos** (`storage import`): idempotente (upsert por id). Copia la bitácora con su cadena intacta, verifica el origen antes (no "lava" una cadena rota) y se niega a mezclar dos bitácoras.
- **SQL siempre parametrizado**. El único identificador dinámico, el esquema, se valida contra un patrón estricto.

## Consecuencias

- `buildContainer` pasó a ser asíncrono: abre el pool y migra antes de aceptar peticiones.
- Si el servidor arranca con PostgreSQL y escribe en la auditoría antes de importar los archivos, la importación de la bitácora se rechaza ("otra cadena"); los demás datos sí se importan. Por eso hay que correr `storage import` justo después del cambio. Fusionar dos cadenas exigiría reencadenar y perdería la verificabilidad.
- El límite de tasa sigue en memoria por instancia: con réplicas haría falta Redis.
- Los repositorios de archivos siguen limitados por volumen. PostgreSQL resuelve el filtrado y el orden; las agregaciones del dominio (drift, revisión) todavía cargan la ventana en memoria, lo cual está bien con ventanas acotadas. Pasarlas a SQL es una optimización posible si crecen.
