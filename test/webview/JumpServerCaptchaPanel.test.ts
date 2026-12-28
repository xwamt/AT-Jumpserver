import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  createCaptchaPrompter,
  renderJumpServerCaptchaHtml
} from '../../src/webview/JumpServerCaptchaPanel';

function createPanel() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const disposeListeners: Array<() => void> = [];
  const panel = {
    webview: {
      html: '',
      onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
        messageListeners.push(listener);
        return { dispose: vi.fn() };
      }),
      postMessage: vi.fn(async () => true)
    },
    dispose: vi.fn(() => {
      for (const listener of disposeListeners) {
        listener();
      }
    }),
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return { dispose: vi.fn() };
    })
  } as unknown as vscode.WebviewPanel;

  return {
    panel,
    async fireMessage(message: unknown) {
      for (const listener of messageListeners) {
        await listener(message);
      }
    },
    fireDispose() {
      for (const listener of disposeListeners) {
        listener();
      }
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('JumpServerCaptchaPanel', () => {
  it('renders strict nonce CSP allowing only data: images and escapes HTML attributes', () => {
    const html = renderJumpServerCaptchaHtml({
      name: 'prod <jms>',
      imageDataUrl: 'data:image/png;base64,AAAA',
      canRefresh: true
    });

    expect(html).toContain("default-src 'none'; img-src data:; style-src 'nonce-");
    expect(html).toContain('prod &lt;jms&gt;');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('id="refreshBtn"');
  });

  it('submits the entered captcha code with the active key and disposes the panel', async () => {
    const host = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(host.panel);
    const prompt = createCaptchaPrompter('prod');

    const promise = prompt({
      key: 'key-1',
      imageDataUrl: 'data:image/png;base64,AAAA'
    });
    await vi.waitFor(() => expect(host.panel.webview.onDidReceiveMessage).toHaveBeenCalled());
    await host.fireMessage({ type: 'submit', code: ' ab12 ' });

    await expect(promise).resolves.toEqual({ key: 'key-1', code: 'ab12' });
    expect(host.panel.dispose).toHaveBeenCalledTimes(1);
  });

  it('refreshes the image, updates the submitted key, and returns the new key on submit', async () => {
    const host = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(host.panel);
    const refresh = vi.fn(async () => ({
      key: 'key-2',
      imageDataUrl: 'data:image/png;base64,BBBB'
    }));
    const prompt = createCaptchaPrompter('prod');

    const promise = prompt({
      key: 'key-1',
      imageDataUrl: 'data:image/png;base64,AAAA',
      refresh
    });
    await vi.waitFor(() => expect(host.panel.webview.onDidReceiveMessage).toHaveBeenCalled());
    await host.fireMessage({ type: 'refresh' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(host.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'image',
      imageDataUrl: 'data:image/png;base64,BBBB'
    });

    await host.fireMessage({ type: 'submit', code: 'WXYZ' });
    await expect(promise).resolves.toEqual({ key: 'key-2', code: 'WXYZ' });
  });

  it('resolves undefined when cancelled or panel is disposed', async () => {
    const cancelHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValueOnce(cancelHost.panel);
    const prompt = createCaptchaPrompter('prod');
    const cancelPromise = prompt({ key: 'k1', imageDataUrl: 'data:image/png;base64,AA' });
    await vi.waitFor(() => expect(cancelHost.panel.webview.onDidReceiveMessage).toHaveBeenCalled());
    await cancelHost.fireMessage({ type: 'cancel' });
    await expect(cancelPromise).resolves.toBeUndefined();

    const disposeHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValueOnce(disposeHost.panel);
    const disposePromise = prompt({ key: 'k2', imageDataUrl: 'data:image/png;base64,BB' });
    await vi.waitFor(() => expect(disposeHost.panel.onDidDispose).toHaveBeenCalled());
    disposeHost.fireDispose();
    await expect(disposePromise).resolves.toBeUndefined();
  });
});
