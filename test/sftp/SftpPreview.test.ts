import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  JUMPSERVER_SFTP_PREVIEW_SCHEME,
  openRemotePreviewFile,
  safePreviewDocumentName,
  SftpPreviewDocumentStore
} from '../../src/sftp/SftpPreview';

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

describe('SftpPreviewDocumentStore', () => {
  it('creates safe readonly URIs and serves cached text content', async () => {
    const cacheDir = join(process.cwd(), '.tmp-preview-test');
    cleanupPaths.push(cacheDir);
    await mkdir(cacheDir, { recursive: true });
    const localPath = join(cacheDir, 'app.conf');
    await writeFile(localPath, 'PORT=8080\n');
    const store = new SftpPreviewDocumentStore();

    const uri = store.createReadonlyUri('/tmp/app.conf', localPath);

    expect(uri.scheme).toBe(JUMPSERVER_SFTP_PREVIEW_SCHEME);
    await expect(store.provideTextDocumentContent(uri)).resolves.toBe('PORT=8080\n');
  });

  it('downloads and opens a remote preview file', async () => {
    const storagePath = join(process.cwd(), '.tmp-preview-open');
    cleanupPaths.push(storagePath);
    const storageUri = vscode.Uri.file(storagePath);
    const store = new SftpPreviewDocumentStore();
    const downloadFile = vi.fn(async (_remote: string, local: string) => {
      await mkdir(join(local, '..'), { recursive: true });
      await writeFile(local, 'hello');
    });
    const openUri = vi.fn();

    const uri = await openRemotePreviewFile({
      storageUri,
      remotePath: '/tmp/readme',
      previewStore: store,
      downloadFile,
      openUri
    });

    expect(safePreviewDocumentName('/tmp/readme')).toBe('readme.txt');
    expect(downloadFile).toHaveBeenCalledWith('/tmp/readme', expect.stringContaining('readme.txt'));
    expect(openUri).toHaveBeenCalledWith(uri, { preview: false });
  });

  it('reuses already-fetched content instead of downloading again', async () => {
    const storagePath = join(process.cwd(), '.tmp-preview-reuse');
    cleanupPaths.push(storagePath);
    const storageUri = vscode.Uri.file(storagePath);
    const store = new SftpPreviewDocumentStore();
    const downloadFile = vi.fn();
    const openUri = vi.fn();

    const uri = await openRemotePreviewFile({
      storageUri,
      remotePath: '/tmp/readme',
      previewStore: store,
      initialContent: Buffer.from('already fetched'),
      downloadFile,
      openUri
    });

    expect(downloadFile).not.toHaveBeenCalled();
    await expect(store.provideTextDocumentContent(uri)).resolves.toBe('already fetched');
  });

  it('isolates previews of the same remote path by connection key', async () => {
    const storagePath = join(process.cwd(), '.tmp-preview-connections');
    cleanupPaths.push(storagePath);
    const storageUri = vscode.Uri.file(storagePath);
    const store = new SftpPreviewDocumentStore();
    const downloadFile = vi.fn(async (_remote: string, local: string) => {
      await mkdir(join(local, '..'), { recursive: true });
      await writeFile(local, 'content');
    });
    const openUri = vi.fn();

    const first = await openRemotePreviewFile({
      storageUri,
      remotePath: '/etc/nginx/nginx.conf',
      connectionKey: 'bastion-a',
      previewStore: store,
      downloadFile,
      openUri
    });
    const second = await openRemotePreviewFile({
      storageUri,
      remotePath: '/etc/nginx/nginx.conf',
      connectionKey: 'bastion-b',
      previewStore: store,
      downloadFile,
      openUri
    });

    expect(first.toString()).not.toBe(second.toString());
    const firstPath = decodeURIComponent(first.query);
    const secondPath = decodeURIComponent(second.query);
    expect(firstPath).not.toBe(secondPath);
    expect(firstPath).toContain('/sftp-preview/bastion-a/');
    expect(secondPath).toContain('/sftp-preview/bastion-b/');
    expect(downloadFile).toHaveBeenCalledTimes(2);
  });

  it('defaults the preview cache namespace to "default" for existing callers', async () => {
    const storagePath = join(process.cwd(), '.tmp-preview-default');
    cleanupPaths.push(storagePath);
    const store = new SftpPreviewDocumentStore();
    const openUri = vi.fn();

    const uri = await openRemotePreviewFile({
      storageUri: vscode.Uri.file(storagePath),
      remotePath: '/tmp/readme',
      previewStore: store,
      initialContent: Buffer.from('x'),
      downloadFile: vi.fn(),
      openUri
    });

    expect(decodeURIComponent(uri.query)).toContain('/sftp-preview/default/');
  });
});
