import { LocalGitRepository } from './LocalGitRepository';

interface WorkerFileRecord {
  path: string;
  file?: File;
  handle?: FileSystemFileHandle;
}

type WorkerRequest =
  | { type: 'init'; files: WorkerFileRecord[] }
  | { type: 'call'; id: number; method: string; args: unknown[] };

type WorkerResponse =
  | { type: 'ready' }
  | { type: 'init-error'; error: { name: string; message: string } }
  | { type: 'result'; id: number; result: unknown }
  | { type: 'error'; id: number; error: { name: string; message: string; code?: string } };

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

const normalize = (path: string) => path.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+/g, '/');
let files = new Map<string, WorkerFileRecord>();
let repository: LocalGitRepository | undefined;

async function readLocalFile(path: string): Promise<Uint8Array | null> {
  const record = files.get(normalize(path));
  if (!record) return null;
  const file = record.file || (record.handle ? await record.handle.getFile() : undefined);
  return file ? new Uint8Array(await file.arrayBuffer()) : null;
}

function errorData(reason: unknown): { name: string; message: string; code?: string } {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  const code = (error as Error & { code?: unknown }).code;
  return { name: error.name, message: error.message, ...(typeof code === 'string' && code ? { code } : {}) };
}

workerScope.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    files = new Map(data.files.map((record) => [normalize(record.path), record]));
    repository = new LocalGitRepository(readLocalFile, () => files.keys());
    workerScope.postMessage({ type: 'ready' });
    return;
  }
  const target = repository;
  if (!target) {
    workerScope.postMessage({ type: 'error', id: data.id, error: { name: 'Error', message: '本地 Git Worker 尚未初始化。' } });
    return;
  }
  try {
    const [first, second, third] = data.args;
    let result: unknown;
    switch (data.method) {
      case 'isRepository': result = await target.isRepository(); break;
      case 'getRefs': result = await target.getRefs(); break;
      case 'listFiles': result = await target.listFiles(first as string | undefined, second as string | undefined); break;
      case 'readFile': result = await target.readFile(first as string, second as string | undefined); break;
      case 'log': result = await target.log(first as string, second as string | undefined, third as number | undefined); break;
      case 'compare': result = await target.compare(first as string, second as string, third as string); break;
      default: throw new Error(`未知的本地 Git Worker 操作：${data.method}`);
    }
    workerScope.postMessage({ type: 'result', id: data.id, result });
  } catch (reason) {
    workerScope.postMessage({ type: 'error', id: data.id, error: errorData(reason) });
  }
};
