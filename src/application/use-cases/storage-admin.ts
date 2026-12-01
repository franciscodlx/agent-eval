import { verifyChain, type ChainVerification } from '../../domain/security/audit.js';
import { DomainError } from '../../domain/shared/errors.js';
import type { CandidateRepository } from '../ports/coverage.js';
import type { ExperimentRepository, RunRepository, SampleRepository } from '../ports/repositories.js';
import type { ApiKeyStore, AuditLog, CryptoProvider } from '../ports/security.js';

/** Todo lo que vive en el almacenamiento operativo (las suites, datasets y baselines viven en git). */
export interface DataStores {
  readonly runs: RunRepository;
  readonly samples: SampleRepository;
  readonly experiments: ExperimentRepository;
  readonly candidates: CandidateRepository;
  readonly keys: ApiKeyStore;
  readonly audit: AuditLog;
}

export interface StorageStatus {
  readonly backend: 'file' | 'postgres';
  readonly schemaVersion: number | null;
  readonly counts: Readonly<
    Record<'runs' | 'samples' | 'experiments' | 'candidates' | 'keys' | 'audit', number>
  >;
  readonly audit: ChainVerification;
  /** Hay datos en archivos que aún no se importaron (solo con backend postgres). */
  readonly importable: boolean;
}

export interface ImportResult {
  readonly runs: number;
  readonly samples: number;
  readonly experiments: number;
  readonly candidates: number;
  readonly keys: number;
  readonly audit: number;
  /** La bitácora ya estaba importada (mismo último hash): no se duplica. */
  readonly auditSkipped: boolean;
}

const ALL = 1_000_000;

async function counts(s: DataStores): Promise<StorageStatus['counts']> {
  const [runs, samples, experiments, candidates, keys, audit] = await Promise.all([
    s.runs.list({ limit: ALL }),
    s.samples.list({ limit: ALL }),
    s.experiments.list({ limit: ALL }),
    s.candidates.list({ limit: ALL }),
    s.keys.list(),
    s.audit.all(),
  ]);
  return {
    runs: runs.length,
    samples: samples.length,
    experiments: experiments.length,
    candidates: candidates.length,
    keys: keys.length,
    audit: audit.length,
  };
}

/**
 * Estado del almacenamiento y migración de los archivos JSON a PostgreSQL. La importación es
 * idempotente (upsert por id) y nunca mezcla bitácoras: la de destino debe estar vacía o ser ya
 * la misma cadena.
 */
export class StorageAdmin {
  constructor(
    private readonly backend: StorageStatus['backend'],
    private readonly target: DataStores,
    /** Archivos de origen; null si el backend ya es de archivos (no hay nada que importar). */
    private readonly source: DataStores | null,
    private readonly schemaVersion: () => Promise<number | null>,
    private readonly crypto: CryptoProvider,
  ) {}

  async status(): Promise<StorageStatus> {
    const [c, entries, version, sourceCounts] = await Promise.all([
      counts(this.target),
      this.target.audit.all(),
      this.schemaVersion(),
      this.source ? counts(this.source) : null,
    ]);
    return {
      backend: this.backend,
      schemaVersion: version,
      counts: c,
      audit: verifyChain(entries, (t) => this.crypto.sha256(t)),
      importable:
        sourceCounts !== null &&
        (Object.keys(sourceCounts) as (keyof typeof sourceCounts)[]).some((k) => sourceCounts[k] > c[k]),
    };
  }

  async importFromFiles(): Promise<ImportResult> {
    const source = this.source;
    if (!source)
      throw new DomainError(
        'El almacenamiento ya es de archivos: no hay nada que importar',
        'not_importable',
      );

    const sourceAudit = await source.audit.all();
    const check = verifyChain(sourceAudit, (t) => this.crypto.sha256(t));
    if (!check.valid) {
      // Importar una cadena rota la "lavaría": se exige investigarla antes.
      throw new DomainError(
        `La bitácora de origen está rota (entrada #${check.brokenAt ?? '?'}: ${check.reason ?? ''})`,
        'audit_broken',
      );
    }

    const [runs, samples, experiments, candidates, keys] = await Promise.all([
      source.runs.list({ limit: ALL }),
      source.samples.list({ limit: ALL }),
      source.experiments.list({ limit: ALL }),
      source.candidates.list({ limit: ALL }),
      source.keys.list(),
    ]);
    for (const r of runs) await this.target.runs.save(r);
    for (const s of samples) await this.target.samples.save(s);
    for (const e of experiments) await this.target.experiments.save(e);
    for (const c of candidates) await this.target.candidates.save(c);
    for (const k of keys) await this.target.keys.save(k);

    const targetAudit = await this.target.audit.all();
    // ¿El destino ya contiene la cadena de origen como prefijo? Basta comparar el hash en la
    // posición del último eslabón de origen: cada hash cubre toda la cadena anterior. (Tras una
    // importación el destino sigue creciendo, empezando por la propia entrada `storage.import`.)
    const lastSource = sourceAudit.at(-1);
    const alreadyImported =
      lastSource !== undefined && targetAudit[sourceAudit.length - 1]?.hash === lastSource.hash;
    let auditSkipped = false;
    if (targetAudit.length === 0) {
      await this.target.audit.import(sourceAudit);
    } else if (alreadyImported) {
      auditSkipped = true;
    } else if (sourceAudit.length > 0) {
      throw new DomainError(
        'La bitácora de destino ya tiene otra cadena: no se mezclan bitácoras (datos importados igual)',
        'audit_conflict',
      );
    }
    return {
      runs: runs.length,
      samples: samples.length,
      experiments: experiments.length,
      candidates: candidates.length,
      keys: keys.length,
      audit: auditSkipped ? 0 : sourceAudit.length,
      auditSkipped,
    };
  }
}
