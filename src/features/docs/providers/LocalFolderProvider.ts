import type {
  AssetQuery, Commit, CompareQuery, DiffResult, FileQuery, HistoryQuery, HistoryResult, RepositoryEntry, RepositoryProvider, RepositoryRef, TreeQuery,
} from '../types';
import type { LocalFolderSelection } from '../LocalFolderPicker';
import { loadLocalFolderHandles, saveLocalFolderHandles } from '../localPersistence';
import type { LocalGitRepository } from './LocalGitRepository';
import { LocalGitRepositoryWorker } from './LocalGitRepositoryWorker';
import { createAssetUrl } from '../assetUrls';

interface LocalFileRecord {
  file?: File;
  handle?: FileSystemFileHandle;
}

type PermissionAwareFileHandle = FileSystemFileHandle & {
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
};

export type LocalFolderMode = 'folder' | 'git';

export class LocalFolderPermissionError extends Error {
  constructor() {
    super('本地文件夹访问权限已失效。请点击“重新授权”继续，或重新选择文件夹。');
    this.name = 'LocalFolderPermissionError';
  }
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+/g, '/');
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function isPermissionDenied(reason: unknown): boolean {
  return (typeof DOMException !== 'undefined' && reason instanceof DOMException) ? reason.name === 'NotAllowedError' : Boolean(reason && typeof reason === 'object' && 'name' in reason && (reason as { name?: unknown }).name === 'NotAllowedError');
}

export class LocalFolderProvider implements RepositoryProvider {
  readonly kind = 'local' as const;
  private readonly mode: LocalFolderMode;
  private readonly files = new Map<string, LocalFileRecord>();
  private ready: Promise<void> = Promise.resolve();
  private gitRepository?: LocalGitRepository | LocalGitRepositoryWorker;
  private gitDetection?: Promise<LocalGitRepository | LocalGitRepositoryWorker | undefined>;

  constructor(files: Iterable<LocalFolderSelection>, mode: LocalFolderMode = 'folder') {
    this.mode = mode;
    this.replaceSelections(files);
  }

  replaceSelections(files: Iterable<LocalFolderSelection>) {
    if (this.gitRepository instanceof LocalGitRepositoryWorker) this.gitRepository.terminate();
    this.files.clear();
    this.gitRepository = undefined;
    this.gitDetection = undefined;
    const selectedFiles = [...files].map((item) => {
      if ('handle' in item) return { handle: item.handle, path: item.path };
      if ('file' in item) return { file: item.file, path: item.path };
      return { file: item, path: item.webkitRelativePath || item.name };
    });
    const rawPaths = selectedFiles.map((item) => normalizePath(item.path));
    const firstParts = rawPaths.map((path) => path.split('/')[0]);
    const usesNativeHandles = selectedFiles.some((item) => Boolean(item.handle));
    const hasBrowserRelativePaths = selectedFiles.some((item) => Boolean(item.file?.webkitRelativePath));
    const commonRoot = !usesNativeHandles && hasBrowserRelativePaths && firstParts.length > 0 && firstParts.every((part) => part === firstParts[0]) ? `${firstParts[0]}/` : '';
    selectedFiles.forEach((item, index) => {
      const path = commonRoot ? rawPaths[index].slice(commonRoot.length) : rawPaths[index];
      this.files.set(path, { file: item.file, handle: item.handle });
    });
  }

  private async getReadPermission(handle: FileSystemFileHandle, request = false): Promise<PermissionState> {
    const permissionHandle = handle as PermissionAwareFileHandle;
    if (!permissionHandle.queryPermission) return 'granted';
    try {
      const permission = await permissionHandle.queryPermission({ mode: 'read' });
      if (permission !== 'prompt' || !request || !permissionHandle.requestPermission) return permission;
      return permissionHandle.requestPermission({ mode: 'read' });
    } catch (reason) {
      if (isPermissionDenied(reason)) return 'denied';
      // Older WebKit/Electron implementations can expose file handles without the permission methods.
      return 'granted';
    }
  }

