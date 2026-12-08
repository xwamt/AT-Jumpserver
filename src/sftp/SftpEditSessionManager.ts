import { createHash } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { formatError } from '../utils/errors';
import { showTimedNotification } from '../utils/notifications';
import { safePathSegment } from './RemotePath';
import type { JumpServerSftpFileStat, SftpStatOptions } from './SftpTypes';
import { t } from '../i18n/t';


export type SftpEditSyncState = 'idle' | 'pending' | 'uploading' | 'conflict' | 'failed';
export type SftpEditConflictChoice = 'overwrite' | 'cancel';
export type SftpEditDiscardChoice = 'retry' | 'keep' | 'discard';

export interface JumpServerSftpEditClient {
  getActiveConnectionKey(): string | undefined;
  stat(remotePath: string, connectionKey?: string, options?: SftpStatOptions): Promise<JumpServerSftpFileStat>;
  readFile(remotePath: string, maxBytes: number, connectionKey?: string): Promise<Buffer>;
  downloadFile(remotePath: string, localPath: string, isDir?: boolean, connectionKey?: string): Promise<void>;
  uploadFile(localPath: string, remotePath: string, connectionKey?: string): Promise<void>;
}

export interface SftpEditUi {
  openFile(uri: vscode.Uri, remotePath: string): Promise<void>;
  confirmAutoSync(remotePath: string): Promise<boolean>;
  resolveConflict(remotePath: string): Promise<SftpEditConflictChoice>;
  /**
   * Undo guard for closing an editor whose last sync failed. `retry` should
   * attempt the upload again, `keep` must leave the local file on disk, and
   * only `discard` may delete it. UI doubles without this method keep the old
   * delete behaviour.
   */
  confirmDiscardUnsynced?(remotePath: string, localPath: string): Promise<SftpEditDiscardChoice>;
  showStatus(state: SftpEditSyncState, message: string): void;
  showError(remotePath: string, message: string): Promise<void>;
}

export interface SftpEditSession {
  key: string;
  connectionKey: string;
  remotePath: string;
  localUri: vscode.Uri;
  baseRemoteStat: JumpServerSftpFileStat;
  firstSaveConfirmed: boolean;
  syncState: SftpEditSyncState;
  uploadInProgress: boolean;
  pendingUpload: boolean;
  uploadTask: Promise<void> | undefined;
  debounceTimer: ReturnType<typeof setTimeout> | undefined;
  lastError: string | undefined;
}

export interface SftpEditSessionManagerOptions {
  storageUri: vscode.Uri;
  sftp: JumpServerSftpEditClient;
  ui: SftpEditUi;
  debounceMs?: number;
}

export function buildEditSessionKey(connectionKey: string, remotePath: string): string {
  return `${connectionKey}:${remotePath}`;
}

export function createEditCacheUri(storageUri: vscode.Uri, connectionKey: string, remotePath: string): vscode.Uri {
  const hash = createHash('sha256').update(remotePath).digest('hex').slice(0, 16);
  return vscode.Uri.joinPath(storageUri, 'sftp-edit', safeCacheSegment(connectionKey), hash, safeCacheSegment(remotePath));
}

export function remoteStatsMatch(left: JumpServerSftpFileStat, right: JumpServerSftpFileStat): boolean {
  return left.size === right.size && left.modifiedAt === right.modifiedAt;
}

export class SftpEditSessionManager {
  private readonly sessionsByKey = new Map<string, SftpEditSession>();
  private readonly sessionsByLocalPath = new Map<string, SftpEditSession>();
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly debounceMs: number;

