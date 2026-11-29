import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Where issued documents are kept. Files are written once and never overwritten. */
export interface DocumentStore {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
}

export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Filesystem store for development and tests. Production will use encrypted object storage in Sydney. */
export function fileStore(baseDir: string): DocumentStore {
  const resolve = (key: string) => {
    const full = path.resolve(baseDir, key);
    if (!full.startsWith(path.resolve(baseDir) + path.sep)) throw new Error(`Invalid document key: ${key}`);
    return full;
  };
  return {
    async put(key, bytes) {
      const full = resolve(key);
      await mkdir(path.dirname(full), { recursive: true });
      try {
        await writeFile(full, bytes, { flag: 'wx' }); // 'wx': never overwrite — issued documents are immutable
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        // Re-issuing identical bytes (e.g. a retry after a failure) is harmless; different bytes are refused.
        if (!(await readFile(full)).equals(bytes)) throw new Error(`Document ${key} already exists with different content`);
      }
    },
    async get(key) {
      return readFile(resolve(key));
    },
  };
}
