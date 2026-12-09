import { GitHubError, type GitHubClient } from './client.ts';

/**
 * Reads files of another repository through the read-only client and the
 * contents endpoint, as CODEOWNERS is read at a base commit
 * (queue/relevance.ts). Used by the queue's lens preview (#593) and by the
 * team policy repository (#594).
 */

export interface ContentsEntry {
  name: string;
  path: string;
  type: string;
  size: number;
}

const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');
const refQuery = (ref: string | null): string => (ref === null ? '' : `?ref=${encodeURIComponent(ref)}`);

/** The entries of one directory at `ref`, or null when it is not there. Any other failure throws. */
export async function listDirectory(client: GitHubClient, repository: string, path: string, ref: string | null): Promise<ContentsEntry[] | null> {
  let data: unknown;
  try {
    ({ data } = await client.get<unknown>(`/repos/${repository}/contents/${encodePath(path)}${refQuery(ref)}`));
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
  if (!Array.isArray(data)) return null;
  return data.flatMap((raw: unknown) => {
    const entry = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const { name, type, size } = entry;
    return typeof name === 'string' && typeof entry['path'] === 'string' && typeof type === 'string'
      ? [{ name, path: entry['path'], type, size: typeof size === 'number' ? size : 0 }]
      : [];
  });
}

/** One text file at `ref`, or null when it is not there or the endpoint will not inline it. Any other failure throws. */
export async function readTextFile(client: GitHubClient, repository: string, path: string, ref: string | null): Promise<string | null> {
  let data: { type?: unknown; encoding?: unknown; content?: unknown };
  try {
    ({ data } = await client.get<{ type?: unknown; encoding?: unknown; content?: unknown }>(`/repos/${repository}/contents/${encodePath(path)}${refQuery(ref)}`));
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
  if (data?.type !== 'file' || data.encoding !== 'base64' || typeof data.content !== 'string') return null;
  return Buffer.from(data.content, 'base64').toString('utf8');
}
