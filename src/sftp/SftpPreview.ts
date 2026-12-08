import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import * as vscode from 'vscode';
import { remoteBasename, safePathSegment } from './RemotePath';

export const JUMPSERVER_SFTP_PREVIEW_SCHEME = 'jumpserver-sftp-preview';

export class SftpPreviewDocumentStore implements vscode.TextDocumentContentProvider {
  private readonly filesByUri = new Map<string, string>();

  createReadonlyUri(remotePath: string, localPath: string): vscode.Uri {
    const uri = vscode.Uri.from({
      scheme: JUMPSERVER_SFTP_PREVIEW_SCHEME,
      path: `/${safePreviewDocumentName(remotePath)}`,
      query: encodeURIComponent(localPath)
    });
    this.filesByUri.set(uri.toString(), localPath);
    return uri;
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const localPath = this.filesByUri.get(uri.toString());
    return localPath ? await readFile(localPath, 'utf8') : '';
  }

  async deletePreviewFile(uri: vscode.Uri): Promise<void> {
    const localPath = this.filesByUri.get(uri.toString());
    if (!localPath) {
      return;
    }
    this.filesByUri.delete(uri.toString());
    await rm(localPath, { force: true });
  }

  async deletePreviewFilesForClosedTabs(tabs: readonly vscode.Tab[]): Promise<void> {
    for (const tab of tabs) {
      const uri = getTabInputUri(tab);
      if (uri?.scheme === JUMPSERVER_SFTP_PREVIEW_SCHEME) {
        await this.deletePreviewFile(uri);
      }
    }
  }
}

export function safePreviewDocumentName(remotePath: string): string {
  const safeName = remoteBasename(remotePath)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '_')
    .replace(/[. ]+$/g, '');
  const displayName = safeName || 'remote-file';
  return extname(displayName) ? displayName : `${displayName}.txt`;
}

export async function openRemotePreviewFile(options: {
  storageUri: vscode.Uri;
  remotePath: string;
  /**
   * Namespace for the local cache. Previews are per connection: two bastions
   * commonly expose `/etc/nginx/nginx.conf`, and a path-only hash would let the
   * second preview overwrite the first one's cached bytes.
   */
  connectionKey?: string;
  previewStore: SftpPreviewDocumentStore;
  /** When the edit/preview guard already fetched the whole file, skip a second download. */
  initialContent?: Buffer;
  downloadFile(remotePath: string, localPath: string): Promise<void>;
  openUri(uri: vscode.Uri, options?: vscode.TextDocumentShowOptions): Promise<void>;
}): Promise<vscode.Uri> {
  const hash = createHash('sha256').update(options.remotePath).digest('hex').slice(0, 16);
  const localPreviewUri = vscode.Uri.joinPath(
    options.storageUri,
    'sftp-preview',
    safePathSegment(options.connectionKey ?? 'default'),
    hash,
    safePreviewDocumentName(options.remotePath)
  );
  await mkdir(dirname(localPreviewUri.fsPath), { recursive: true });
  if (options.initialContent) {
    await writeFile(localPreviewUri.fsPath, options.initialContent);
  } else {
    await options.downloadFile(options.remotePath, localPreviewUri.fsPath);
  }
  const readonlyUri = options.previewStore.createReadonlyUri(options.remotePath, localPreviewUri.fsPath);
  await options.openUri(readonlyUri, { preview: false });
  return readonlyUri;
}

function getTabInputUri(tab: vscode.Tab): vscode.Uri | undefined {
  const input = tab.input;
  if (typeof input !== 'object' || input === null || !('uri' in input)) {
    return undefined;
  }
  const uri = (input as { uri?: unknown }).uri;
  return uri instanceof vscode.Uri ? uri : undefined;
}
