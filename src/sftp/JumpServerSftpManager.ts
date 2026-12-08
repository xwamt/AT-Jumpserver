import { createWriteStream, type WriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { CachedJumpServerAsset } from '../config/schema';
import { dirname } from './RemotePath';
import type { JumpServerSftpEntry, JumpServerSftpFileStat, SftpListDirectoryOptions, SftpStatOptions, SftpUploadProgress } from './SftpTypes';
import { TransferService, type TransferReporter } from './TransferService';
import { t } from '../i18n/t';


export interface JumpServerSftpSessionLike {
  connect(): Promise<void>;
  realpath(path?: string): Promise<string>;
  listDirectory(path: string, options?: SftpListDirectoryOptions): Promise<JumpServerSftpEntry[]>;
  mkdir(path: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  deleteEntry(path: string): Promise<void>;
  uploadBytes(path: string, bytes: Buffer, onProgress?: SftpUploadProgress): Promise<void>;
  /** Sessions that can stream an upload chunk-by-chunk from disk expose this; the manager then never buffers a file. */
  uploadFromFile?(path: string, localPath: string, onProgress?: SftpUploadProgress): Promise<void>;
  downloadFile(path: string, isDir?: boolean): Promise<Buffer>;
  /** Sessions that can stream a download chunk-by-chunk expose this; the manager then never buffers a file. */
  downloadFileToWriter?(path: string, isDir: boolean, write: (chunk: Buffer) => void | Promise<void>): Promise<void>;
  invalidateListCache?(): void;
  stat(path: string, options?: SftpStatOptions): Promise<JumpServerSftpFileStat>;
  readFile(path: string, maxBytes: number): Promise<Buffer>;
  writeFile(path: string, content: Buffer): Promise<void>;
  createFile(path: string): Promise<void>;
  isConnected?(): boolean;
  dispose(): void;
}

export type JumpServerSftpTreeState =
  | { kind: 'none' }
  | { kind: 'pending'; asset: CachedJumpServerAsset }
  | { kind: 'active'; asset: CachedJumpServerAsset; rootPath: string }
  | { kind: 'disconnected'; asset: CachedJumpServerAsset; rootPath: string; entries: JumpServerSftpEntry[] };

interface ManagedConnection {
  asset: CachedJumpServerAsset;
  terminalId?: string;
  session: JumpServerSftpSessionLike | undefined;
  /** A connect in flight; concurrent callers share it instead of opening a second websocket. */
  sessionPromise: Promise<JumpServerSftpSessionLike> | undefined;
  rootPath: string | undefined;
  snapshot: { rootPath: string; entries: JumpServerSftpEntry[] } | undefined;
}

export class JumpServerSftpManager {
  private activeTerminalId: string | undefined;
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly transfers: TransferService;

  constructor(private readonly options: {
    createSession(asset: CachedJumpServerAsset, connectionKey?: string): JumpServerSftpSessionLike | Promise<JumpServerSftpSessionLike>;
    reporter?: TransferReporter;
  }) {
    this.transfers = new TransferService(options.reporter);
  }

  async openAsset(asset: CachedJumpServerAsset, terminalId = asset.id): Promise<void> {
    const existing = this.connections.get(terminalId);
    if (existing && existing.asset.id !== asset.id) {
      this.disposeConnection(existing);
      this.connections.delete(terminalId);
    }
    if (!this.connections.has(terminalId)) {
      this.connections.set(terminalId, { asset, terminalId, session: undefined, sessionPromise: undefined, rootPath: undefined, snapshot: undefined });
    }
    this.activeTerminalId = terminalId;
  }

  closeActive(): void {
    const active = this.getActiveConnection();
    if (!active) {
      return;
    }
    active.session?.dispose();
    if (active.snapshot) {
      active.session = undefined;
      active.rootPath = undefined;
      return;
    }
    if (this.activeTerminalId) {
      this.connections.delete(this.activeTerminalId);
    }
    this.activeTerminalId = undefined;
  }

  selectTerminal(terminalId: string | undefined): void {
    this.activeTerminalId = terminalId && this.connections.has(terminalId) ? terminalId : undefined;
  }

  removeTerminal(terminalId: string): void {
    const connection = this.connections.get(terminalId);
    if (connection) {
      this.disposeConnection(connection);
      this.connections.delete(terminalId);
    }
    if (this.activeTerminalId === terminalId) {
      this.activeTerminalId = undefined;
    }
  }

  dispose(): void {
    for (const connection of this.connections.values()) {
      this.disposeConnection(connection);
    }
    this.connections.clear();
    this.activeTerminalId = undefined;
  }

  getState(): JumpServerSftpTreeState {
    const active = this.getActiveConnection();
    if (!active) {
      return { kind: 'none' };
    }
    if (active.rootPath) {
      return { kind: 'active', asset: active.asset, rootPath: active.rootPath };
    }
    if (active.snapshot) {
      return { kind: 'disconnected', asset: active.asset, ...active.snapshot };
    }
    if (active.asset) {
      return { kind: 'pending', asset: active.asset };
    }
    return { kind: 'none' };
  }

  getActiveConnectionKey(): string | undefined {
    return this.activeTerminalId;
  }

  getConnectionAsset(connectionKey?: string): CachedJumpServerAsset | undefined {
    const connection = connectionKey ? this.connections.get(connectionKey) : this.getActiveConnection();
    return connection?.asset;
  }

  async ensureRoot(connectionKey?: string): Promise<string> {
    const connection = this.requireConnection(connectionKey);
    const session = await this.ensureSession(connection);
    connection.rootPath = await session.realpath('.');
    return connection.rootPath;
  }

  async listDirectory(path?: string, connectionKey?: string, options?: SftpListDirectoryOptions): Promise<JumpServerSftpEntry[]> {
    const connection = this.requireConnection(connectionKey);
    const root = connection.rootPath ?? await this.ensureRoot(connectionKey);
    const target = path ?? root;
    const session = await this.ensureSession(connection);
    const entries = options ? await session.listDirectory(target, options) : await session.listDirectory(target);
    if (target === root && options?.updateCurrentPath !== false) {
      // A non-navigating listing (an MCP tool walking the tree) must not
      // overwrite the snapshot the Files view falls back to when offline.
      connection.snapshot = { rootPath: root, entries };
    }
    return entries;
  }

  /** Explicit UI refresh: drops the session's list cache and re-fetches past the TTL. */
  async refreshDirectory(path?: string, connectionKey?: string): Promise<JumpServerSftpEntry[]> {
    const connection = this.requireConnection(connectionKey);
    (await this.ensureSession(connection)).invalidateListCache?.();
    return this.listDirectory(path, connectionKey, { bypassCache: true });
  }

  async changeDirectory(path: string): Promise<string> {
    const connection = this.requireConnection();
    connection.rootPath = await (await this.ensureSession(connection)).realpath(path);
    return connection.rootPath;
  }

  async changeToParentDirectory(): Promise<string> {
    const state = this.getState();
    if (state.kind !== 'active') {
      throw new Error(t('No active JumpServer SFTP asset.'));
    }
    return await this.changeDirectory(dirname(state.rootPath));
  }

  async mkdir(path: string, connectionKey?: string): Promise<void> {
    await (await this.ensureSession(this.requireConnection(connectionKey))).mkdir(path);
  }

  async rename(oldPath: string, newPath: string, connectionKey?: string): Promise<void> {
    await (await this.ensureSession(this.requireConnection(connectionKey))).rename(oldPath, newPath);
  }

  async deleteEntry(entry: JumpServerSftpEntry, connectionKey?: string): Promise<void> {
    await (await this.ensureSession(this.requireConnection(connectionKey))).deleteEntry(entry.path);
  }

  async uploadFile(localPath: string, remotePath: string, connectionKey?: string): Promise<void> {
    await this.transfers.run(t('Upload {path}', { path: remotePath }), async (progress) => {
      const session = await this.ensureSession(this.requireConnection(connectionKey));
      const reportProgress: SftpUploadProgress = (transferredBytes, totalBytes) =>
        progress.report({ transferredBytes, totalBytes });
      if (session.uploadFromFile) {
        await session.uploadFromFile(remotePath, localPath, reportProgress);
        return;
      }
      const bytes = await readFile(localPath);
      await session.uploadBytes(remotePath, bytes, reportProgress);
    });
  }

  async downloadFile(remotePath: string, localPath: string, isDir = false, connectionKey?: string): Promise<void> {
    await this.transfers.run(t('Download {path}', { path: remotePath }), async () => {
      const session = await this.ensureSession(this.requireConnection(connectionKey));
      if (!session.downloadFileToWriter) {
        await writeFile(localPath, await session.downloadFile(remotePath, isDir));
        return;
      }
      // Each chunk goes straight to disk; the extension host never holds more
      // than the chunk in flight, whatever the file size.
      const stream = createWriteStream(localPath);
      try {
        await session.downloadFileToWriter(remotePath, isDir, (chunk) => writeChunk(stream, chunk));
        await endStream(stream);
      } catch (error) {
        stream.destroy();
        throw error;
      }
    });
  }

  stat(path: string, connectionKey?: string, options?: SftpStatOptions): Promise<JumpServerSftpFileStat> {
    return this.ensureSession(this.requireConnection(connectionKey)).then((session) =>
      options ? session.stat(path, options) : session.stat(path)
    );
  }

  readFile(path: string, maxBytes: number, connectionKey?: string): Promise<Buffer> {
    return this.ensureSession(this.requireConnection(connectionKey)).then((session) => session.readFile(path, maxBytes));
  }

  writeFile(path: string, content: Buffer, connectionKey?: string): Promise<void> {
    return this.ensureSession(this.requireConnection(connectionKey)).then((session) => session.writeFile(path, content));
  }

  createFile(path: string, connectionKey?: string): Promise<void> {
    return this.ensureSession(this.requireConnection(connectionKey)).then((session) => session.createFile(path));
  }

  private getActiveConnection(): ManagedConnection | undefined {
    return this.activeTerminalId ? this.connections.get(this.activeTerminalId) : undefined;
  }

  private requireConnection(connectionKey?: string): ManagedConnection {
    const active = connectionKey ? this.connections.get(connectionKey) : this.getActiveConnection();
    if (!active) {
      throw new Error(t('No active JumpServer SFTP asset.'));
    }
    return active;
  }


  private async ensureSession(connection: ManagedConnection): Promise<JumpServerSftpSessionLike> {
    if (connection.session) {
      if (connection.session.isConnected?.() !== false) {
        return connection.session;
      }
      connection.session.dispose();
      connection.session = undefined;
    }
    if (connection.sessionPromise) {
      return connection.sessionPromise;
    }
    const sessionPromise = (async () => {
      const session = await this.options.createSession(connection.asset, connection.terminalId);
      try {
        await session.connect();
      } catch (error) {
        // A session whose connect failed can still hold a live websocket;
        // dropping it un-disposed leaks the socket, and leaving it on the
        // connection would hand a broken session to the next caller.
        session.dispose();
        throw error;
      }
      connection.session = session;
      return session;
    })();
    connection.sessionPromise = sessionPromise;
    try {
      return await sessionPromise;
    } finally {
      if (connection.sessionPromise === sessionPromise) {
        connection.sessionPromise = undefined;
      }
    }
  }

  private disposeConnection(connection: ManagedConnection): void {
    connection.session?.dispose();
    connection.session = undefined;
    // A connect still in flight resolves to a socket nobody will use.
    connection.sessionPromise?.then((session) => session.dispose(), swallowError);
    connection.sessionPromise = undefined;
  }
}

function swallowError(): void {
  // ensureSession already surfaced the failure to its callers.
}

function writeChunk(stream: WriteStream, chunk: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
}

function endStream(stream: WriteStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.once('error', reject);
    stream.end(() => resolve());
  });
}
