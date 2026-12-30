// ---------------------------------------------------------------------------
// Browser File System Access API Types (zero Node dependencies, DOM-lib safe)
// ---------------------------------------------------------------------------

export type LocalFileSystemPermissionMode = 'read' | 'readwrite';

export type LocalFileSystemPermissionState = 'granted' | 'denied' | 'prompt';

export interface LocalFileSystemWritableStream {
  write(data: string | ArrayBuffer | ArrayBufferView | Blob): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface LocalFileSystemHandleBase {
  readonly kind: 'file' | 'directory';
  readonly name: string;
  queryPermission?(descriptor?: {
    mode?: LocalFileSystemPermissionMode;
  }): Promise<LocalFileSystemPermissionState>;
  requestPermission?(descriptor?: {
    mode?: LocalFileSystemPermissionMode;
  }): Promise<LocalFileSystemPermissionState>;
}

export interface LocalFileSystemFileHandle extends LocalFileSystemHandleBase {
  readonly kind: 'file';
  getFile(): Promise<{ text(): Promise<string>; name?: string }>;
  createWritable(): Promise<LocalFileSystemWritableStream>;
}

export interface LocalFileSystemDirectoryHandle extends LocalFileSystemHandleBase {
  readonly kind: 'directory';
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<LocalFileSystemDirectoryHandle>;
  getFileHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<LocalFileSystemFileHandle>;
  entries?(): AsyncIterableIterator<[string, LocalFileSystemEntryHandle]>;
  values?(): AsyncIterableIterator<LocalFileSystemEntryHandle>;
  [Symbol.asyncIterator]?(): AsyncIterableIterator<[string, LocalFileSystemEntryHandle]>;
}

export type LocalFileSystemEntryHandle =
  | LocalFileSystemFileHandle
  | LocalFileSystemDirectoryHandle;

export interface ShowDirectoryPickerOptions {
  id?: string;
  mode?: LocalFileSystemPermissionMode;
  startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
}

interface WindowWithDirectoryPicker {
  showDirectoryPicker?: (
    options?: ShowDirectoryPickerOptions
  ) => Promise<LocalFileSystemDirectoryHandle>;
  isSecureContext?: boolean;
}

export interface LocalProjectSnapshot {
  files: Record<string, string>;
  stepAssets: Record<string, string>;
}

export interface LocalProjectHandle {
  /** Selected root folder name (e.g. a local Git repository folder name) */
  readonly rootName: string;
  /** Map of relative POSIX path -> UTF-8 contents for all `.forma` files */
  files: Record<string, string>;
  /** Map of relative POSIX path -> UTF-8 contents for all `.step` / `.stp` assets */
  stepAssets: Record<string, string>;
  /** Save updated UTF-8 content to a relative path on disk and sync in-memory state */
  saveFile(relPath: string, content: string): Promise<void>;
  /** Create a new file (and any missing parent directories) on disk and sync in-memory state */
  createFile(relPath: string, content: string): Promise<void>;
  /** Re-scan the local folder from disk to pick up external edits or Git branch changes */
  refresh(): Promise<LocalProjectSnapshot>;
}

// ---------------------------------------------------------------------------
// Constants & Path Helpers
// ---------------------------------------------------------------------------

export const IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
]);

function isFormaFile(name: string): boolean {
  return name.toLowerCase().endsWith('.forma');
}

function isStepAssetFile(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.step') || lower.endsWith('.stp');
}

function shouldIgnoreDirectory(dirName: string): boolean {
  if (IGNORED_DIRECTORY_NAMES.has(dirName)) return true;
  if (dirName.startsWith('.')) return true;
  return false;
}