  constructor(private readonly options: SftpEditSessionManagerOptions) {
    this.debounceMs = options.debounceMs ?? 750;
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((document) => {
        void this.handleSavedDocument(document);
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        void this.handleClosedDocument(document);
      })
    );
  }

  async openRemoteFile(remotePath: string, options: { initialContent?: Buffer } = {}): Promise<SftpEditSession> {
    const connectionKey = this.options.sftp.getActiveConnectionKey();
    if (!connectionKey) {
      throw new Error(t('No active JumpServer SFTP asset.'));
    }


    const key = buildEditSessionKey(connectionKey, remotePath);
    const existing = this.sessionsByKey.get(key);
    if (existing) {
      await this.options.ui.openFile(existing.localUri, existing.remotePath);
      return existing;
    }

    const localUri = createEditCacheUri(this.options.storageUri, connectionKey, remotePath);
    await mkdir(dirname(localUri.fsPath), { recursive: true });
    const baseRemoteStat = await this.options.sftp.stat(remotePath, connectionKey);
    if (options.initialContent && options.initialContent.byteLength === baseRemoteStat.size) {
      // A preview already fetched exactly these bytes; downloading them again
      // doubles the transfer for nothing.
      await writeFile(localUri.fsPath, options.initialContent);
    } else if (baseRemoteStat.size === 0) {
      await writeFile(localUri.fsPath, Buffer.alloc(0));
    } else {
      await this.options.sftp.downloadFile(remotePath, localUri.fsPath, false, connectionKey);
    }

    const session: SftpEditSession = {
      key,
      connectionKey,
      remotePath,
      localUri,
      baseRemoteStat,
      firstSaveConfirmed: false,
      syncState: 'idle',
      uploadInProgress: false,
      pendingUpload: false,
      uploadTask: undefined,
      debounceTimer: undefined,
      lastError: undefined
    };
    this.sessionsByKey.set(key, session);
    this.sessionsByLocalPath.set(localUri.fsPath, session);
    await this.options.ui.openFile(localUri, remotePath);
    return session;
  }

  getSessionByLocalPath(localPath: string): SftpEditSession | undefined {
    return this.sessionsByLocalPath.get(localPath);
  }

  async handleSavedDocument(document: Pick<vscode.TextDocument, 'uri'>): Promise<void> {
    const session = this.sessionsByLocalPath.get(document.uri.fsPath);
    if (!session) {
      return;
    }
    this.scheduleUpload(session);
  }

  async handleClosedDocument(document: Pick<vscode.TextDocument, 'uri'>): Promise<void> {
    const session = this.sessionsByLocalPath.get(document.uri.fsPath);
    if (!session) {
      return;
    }
    await this.closeSession(session);
  }

  async flushForTest(key: string): Promise<void> {
    const session = this.sessionsByKey.get(key);
    if (!session) {
      return;
    }
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
      session.debounceTimer = undefined;
    }
    await this.startUploadDrain(session);
  }

  dispose(): void {
    for (const session of this.sessionsByKey.values()) {
      if (session.debounceTimer) {
        clearTimeout(session.debounceTimer);
      }
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.sessionsByKey.clear();
    this.sessionsByLocalPath.clear();
  }

  private scheduleUpload(session: SftpEditSession): void {
    session.syncState = 'pending';
    session.pendingUpload = true;
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
    }
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = undefined;
      void this.startUploadDrain(session);
    }, this.debounceMs);
  }

  private startUploadDrain(session: SftpEditSession): Promise<void> {
    if (session.uploadTask) {
      return session.uploadTask;
    }
    const task = this.drainUploadQueue(session).finally(() => {
      if (session.uploadTask === task) {
        session.uploadTask = undefined;
      }
    });
    session.uploadTask = task;
    return task;
  }

  private async drainUploadQueue(session: SftpEditSession): Promise<void> {
    if (session.uploadInProgress) {
      session.pendingUpload = true;
      return;
    }

    while (session.pendingUpload) {
      session.pendingUpload = false;
      if (!session.firstSaveConfirmed) {
        const confirmed = await this.options.ui.confirmAutoSync(session.remotePath);
        if (!confirmed) {
          await this.failSync(session, new Error(t('Remote sync was not enabled. Save was not uploaded.')));
          return;
        }
        session.firstSaveConfirmed = true;
      }

      session.uploadInProgress = true;
      session.syncState = 'uploading';
      session.lastError = undefined;
      this.options.ui.showStatus('uploading', t('Uploading remote file...'));
      try {
        await this.uploadIfUnchanged(session);
        session.syncState = 'idle';
        this.options.ui.showStatus('idle', t('Remote file synced'));
      } catch (error) {
        await this.failSync(session, error);
      } finally {
        session.uploadInProgress = false;
      }
    }
  }

  private async uploadIfUnchanged(session: SftpEditSession): Promise<void> {
    // Conflict detection must not read a directory listing cached by the
    // preview/edit open within the last 1.5 seconds: that is precisely the
    // window in which an external edit would be missed.
    const currentRemoteStat = await this.options.sftp.stat(
      session.remotePath,
      session.connectionKey,
      { bypassCache: true }
    );
    if (!remoteStatsMatch(currentRemoteStat, session.baseRemoteStat)) {
      session.syncState = 'conflict';
      this.options.ui.showStatus('conflict', t('Remote file changed'));
      const choice = await this.options.ui.resolveConflict(session.remotePath);
      if (choice === 'cancel') {
        throw new Error(t('Remote sync cancelled because {remotePath} changed on the server.', { remotePath: session.remotePath }));
      }
      session.syncState = 'uploading';
    }

    await this.options.sftp.uploadFile(session.localUri.fsPath, session.remotePath, session.connectionKey);
    const uploadedStat = await this.options.sftp.stat(
      session.remotePath,
      session.connectionKey,
      { bypassCache: true }
    );
    await this.verifyUploadedContent(session, uploadedStat);
    session.baseRemoteStat = uploadedStat;
  }

  private async verifyUploadedContent(session: SftpEditSession, remoteStat: JumpServerSftpFileStat): Promise<void> {
    // A matching size right after our own upload is proof enough; re-reading
    // the whole remote file doubled every save's transfer cost.
    const localSize = (await stat(session.localUri.fsPath)).size;
    if (remoteStat.size !== localSize) {
      throw new Error(t('Remote sync verification failed for {remotePath}: remote size is {remoteSize} bytes, expected {localSize} bytes.', { remotePath: session.remotePath, remoteSize: remoteStat.size, localSize }));
    }
  }

  private async closeSession(session: SftpEditSession): Promise<void> {
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
      session.debounceTimer = undefined;
      await this.startUploadDrain(session);
    }
    if (session.uploadTask) {
      await session.uploadTask;
    }
    if (session.syncState === 'failed') {
      const confirm = this.options.ui.confirmDiscardUnsynced;
      if (confirm) {
        const choice = await confirm(session.remotePath, session.localUri.fsPath);
        if (choice === 'retry') {
          session.syncState = 'pending';
          session.pendingUpload = true;
          await this.startUploadDrain(session);
          // startUploadDrain mutates syncState asynchronously; the string
          // comparison also stops TS from narrowing it to the literal above.
          if (String(session.syncState) === 'failed') {
            // Still failing: keep the session and its local bytes rather than
            // deleting work the user explicitly asked to retry.
            return;
          }
        } else if (choice === 'keep') {
          // The user keeps the local copy. Stop tracking it as an edit session
          // but leave the file where the prompt told them it is.
          this.sessionsByKey.delete(session.key);
          this.sessionsByLocalPath.delete(session.localUri.fsPath);
          return;
        }
      }
    }
    this.sessionsByKey.delete(session.key);
    this.sessionsByLocalPath.delete(session.localUri.fsPath);
    await rm(session.localUri.fsPath, { force: true });
  }

  private async failSync(session: SftpEditSession, error: unknown): Promise<void> {
    session.syncState = 'failed';
    session.lastError = formatError(error);
    this.options.ui.showStatus('failed', t('Remote sync failed: {error}', { error: session.lastError }));
    await this.options.ui.showError(session.remotePath, session.lastError);
  }
}