  private async readHandleFile(handle: FileSystemFileHandle): Promise<File> {
    if (await this.getReadPermission(handle) !== 'granted') throw new LocalFolderPermissionError();
    try {
      return await handle.getFile();
    } catch (reason) {
      if (isPermissionDenied(reason)) throw new LocalFolderPermissionError();
      throw reason;
    }
  }

  async requestReadPermission(): Promise<void> {
    await this.ready;
    const handles = [...this.files.values()].flatMap((record) => record.handle ? [record.handle] : []);
    for (const handle of handles) {
      if (await this.getReadPermission(handle, true) !== 'granted') throw new LocalFolderPermissionError();
    }
  }

  private async ensureReadPermission(): Promise<void> {
    const handle = [...this.files.values()].find((record) => record.handle)?.handle;
    if (handle && await this.getReadPermission(handle) !== 'granted') throw new LocalFolderPermissionError();
  }

  private async readBytes(path: string): Promise<Uint8Array | null> {
    const file = this.files.get(normalizePath(path));
    if (!file) return null;
    const fileObject = file.file || (file.handle ? await this.readHandleFile(file.handle) : undefined);
    if (!fileObject) return null;
    return new Uint8Array(await fileObject.arrayBuffer());
  }

  private async getGitRepository(): Promise<LocalGitRepository | LocalGitRepositoryWorker | undefined> {
    await this.ready;
    if (this.mode !== 'git') return undefined;
    if (this.gitRepository) return this.gitRepository;
    if (!this.gitDetection) {
      this.gitDetection = (async () => {
        await this.ensureReadPermission();
        if (typeof Worker !== 'undefined') {
          let workerRepository: LocalGitRepositoryWorker | undefined;
          try {
            // Git reads object, ref, and pack files from .git; repository content is stored in Git trees.
            const files = [...this.files.entries()].filter(([path]) => path.startsWith('.git/')).map(([path, record]) => ({ path, file: record.file, handle: record.handle }));
            workerRepository = new LocalGitRepositoryWorker(files);
            if (await workerRepository.isRepository()) {
              this.gitRepository = workerRepository;
              return workerRepository;
            }
            workerRepository.terminate();
            if (!this.files.has('.git/HEAD')) return undefined;
          } catch (reason) {
            workerRepository?.terminate();
            if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
            // If Worker creation or handle cloning is unavailable, keep the existing main-thread path.
          }
        }
        const { LocalGitRepository: MainThreadLocalGitRepository } = await import('./LocalGitRepository');
        const candidate = new MainThreadLocalGitRepository((path) => this.readBytes(path), () => this.files.keys());
        try {
          if (await candidate.isRepository()) {
            this.gitRepository = candidate;
            return candidate;
          }
        } catch (reason) {
          if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
          // Git 专用模式检测失败，交由调用方显示配置错误。
        }
        return undefined;
      })();
    }
    const detection = this.gitDetection;
    return detection.catch((reason) => {
      if (this.gitDetection === detection) this.gitDetection = undefined;
      throw reason;
    });
  }

  setReady(ready: Promise<void>) {
    this.ready = ready;
  }

  async isGitRepository(): Promise<boolean> {
    return Boolean(await this.getGitRepository());
  }

  async getTree(input: TreeQuery): Promise<RepositoryEntry[]> {
    await this.ready;
    await this.ensureReadPermission();
    const root = normalizePath(input.rootPath || '');
    const gitRepository = await this.getGitRepository();
    if (gitRepository) {
      try {
        const paths = await gitRepository.listFiles(input.ref, root);
        return paths.map((path) => ({ path, type: 'file' as const }));
      } catch (reason) {
        if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
        throw new Error(`无法读取本地 Git 文档树：${errorMessage(reason)}`);
      }
    }
    return [...this.files.entries()]
      .filter(([path]) => !root || path === root || path.startsWith(`${root}/`))
      .map(([path, record]) => ({ path, type: 'file' as const, size: record.file?.size }));
  }

