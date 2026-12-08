import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  buildEditSessionKey,
  createEditCacheUri,
  createVscodeSftpEditUi,
  remoteStatsMatch,
  SftpEditSessionManager
} from '../../src/sftp/SftpEditSessionManager';

const cleanupPaths: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanupPaths.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

function sftpClient() {
  return {
    getActiveConnectionKey: vi.fn(() => 'terminal-1'),
    stat: vi.fn(async () => ({ size: 5, modifiedAt: 100 })),
    readFile: vi.fn(async () => Buffer.from('hello')),
    downloadFile: vi.fn(async (_remote: string, local: string) => {
      await mkdir(join(local, '..'), { recursive: true });
      await writeFile(local, 'hello');
    }),
    uploadFile: vi.fn(async () => undefined)
  };
}

function ui() {
  return {
    openFile: vi.fn(async () => undefined),
    confirmAutoSync: vi.fn(async () => true),
    resolveConflict: vi.fn(async (): Promise<'overwrite' | 'cancel'> => 'overwrite'),
    showStatus: vi.fn(),
    showError: vi.fn(async () => undefined)
  };
}

describe('SftpEditSessionManager', () => {
  it('builds stable session keys and cache paths', () => {
    const storageUri = vscode.Uri.file('cache-root');

    expect(buildEditSessionKey('terminal-1', '/tmp/app.conf')).toBe('terminal-1:/tmp/app.conf');
    expect(createEditCacheUri(storageUri, 'terminal-1', '/tmp/app.conf').fsPath).toContain('sftp-edit');
    expect(remoteStatsMatch({ size: 1, modifiedAt: 2 }, { size: 1, modifiedAt: 2 })).toBe(true);
    expect(remoteStatsMatch({ size: 1, modifiedAt: 3 }, { size: 1, modifiedAt: 2 })).toBe(false);
  });

  it('opens an existing session instead of creating a duplicate cache', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-existing');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });

    const first = await manager.openRemoteFile('/tmp/app.conf');
    const second = await manager.openRemoteFile('/tmp/app.conf');

    expect(second).toBe(first);
    expect(client.downloadFile).toHaveBeenCalledTimes(1);
    expect(view.openFile).toHaveBeenCalledTimes(2);
  });

  it('asks on first save and uploads after sync is enabled', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-upload');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await writeFile(session.localUri.fsPath, 'hello');
    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);

    expect(view.confirmAutoSync).toHaveBeenCalledWith('/tmp/app.conf');
    expect(client.uploadFile).toHaveBeenCalledWith(session.localUri.fsPath, '/tmp/app.conf', 'terminal-1');
    // Conflict detection must read through the directory cache.
    expect(client.stat).toHaveBeenCalledWith('/tmp/app.conf', 'terminal-1', { bypassCache: true });
    await expect(readFile(session.localUri.fsPath, 'utf8')).resolves.toBe('hello');
  });

  it('does not upload when first-save sync is cancelled', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-cancel');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    view.confirmAutoSync.mockResolvedValueOnce(false);
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);

    expect(client.uploadFile).not.toHaveBeenCalled();
    expect(view.showError).toHaveBeenCalledWith('/tmp/app.conf', expect.stringContaining('not enabled'));
  });

  it('detects remote conflicts and cancels upload when requested', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-conflict-cancel');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    client.stat
      .mockResolvedValueOnce({ size: 5, modifiedAt: 100 })
      .mockResolvedValueOnce({ size: 7, modifiedAt: 200 });
    const view = ui();
    view.resolveConflict.mockResolvedValueOnce('cancel');
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);

    expect(view.resolveConflict).toHaveBeenCalledWith('/tmp/app.conf');
    expect(client.uploadFile).not.toHaveBeenCalled();
  });

  it('overwrites remote conflicts and updates the base stat', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-conflict-overwrite');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    client.stat
      .mockResolvedValueOnce({ size: 5, modifiedAt: 100 })
      .mockResolvedValueOnce({ size: 9, modifiedAt: 200 })
      .mockResolvedValueOnce({ size: 5, modifiedAt: 300 });
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);

    expect(view.resolveConflict).toHaveBeenCalledWith('/tmp/app.conf');
    expect(client.uploadFile).toHaveBeenCalledWith(session.localUri.fsPath, '/tmp/app.conf', 'terminal-1');
    expect(session.baseRemoteStat).toEqual({ size: 5, modifiedAt: 300 });
  });

  it('verifies uploads by size alone and never re-reads the remote content', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-verify-size');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await writeFile(session.localUri.fsPath, 'hello');
    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);

    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    expect(client.readFile).not.toHaveBeenCalled();
    expect(session.syncState).toBe('idle');
  });

  it('fails the sync when the post-upload remote size does not match the local file', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-verify-mismatch');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    client.stat
      .mockResolvedValueOnce({ size: 5, modifiedAt: 100 })
      .mockResolvedValueOnce({ size: 5, modifiedAt: 100 })
      .mockResolvedValueOnce({ size: 3, modifiedAt: 300 });
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await writeFile(session.localUri.fsPath, 'hello');
    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);

    expect(session.syncState).toBe('failed');
    expect(view.showError).toHaveBeenCalledWith('/tmp/app.conf', expect.stringContaining('verification failed'));
    expect(session.baseRemoteStat).toEqual({ size: 5, modifiedAt: 100 });
  });

  it('skips the download when the caller provides matching initial content', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-initial-content');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });

    const session = await manager.openRemoteFile('/tmp/app.conf', { initialContent: Buffer.from('hello') });

    expect(client.downloadFile).not.toHaveBeenCalled();
    await expect(readFile(session.localUri.fsPath, 'utf8')).resolves.toBe('hello');
  });

  it('downloads anyway when the provided initial content no longer matches the remote size', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-initial-stale');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });

    const session = await manager.openRemoteFile('/tmp/app.conf', { initialContent: Buffer.from('old') });

    expect(client.downloadFile).toHaveBeenCalledTimes(1);
    await expect(readFile(session.localUri.fsPath, 'utf8')).resolves.toBe('hello');
  });

  it('skips the download for an empty remote file', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-empty-remote');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    client.stat.mockResolvedValueOnce({ size: 0, modifiedAt: 10 });
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });

    const session = await manager.openRemoteFile('/tmp/empty.conf');

    expect(client.downloadFile).not.toHaveBeenCalled();
    await expect(readFile(session.localUri.fsPath, 'utf8')).resolves.toBe('');
  });

  it('flushes pending upload and deletes cache on close', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-close');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    const view = ui();
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1000
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.handleClosedDocument({ uri: session.localUri });

    expect(client.uploadFile).toHaveBeenCalledWith(session.localUri.fsPath, '/tmp/app.conf', 'terminal-1');
    await expect(readFile(session.localUri.fsPath)).rejects.toThrow();
  });

  it('asks before deleting a local copy whose sync failed', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-close-failed');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    // Open succeeds, then the first save sees a remote change the user
    // cancels, which leaves the session in the failed state.
    client.stat
      .mockResolvedValueOnce({ size: 5, modifiedAt: 100 })
      .mockResolvedValueOnce({ size: 9, modifiedAt: 200 });
    const view = ui() as ReturnType<typeof ui> & {
      confirmDiscardUnsynced?: ReturnType<typeof vi.fn>;
    };
    view.resolveConflict.mockResolvedValueOnce('cancel');
    view.confirmDiscardUnsynced = vi.fn(async () => 'keep');
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);
    expect(session.syncState).toBe('failed');

    await manager.handleClosedDocument({ uri: session.localUri });

    expect(view.confirmDiscardUnsynced).toHaveBeenCalledWith('/tmp/app.conf', session.localUri.fsPath);
    // Keeping the local copy means the bytes must survive the close.
    await expect(readFile(session.localUri.fsPath, 'utf8')).resolves.toBe('hello');
  });

  it('deletes the local copy on close when the user discards unsynced changes', async () => {
    const storagePath = join(process.cwd(), '.tmp-edit-close-discard');
    cleanupPaths.push(storagePath);
    const client = sftpClient();
    client.stat
      .mockResolvedValueOnce({ size: 5, modifiedAt: 100 })
      .mockResolvedValueOnce({ size: 9, modifiedAt: 200 });
    const view = ui() as ReturnType<typeof ui> & {
      confirmDiscardUnsynced?: ReturnType<typeof vi.fn>;
    };
    view.resolveConflict.mockResolvedValueOnce('cancel');
    view.confirmDiscardUnsynced = vi.fn(async () => 'discard');
    const manager = new SftpEditSessionManager({
      storageUri: vscode.Uri.file(storagePath),
      sftp: client,
      ui: view,
      debounceMs: 1
    });
    const session = await manager.openRemoteFile('/tmp/app.conf');

    await manager.handleSavedDocument({ uri: session.localUri });
    await manager.flushForTest(session.key);
    await manager.handleClosedDocument({ uri: session.localUri });

    await expect(readFile(session.localUri.fsPath)).rejects.toThrow();
  });

  it('keeps the local copy when the discard prompt is dismissed with Esc', async () => {
    const statusBarItem = {
      text: '',
      tooltip: '',
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn()
    } as unknown as vscode.StatusBarItem;
    const editUi = createVscodeSftpEditUi(statusBarItem);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce(undefined);

    await expect(
      editUi.confirmDiscardUnsynced!('/tmp/app.conf', '/tmp/cache/app.conf')
    ).resolves.toBe('keep');
  });

  it('discards only when the user explicitly clicks Discard Local Changes', async () => {
    const statusBarItem = {
      text: '',
      tooltip: '',
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn()
    } as unknown as vscode.StatusBarItem;
    const editUi = createVscodeSftpEditUi(statusBarItem);
    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce('Discard Local Changes' as never);

    await expect(
      editUi.confirmDiscardUnsynced!('/tmp/app.conf', '/tmp/cache/app.conf')
    ).resolves.toBe('discard');
  });

  it('cancels a pending idle hide timer when another upload status arrives before timeout', async () => {
    vi.useFakeTimers();
    const statusBarItem = {
      text: '',
      tooltip: '',
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn()
    } as unknown as vscode.StatusBarItem;
    const editUi = createVscodeSftpEditUi(statusBarItem);

    editUi.showStatus('idle', 'Remote file synced');
    await vi.advanceTimersByTimeAsync(1000);
    editUi.showStatus('uploading', 'Uploading remote file...');
    await vi.advanceTimersByTimeAsync(1500);

    expect(statusBarItem.hide).not.toHaveBeenCalled();

    editUi.showStatus('idle', 'Remote file synced');
    await vi.advanceTimersByTimeAsync(2000);

    expect(statusBarItem.hide).toHaveBeenCalledTimes(1);
  });
});