export function createVscodeSftpEditUi(statusBarItem: vscode.StatusBarItem): SftpEditUi {
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  return {
    async openFile(uri, remotePath) {
      const document = await vscode.workspace.openTextDocument(uri);
      const languageId = inferLanguageId(remotePath);
      const visibleDocument =
        languageId && document.languageId === 'plaintext'
          ? await vscode.languages.setTextDocumentLanguage(document, languageId)
          : document;
      await vscode.window.showTextDocument(visibleDocument, { preview: false });
    },
    async confirmAutoSync(remotePath) {
      const enableSyncAction = t('Enable Sync');
      const answer = await vscode.window.showWarningMessage(
        t('Enable automatic sync to {remotePath} for this edit session?', { remotePath }),
        { modal: true },
        enableSyncAction
      );
      return answer === enableSyncAction;
    },
    async resolveConflict(remotePath) {
      const overwriteAction = t('Overwrite Remote');
      const cancelAction = t('Cancel Upload');
      const answer = await vscode.window.showWarningMessage(
        t('Remote file changed: {remotePath}', { remotePath }),
        { modal: true },
        overwriteAction,
        cancelAction
      );
      return answer === overwriteAction ? 'overwrite' : 'cancel';
    },
    async confirmDiscardUnsynced(remotePath, localPath) {
      const retryAction = t('Retry Upload');
      const keepAction = t('Keep Local Copy');
      const discardAction = t('Discard Local Changes');
      const answer = await vscode.window.showWarningMessage(
        t('{remotePath} has changes that were not uploaded. What do you want to do?', { remotePath }),
        { modal: true, detail: t('Local copy: {path}', { path: localPath }) },
        retryAction,
        keepAction,
        discardAction
      );
      if (answer === retryAction) {
        return 'retry';
      }
      if (answer === keepAction || answer === undefined) {
        // Esc / the dialog close button is not consent to delete user data:
        // keep the local copy unless the user explicitly chose Discard.
        showTimedNotification(t('Local copy kept at {path}', { path: localPath }), 'warning');
        return 'keep';
      }
      if (answer === discardAction) {
        return 'discard';
      }
      showTimedNotification(t('Local copy kept at {path}', { path: localPath }), 'warning');
      return 'keep';
    },
    showStatus(state, message) {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = undefined;
      }
      statusBarItem.text =
        state === 'uploading'
          ? t('$(sync~spin) Uploading remote file...')
          : state === 'idle'
            ? t('$(check) Remote file synced')
            : state === 'conflict'
              ? t('$(warning) Remote file changed')
              : t('$(error) Remote sync failed');
      statusBarItem.tooltip = message;
      statusBarItem.show();
      if (state === 'idle') {
        hideTimer = setTimeout(() => {
          hideTimer = undefined;
          statusBarItem.hide();
        }, 2000);
      }
    },
    async showError(remotePath, message) {
      showTimedNotification(
        t('Remote sync failed for {remotePath}: {message}', { remotePath, message }),
        'error'
      );
    }
  };
}


