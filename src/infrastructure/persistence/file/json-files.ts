import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Escritura atómica: tmp + rename, para no dejar JSON a medias si el proceso muere. */
export async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

export async function readJsonOrNull<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readAllJson<T>(dir: string): Promise<T[]> {
  await mkdir(dir, { recursive: true });
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
  const items = await Promise.all(files.map((f) => readJsonOrNull<T>(join(dir, f))));
  return items.filter((i): i is Awaited<T> => i !== null);
}

/** Los ids se usan como nombre de archivo: solo [\w.-] y sin componentes "..". */
export const isSafeId = (id: string): boolean => /^[\w.-]+$/.test(id) && !id.includes('..');

export function safeFileName(id: string): string {
  if (!isSafeId(id)) throw new Error(`Identificador inválido: ${id}`);
  return id;
}