function splitValidatedRelPath(relPath: string): { normalized: string; segments: string[] } {
  const unix = relPath.replace(/\\/g, '/').trim().replace(/^\/+/, '').replace(/^\.\//, '');
  const rawSegments = unix.split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    throw new Error('Relative file path must not be empty.');
  }
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Invalid relative path "${relPath}": path traversal segments are not allowed.`);
    }
  }
  return {
    normalized: rawSegments.join('/'),
    segments: rawSegments,
  };
}

// ---------------------------------------------------------------------------
// Directory Iteration & Scanning
// ---------------------------------------------------------------------------

async function* iterateDirectoryEntries(
  dir: LocalFileSystemDirectoryHandle
): AsyncGenerator<LocalFileSystemEntryHandle> {
  if (typeof dir.values === 'function') {
    for await (const entry of dir.values()) {
      yield entry;
    }
    return;
  }
  if (typeof dir.entries === 'function') {
    for await (const [, entry] of dir.entries()) {
      yield entry;
    }
    return;
  }
  if (typeof dir[Symbol.asyncIterator] === 'function') {
    for await (const [, entry] of dir as AsyncIterable<[string, LocalFileSystemEntryHandle]>) {
      yield entry;
    }
  }
}

async function scanDirectoryRecursive(
  dir: LocalFileSystemDirectoryHandle,
  prefix: string,
  files: Record<string, string>,
  stepAssets: Record<string, string>
): Promise<void> {
  for await (const entry of iterateDirectoryEntries(dir)) {
    if (entry.kind === 'directory') {
      if (shouldIgnoreDirectory(entry.name)) continue;
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      await scanDirectoryRecursive(entry, nextPrefix, files, stepAssets);
    } else if (entry.kind === 'file') {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isFormaFile(entry.name)) {
        const fileObj = await entry.getFile();
        files[relPath] = await fileObj.text();
      } else if (isStepAssetFile(entry.name)) {
        const fileObj = await entry.getFile();
        stepAssets[relPath] = await fileObj.text();
      }
    }
  }
}

async function writeTextToDirectoryPath(
  rootDir: LocalFileSystemDirectoryHandle,
  segments: string[],
  content: string
): Promise<void> {
  let currentDir = rootDir;
  for (let i = 0; i < segments.length - 1; i++) {
    currentDir = await currentDir.getDirectoryHandle(segments[i], { create: true });
  }
  const fileName = segments[segments.length - 1];
  const fileHandle = await currentDir.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (err) {
    if (typeof writable.abort === 'function') {
      try {
        await writable.abort(err);
      } catch {
        // Ignore secondary abort errors
      }
    }
    throw err;
  }
}

async function ensureReadWritePermission(
  dir: LocalFileSystemDirectoryHandle
): Promise<void> {
  if (typeof dir.queryPermission === 'function') {
    const state = await dir.queryPermission({ mode: 'readwrite' });
    if (state === 'granted') return;
  }
  if (typeof dir.requestPermission === 'function') {
    const state = await dir.requestPermission({ mode: 'readwrite' });
    if (state !== 'granted') {
      throw new Error('Write permission to the selected local folder was denied.');
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Feature-detect whether the current browser environment supports the
 * File System Access API (`window.showDirectoryPicker`). Safe in Node, SSR,
 * WebWorkers, and browsers without File System Access support.
 */
export function isLocalFolderSupported(): boolean {
  if (typeof window === 'undefined' || window === null) {
    return false;
  }
  const win = window as unknown as WindowWithDirectoryPicker;
  if (win.isSecureContext === false) {
    return false;
  }
  return typeof win.showDirectoryPicker === 'function';
}

/**
 * Build a `LocalProjectHandle` from an already-acquired `FileSystemDirectoryHandle`
 * (used internally by `openLocalProjectFolder` and directly testable with virtual handles).
 */
export async function createLocalProjectHandle(
  rootDir: LocalFileSystemDirectoryHandle
): Promise<LocalProjectHandle> {
  const initialFiles: Record<string, string> = {};
  const initialSteps: Record<string, string> = {};
  await scanDirectoryRecursive(rootDir, '', initialFiles, initialSteps);

  const handle: LocalProjectHandle = {
    rootName: rootDir.name,
    files: initialFiles,
    stepAssets: initialSteps,

    async saveFile(relPath: string, content: string): Promise<void> {
      const { normalized, segments } = splitValidatedRelPath(relPath);
      await ensureReadWritePermission(rootDir);
      await writeTextToDirectoryPath(rootDir, segments, content);
      const fileName = segments[segments.length - 1];
      if (isFormaFile(fileName)) {
        handle.files[normalized] = content;
      } else if (isStepAssetFile(fileName)) {
        handle.stepAssets[normalized] = content;
      }
    },

    async createFile(relPath: string, content: string): Promise<void> {
      const { normalized, segments } = splitValidatedRelPath(relPath);
      await ensureReadWritePermission(rootDir);
      await writeTextToDirectoryPath(rootDir, segments, content);
      const fileName = segments[segments.length - 1];
      if (isFormaFile(fileName)) {
        handle.files[normalized] = content;
      } else if (isStepAssetFile(fileName)) {
        handle.stepAssets[normalized] = content;
      }
    },

    async refresh(): Promise<LocalProjectSnapshot> {
      const nextFiles: Record<string, string> = {};
      const nextSteps: Record<string, string> = {};
      await scanDirectoryRecursive(rootDir, '', nextFiles, nextSteps);
      handle.files = nextFiles;
      handle.stepAssets = nextSteps;
      return { files: nextFiles, stepAssets: nextSteps };
    },
  };

  return handle;
}

/**
 * Prompt the user to select a local hardware project folder (e.g. a Git repository)
 * via `window.showDirectoryPicker`, recursively scan `.forma`, `.step`, and `.stp`
 * files (ignoring `node_modules`, `.git`, `dist`, and dot-directories), and return a
 * live handle for reading, saving, creating, and refreshing files.
 *
 * Returns `null` gracefully if the API is unsupported or the user cancels the picker.
 */
export async function openLocalProjectFolder(
  options?: ShowDirectoryPickerOptions
): Promise<LocalProjectHandle | null> {
  if (!isLocalFolderSupported()) {
    return null;
  }

  const win = window as unknown as WindowWithDirectoryPicker;
  if (!win.showDirectoryPicker) {
    return null;
  }

  let dirHandle: LocalFileSystemDirectoryHandle;
  try {
    dirHandle = await win.showDirectoryPicker({
      mode: 'readwrite',
      ...options,
    });
  } catch (err) {
    const errName = (err as { name?: string } | null)?.name;
    if (errName === 'AbortError' || errName === 'NotAllowedError') {
      return null;
    }
    throw err;
  }

  return createLocalProjectHandle(dirHandle);
}
