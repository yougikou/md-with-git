import type { LocalHistoryResult } from './LocalGitRepository';
import type { RepositoryRef } from '../types';
import type { LocalGitRepository } from './LocalGitRepository';

type CompareResult = Awaited<ReturnType<LocalGitRepository['compare']>>;

interface WorkerFileRecord {
  path: string;
  file?: File;
  handle?: FileSystemFileHandle;
}

type WorkerResponse =
  | { type: 'ready' }
  | { type: 'init-error'; error: { name: string; message: string } }
  | { type: 'result'; id: number; result: unknown }
  | { type: 'error'; id: number; error: { name: string; message: string; code?: string } };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

function makeError(data: { name: string; message: string; code?: string }): Error {
  const error = new Error(data.message);
  error.name = data.name;
  if (data.code) Object.assign(error, { code: data.code });
  return error;
}

export class LocalGitRepositoryWorker {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private failure?: Error;
  private resolveReady!: () => void;
  private rejectReady!: (reason: Error) => void;

  constructor(files: WorkerFileRecord[]) {
    this.ready = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.worker = new Worker(new URL('./LocalGitRepository.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      const error = new Error(event.message || '本地 Git Worker 运行失败。');
      this.failure = error;
      this.rejectReady(error);
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
    };
    try {
      this.worker.postMessage({ type: 'init', files });
    } catch (reason) {
      this.worker.terminate();
      this.rejectReady(reason instanceof Error ? reason : new Error(String(reason)));
    }
  }

  private onMessage(message: WorkerResponse): void {
    if (message.type === 'ready') { this.resolveReady(); return; }
    if (message.type === 'init-error') { this.rejectReady(makeError(message.error)); return; }
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    if (message.type === 'error') request.reject(makeError(message.error));
    else request.resolve(message.result);
  }

  private async call<T>(method: string, ...args: unknown[]): Promise<T> {
    await this.ready;
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ type: 'call', id, method, args });
      } catch (reason) {
        this.pending.delete(id);
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      }
    });
  }

  isRepository(): Promise<boolean> { return this.call('isRepository'); }
  getRefs(): Promise<RepositoryRef[]> { return this.call('getRefs'); }
  listFiles(ref?: string, rootPath = ''): Promise<string[]> { return this.call('listFiles', ref, rootPath); }
  readFile(path: string, ref?: string): Promise<Uint8Array> { return this.call('readFile', path, ref); }
  log(path: string, ref?: string, limit = 20): Promise<LocalHistoryResult> { return this.call('log', path, ref, limit); }
  compare(path: string, from: string, to: string): Promise<CompareResult> { return this.call('compare', path, from, to); }

  terminate(): void {
    this.worker.terminate();
    const error = new Error('本地 Git Worker 已关闭。');
    this.failure = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}