  async getRefs(_input: TreeQuery): Promise<RepositoryRef[]> {
    const gitRepository = await this.getGitRepository();
    if (!gitRepository) return [];
    try {
      return await gitRepository.getRefs();
    } catch (reason) {
      if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
      throw new Error(`无法读取本地 Git 版本信息：${errorMessage(reason)}`);
    }
  }

  async getFile(input: FileQuery): Promise<string> {
    await this.ready;
    const gitRepository = await this.getGitRepository();
    if (gitRepository) {
      try {
        return new TextDecoder().decode(await gitRepository.readFile(input.path, input.ref));
      } catch (reason) {
        if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
        throw new Error(`无法读取本地 Git 文档“${input.path}”：${errorMessage(reason)}`);
      }
    }
    const file = this.files.get(normalizePath(input.path));
    if (!file) throw new Error(`本地文件不存在：${input.path}`);
    const fileObject = file.file || (file.handle ? await this.readHandleFile(file.handle) : undefined);
    if (!fileObject) throw new Error(`无法读取本地文件：${input.path}`);
    return fileObject.text();
  }

  async getAssetUrl(input: AssetQuery): Promise<string> {
    await this.ready;
    const path = normalizePath(input.path);
    const file = this.files.get(path);
    const gitRepository = await this.getGitRepository();
    if (!file && !gitRepository) return '';
    if (gitRepository) {
      try {
        const bytes = await gitRepository.readFile(path, input.ref);
        const blobBytes = new Uint8Array(bytes.byteLength);
        blobBytes.set(bytes);
        return createAssetUrl(new Blob([blobBytes.buffer]));
      } catch {
        return '';
      }
    }
    if (!file) return '';
    const fileObject = file.file || (file.handle ? this.readHandleFile(file.handle) : undefined);
    if (fileObject instanceof Promise) return fileObject.then((value) => {
      return createAssetUrl(value);
    });
    if (!fileObject) return '';
    return createAssetUrl(fileObject);
  }

  async getFileHistory(input: HistoryQuery): Promise<HistoryResult> {
    const gitRepository = await this.getGitRepository();
    if (!gitRepository) return Object.assign([] as Commit[], { incomplete: false });
    try {
      const result = await gitRepository.log(input.path, input.ref, input.limit || 20);
      return Object.assign(result.commits.map((entry) => ({ sha: entry.oid, message: entry.commit.message, author: entry.commit.author.name || 'Unknown', date: new Date(entry.commit.author.timestamp * 1000).toISOString() })), { incomplete: result.incomplete });
    } catch (reason) {
      if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
      throw reason;
    }
  }

  async compare(input: CompareQuery): Promise<DiffResult> {
    const gitRepository = await this.getGitRepository();
    if (gitRepository) {
      try {
        const result = await gitRepository.compare(input.path, input.from, input.to);
        return { from: input.from, to: input.to, path: input.path, ...result };
      } catch (reason) {
        if (reason instanceof LocalFolderPermissionError || isPermissionDenied(reason)) throw new LocalFolderPermissionError();
        throw reason;
      }
    }
    return { from: input.from, to: input.to, path: input.path, patch: '', message: '本地文件夹没有 Git 版本历史。' };
  }
}

const localProviders = new Map<string, LocalFolderProvider>();

function registerLocalSelection(files: Iterable<LocalFolderSelection>, mode: LocalFolderMode): string {
  const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const selection = [...files];
  localProviders.set(id, new LocalFolderProvider(selection, mode));
  void saveLocalFolderHandles(id, selection);
  return id;
}

export function registerLocalFolder(files: Iterable<LocalFolderSelection>): string {
  return registerLocalSelection(files, 'folder');
}

export function registerLocalGitRepository(files: Iterable<LocalFolderSelection>): string {
  return registerLocalSelection(files, 'git');
}

export function getLocalFolder(id: string | null, mode: LocalFolderMode = 'folder'): LocalFolderProvider | undefined {
  if (!id) return undefined;
  const existing = localProviders.get(id);
  if (existing) return existing;
  const restored = new LocalFolderProvider([], mode);
  restored.setReady(loadLocalFolderHandles(id).then((selection) => { restored.replaceSelections(selection); }));
  localProviders.set(id, restored);
  return restored;
}