function safeCacheSegment(value: string): string {
  return safePathSegment(value);
}

function inferLanguageId(remotePath: string): string | undefined {
  const lowerName = safeCacheSegment(remotePath).toLowerCase();
  if (lowerName === 'dockerfile' || lowerName.endsWith('.dockerfile')) {
    return 'dockerfile';
  }
  if (lowerName === 'makefile') {
    return 'makefile';
  }

  const extension = lowerName.match(/\.([^.]+)$/)?.[1];
  if (!extension) {
    return undefined;
  }

  const languagesByExtension: Record<string, string> = {
    bash: 'shellscript',
    c: 'c',
    conf: 'properties',
    cpp: 'cpp',
    css: 'css',
    go: 'go',
    h: 'c',
    hpp: 'cpp',
    html: 'html',
    ini: 'ini',
    java: 'java',
    js: 'javascript',
    json: 'json',
    jsx: 'javascriptreact',
    md: 'markdown',
    php: 'php',
    ps1: 'powershell',
    py: 'python',
    rb: 'ruby',
    rs: 'rust',
    scss: 'scss',
    sh: 'shellscript',
    sql: 'sql',
    toml: 'toml',
    ts: 'typescript',
    tsx: 'typescriptreact',
    xml: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
    zsh: 'shellscript'
  };
  return languagesByExtension[extension];
}
