import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { CachedJumpServerAsset } from '../../src/config/schema';
import { deactivate } from '../../src/extension';
import { TerminalContextRegistry } from '../../src/terminal/TerminalContext';
import {
  createTerminalAssets,
  createTerminalViewColumn,
  formatTerminalNotice,
  handleTerminalMessage,
  renderTerminalBody,
  resolveTerminalSettings,
  TerminalPanel
} from '../../src/webview/TerminalPanel';

const connect = vi.fn<() => Promise<void>>();
const disposeSession = vi.fn<() => void>();
const write = vi.fn<(data: string) => void>();
const resize = vi.fn<(rows: number, cols: number) => void>();
const sessionEvents: Array<{
  output(data: Buffer): void;
  status(message: string, state?: 'connecting' | 'connected' | 'disconnected'): void;
  error?(error: unknown): void;
}> = [];
const sessionInputs: unknown[] = [];

vi.mock('../../src/jumpserver/JumpServerSession', () => ({
  JumpServerSession: vi.fn().mockImplementation((input) => {
    sessionInputs.push(input);
    sessionEvents.push(input.events);
    return {
      connect,
      dispose: disposeSession,
      write,
      resize
    };
  })
}));

function asset(id = 'terminal-asset'): CachedJumpServerAsset {
  return {
    id,
    name: id,
    address: `${id}.example.com`,
    platform: 'Linux',
    category: 'host',
    type: 'server',
    zoneName: 'Production',
    nodePath: ['Production'],
    protocolNames: ['ssh'],
    raw: {},
    bastionId: 'b1'
  };
}

function mysqlAsset(id = 'mysql-asset'): CachedJumpServerAsset {
  return {
    id,
    name: id,
    address: `${id}.example.com`,
    platform: 'MySQL',
    category: 'database',
    type: 'mysql',
    zoneName: 'Production',
    nodePath: ['Production'],
    protocolNames: ['mysql'],
    raw: {},
    bastionId: 'b1'
  };
}

function jumpServerClient() {
  return {} as never;
}

function extensionContext(): vscode.ExtensionContext {
  return {
    extensionUri: vscode.Uri.file('extension-root')
  } as vscode.ExtensionContext;
}

function createPanel() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const viewStateListeners: Array<(event: { webviewPanel: { active: boolean } }) => void> = [];
  const disposeListeners: Array<() => void> = [];
  const panel = {
    active: true,
    webview: {
      html: '',
      asWebviewUri: vi.fn((uri: vscode.Uri) => uri),
      onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
        messageListeners.push(listener);
        return { dispose: vi.fn() };
      }),
      postMessage: vi.fn()
    },
    onDidChangeViewState: vi.fn((listener: (event: { webviewPanel: { active: boolean } }) => void) => {
      viewStateListeners.push(listener);
      return { dispose: vi.fn() };
    }),
    dispose: vi.fn(),
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return { dispose: vi.fn() };
    })
  } as unknown as vscode.WebviewPanel;

  panel.dispose = vi.fn(() => {
    for (const listener of disposeListeners) {
      listener();
    }
  });

  return {
    panel,
    sendMessage(message: unknown) {
      for (const listener of messageListeners) {
        listener(message);
      }
    },
    fireViewState(active: boolean) {
      for (const listener of viewStateListeners) {
        listener({ webviewPanel: { active } });
      }
    },
    fireDispose() {
      for (const listener of disposeListeners) {
        listener();
      }
    }
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** Outlasts the panel's output coalescing window. */
async function advanceOutputFlush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

beforeEach(() => {
  deactivate();
  connect.mockResolvedValue(undefined);
  disposeSession.mockClear();
  write.mockClear();
  resize.mockClear();
  sessionEvents.length = 0;
  sessionInputs.length = 0;
  vi.mocked(vscode.window.showInputBox).mockReset();
  vi.mocked(vscode.window.showQuickPick).mockReset();
  vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(createPanel().panel);
});

describe('TerminalPanel rendering helpers', () => {
  it('links the bundled xterm stylesheet emitted by esbuild', () => {
    const assets = createTerminalAssets({ fsPath: 'extension-root' } as never);

    expect(assets.style).toBeDefined();
    expect(assets.style!.fsPath).toBe('extension-root/dist/webview/terminal.css');
  });

  it('opens new terminal panels as tabs in the active editor group', () => {
    expect(createTerminalViewColumn()).toBe(vscode.ViewColumn.Active);
  });

  it('renders terminal settings into the webview data attributes', () => {
    const body = renderTerminalBody({
      scrollback: 1234,
      fontSize: 16,
      fontFamily: 'JetBrains Mono',
      semanticHighlight: true,
      idleDisconnectMinutes: 60
    });

    expect(body).toContain('data-scrollback="1234"');
    expect(body).toContain('data-font-size="16"');
    expect(body).toContain('data-font-family="JetBrains Mono"');
    expect(body).toContain('data-semantic-highlight="true"');
  });

  it('reads contributed terminal settings from VS Code configuration', () => {
    const settings = resolveTerminalSettings({
      get: <T>(key: string, defaultValue: T): T => {
        const values: Record<string, unknown> = {
          scrollback: 9000,
          terminalFontSize: 18,
          terminalFontFamily: 'Fira Code',
          semanticHighlight: false
        };
        return (values[key] ?? defaultValue) as T;
      }
    });

    expect(settings).toEqual({
      scrollback: 9000,
      fontSize: 18,
      fontFamily: 'Fira Code',
      semanticHighlight: false,
      idleDisconnectMinutes: 60
    });
  });

  /**
   * These values come out of the user's settings.json, so their declared types
   * are a promise the settings file never made. A missing CSP `unsafe-inline`
   * keeps this out of script-execution territory, but an unescaped quote still
   * lets one setting invent attributes on the terminal element.
   */
  it('escapes every settings value it interpolates, not just the font family', () => {
    const body = renderTerminalBody({
      scrollback: '5000" data-injected-scrollback="yes' as unknown as number,
      fontSize: '16" data-injected-size="yes' as unknown as number,
      fontFamily: 'JetBrains Mono',
      semanticHighlight: 'true" data-injected-highlight="yes' as unknown as boolean,
      idleDisconnectMinutes: 60
    });

    expect(body).not.toContain('data-injected-scrollback="yes"');
    expect(body).not.toContain('data-injected-size="yes"');
    expect(body).not.toContain('data-injected-highlight="yes"');
    expect(body).toContain('data-scrollback="5000&quot; data-injected-scrollback=&quot;yes"');
  });

  /**
   * `rows <= 0` is false for the string "abc", so an unvalidated dimension used
   * to travel all the way into the JSON sent to KoKo.
   */
  it('rejects resize dimensions that are not positive integers', () => {
    const session = { write: vi.fn(), resize: vi.fn() };
    const rejected = [
      { rows: 'abc', cols: 80 },
      { rows: 24, cols: Number.NaN },
      { rows: 24, cols: Number.POSITIVE_INFINITY },
      { rows: 24.5, cols: 80 },
      { rows: 0, cols: 80 },
      { rows: 24 }
    ];

    for (const dimensions of rejected) {
      expect(handleTerminalMessage({ type: 'resize', ...dimensions } as never, session)).toBe(false);
    }

    expect(session.resize).not.toHaveBeenCalled();
  });

  it('treats ready messages as resize messages so the remote PTY matches xterm', () => {
    const session = {
      write: vi.fn(),
      resize: vi.fn()
    };

    expect(handleTerminalMessage({ type: 'ready', rows: 42, cols: 132 }, session)).toBe(true);
    expect(session.resize).toHaveBeenCalledWith(42, 132);
  });

  it('handles reconnect message from webview by calling panel.reconnect', () => {
    const session = { write: vi.fn(), resize: vi.fn() };
    const reconnect = vi.fn().mockResolvedValue(undefined);

    expect(handleTerminalMessage({ type: 'reconnect' }, session, { reconnect })).toBe(true);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(session.write).not.toHaveBeenCalled();
  });

  it('renders a reconnect button in the terminal header', () => {
    const body = renderTerminalBody({
      scrollback: 1000,
      fontSize: 14,
      fontFamily: 'monospace',
      semanticHighlight: true,
      idleDisconnectMinutes: 60
    });

    expect(body).toContain('id="reconnect-btn"');
    expect(body).toContain('class="terminal-reconnect-btn"');
  });

  it('formats terminal notices as red terminal output', () => {
    expect(formatTerminalNotice('Connection disconnected')).toBe(
      '\r\n\x1b[31mConnection disconnected\x1b[0m\r\n'
    );
  });

  it('creates a JumpServer terminal panel and publishes terminal context', async () => {
    const registry = new TerminalContextRegistry();
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient(), registry);

    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      'jumpserverTerminal',
      'JumpServer SSH: terminal-asset',
      vscode.ViewColumn.Active,
      expect.objectContaining({ enableScripts: true, retainContextWhenHidden: true })
    );
    expect(registry.getActive()?.asset.id).toBe('terminal-asset');
    expect(registry.getActive()?.connected).toBe(false);
    await flushPromises();
    // `connect()` resolving is only the WebSocket upgrade: readiness is gated
    // on the `connected` status emitted after KoKo's CONNECT frame.
    expect(registry.getActive()?.connected).toBe(false);
    sessionEvents.at(-1)!.status('Connected', 'connected');
    expect(registry.getActive()?.connected).toBe(true);
  });

  it('does not report a terminal ready until KoKo CONNECT has been handled', async () => {
    const registry = new TerminalContextRegistry();
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient(), registry);
    await flushPromises();

    // The socket is open and connect() has resolved, but writes would still be
    // dropped by a KoKo that has not initialized the PTY.
    expect(registry.getActive()?.connected).toBe(false);

    sessionEvents.at(-1)!.status('Connected', 'connected');
    expect(registry.getActive()?.connected).toBe(true);
  });

  it('ignores a connected status from a previous connection generation', async () => {
    const registry = new TerminalContextRegistry();
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    const panel = TerminalPanel.open(extensionContext(), asset(), jumpServerClient(), registry);
    await flushPromises();
    const staleEvents = sessionEvents.at(-1)!;
    panel.disconnect();

    staleEvents.status('Connected', 'connected');
    expect(registry.getContext(panel.getTerminalId())?.connected).toBe(false);
  });


  it('exposes the selected account and in-memory @INPUT credentials to lazy SFTP sessions', async () => {
    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host.panel);
    const assetItem = asset('pref-asset');
    const panel = TerminalPanel.open(extensionContext(), assetItem, jumpServerClient());
    await flushPromises();

    const input = sessionInputs.at(-1) as any;
    const selected = { kind: 'managed', id: 'account-2', username: 'deploy', hasSecret: true };
    vi.mocked(vscode.window.showQuickPick).mockResolvedValueOnce({ label: 'deploy', account: selected } as never);

    await expect(input.selectAccount([
      { kind: 'managed', id: 'account-1', username: 'root', hasSecret: true },
      selected
    ], assetItem)).resolves.toBe(selected);
    expect(TerminalPanel.getSelectedAccountKey(panel.getTerminalId(), assetItem)).toBe('managed:account-2');

    vi.mocked(vscode.window.showInputBox)
      .mockResolvedValueOnce('alice')
      .mockResolvedValueOnce('p@ss');
    await expect(input.resolveInputAccount(assetItem)).resolves.toEqual({ username: 'alice', password: 'p@ss' });
    expect(TerminalPanel.getEphemeralInputCredential(panel.getTerminalId(), assetItem)).toEqual({
      username: 'alice',
      password: 'p@ss'
    });

    panel.disconnect();
    expect(TerminalPanel.getSelectedAccountKey(panel.getTerminalId(), assetItem)).toBeUndefined();
    expect(TerminalPanel.getEphemeralInputCredential(panel.getTerminalId(), assetItem)).toBeUndefined();
  });

  it('uses a MySQL title and passes mysql connection kind into the session', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), mysqlAsset(), jumpServerClient());

    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      'jumpserverTerminal',
      'JumpServer MySQL: mysql-asset',
      vscode.ViewColumn.Active,
      expect.objectContaining({ enableScripts: true, retainContextWhenHidden: true })
    );
    expect(sessionInputs.at(-1)).toMatchObject({
      connectionKind: 'mysql',
      asset: expect.objectContaining({ id: 'mysql-asset' })
    });
  });

  it('posts upstream bytes to the terminal webview as base64', async () => {
    const panelHost = createPanel();
    const registry = new TerminalContextRegistry();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);
    const rawOutput = Buffer.from('\x1b[31mred\x1b[0m', 'utf8');

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient(), registry);
    await flushPromises();
    sessionEvents.at(-1)!.output(rawOutput);
    await advanceOutputFlush();

    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'outputBase64',
      payload: rawOutput.toString('base64')
    });
    expect(registry.getOutputBuffer(registry.getActive()!.terminalId)?.text()).toBe(rawOutput.toString('utf8'));
  });

  it('coalesces a burst of upstream frames into one webview message', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();
    vi.mocked(panelHost.panel.webview.postMessage).mockClear();
    const events = sessionEvents.at(-1)!;
    for (const frame of ['one', 'two', 'three']) {
      events.output(Buffer.from(frame, 'utf8'));
    }

    expect(panelHost.panel.webview.postMessage).not.toHaveBeenCalled();
    await advanceOutputFlush();

    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledTimes(1);
    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'outputBase64',
      payload: Buffer.from('onetwothree', 'utf8').toString('base64')
    });
  });

  it('flushes without waiting once a burst reaches the byte threshold', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();
    vi.mocked(panelHost.panel.webview.postMessage).mockClear();
    const frame = Buffer.alloc(32 * 1024, 0x61);
    sessionEvents.at(-1)!.output(frame);
    sessionEvents.at(-1)!.output(frame);

    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledTimes(1);
    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'outputBase64',
      payload: Buffer.concat([frame, frame]).toString('base64')
    });
  });

  it('collapses a 10 MB burst into far fewer webview messages than PTY frames', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();
    vi.mocked(panelHost.panel.webview.postMessage).mockClear();
    const frame = Buffer.alloc(4096, 0x61);
    const events = sessionEvents.at(-1)!;
    for (let index = 0; index < 2500; index += 1) {
      events.output(frame);
    }
    await advanceOutputFlush();

    const posted = vi.mocked(panelHost.panel.webview.postMessage).mock.calls
      .map(([message]) => message as { type: string; payload: string });
    // 10 MiB at a 64 KiB flush threshold, versus 2500 frames before batching.
    expect(posted.length).toBeLessThanOrEqual(200);
    const delivered = posted.reduce((total, message) => total + Buffer.from(message.payload, 'base64').byteLength, 0);
    expect(delivered).toBe(2500 * 4096);
  });

  it('flushes buffered output before a later status message so the terminal stays ordered', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();
    vi.mocked(panelHost.panel.webview.postMessage).mockClear();
    const events = sessionEvents.at(-1)!;
    events.output(Buffer.from('tail output', 'utf8'));
    events.status('Disconnected (code 1000)');

    const posted = vi.mocked(panelHost.panel.webview.postMessage).mock.calls.map(([message]) => message);
    expect(posted[0]).toEqual({
      type: 'outputBase64',
      payload: Buffer.from('tail output', 'utf8').toString('base64')
    });
    expect(posted[1]).toEqual({
      type: 'output',
      payload: formatTerminalNotice('Connection disconnected (code 1000)')
    });
  });

  it('prints detailed remote disconnect statuses into the terminal', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);

    TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();
    sessionEvents.at(-1)!.status('Disconnected (code 1000)');

    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'output',
      payload: formatTerminalNotice('Connection disconnected (code 1000)')
    });
  });

  /**
   * A session that has lost its peer throws on write rather than swallowing the
   * bytes. That has to arrive as a status line, not as an exception thrown back
   * into VS Code's webview message dispatcher.
   */
  it('reports a rejected write as a status instead of throwing out of the message listener', async () => {
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);
    TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();
    vi.mocked(panelHost.panel.webview.postMessage).mockClear();
    write.mockImplementationOnce(() => {
      throw new Error('JumpServer terminal session for terminal-asset is unavailable: it stopped answering heartbeats.');
    });

    expect(() => panelHost.sendMessage({ type: 'input', payload: 'ls\r' })).not.toThrow();

    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'status',
      state: 'disconnected',
      payload: expect.stringContaining('unavailable')
    });
  });

  it('reports a non-fatal transport error as a terminal notice without breaking the connected status', async () => {
    const registry = new TerminalContextRegistry();
    const panelHost = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panelHost.panel);
    TerminalPanel.open(extensionContext(), asset(), jumpServerClient(), registry);
    await flushPromises();
    sessionEvents.at(-1)!.status('Connected', 'connected');
    vi.mocked(panelHost.panel.webview.postMessage).mockClear();

    sessionEvents.at(-1)!.error?.(new Error('terminal write failed'));

    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'output',
      payload: formatTerminalNotice('terminal write failed')
    });
    expect(panelHost.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'status', state: 'connected' })
    );
    expect(registry.getActive()?.connected).toBe(true);
  });

  it('disconnects all terminal sessions when the extension deactivates', async () => {
    TerminalPanel.open(extensionContext(), asset('first'), jumpServerClient());
    TerminalPanel.open(extensionContext(), asset('second'), jumpServerClient());
    await flushPromises();

    deactivate();

    expect(disposeSession).toHaveBeenCalledTimes(2);
    expect(TerminalPanel.getActive()).toBeUndefined();
  });

  it('disposes terminal panels for a bastion and returns their ids', async () => {
    const keepHost = createPanel();
    const dropHostA = createPanel();
    const dropHostB = createPanel();
    vi.mocked(vscode.window.createWebviewPanel)
      .mockReturnValueOnce(keepHost.panel)
      .mockReturnValueOnce(dropHostA.panel)
      .mockReturnValueOnce(dropHostB.panel);

    const keep = TerminalPanel.open(extensionContext(), { ...asset('keep'), bastionId: 'b-keep' }, jumpServerClient());
    const dropA = TerminalPanel.open(extensionContext(), { ...asset('drop-a'), bastionId: 'b-drop' }, jumpServerClient());
    const dropB = TerminalPanel.open(extensionContext(), { ...asset('drop-b'), bastionId: 'b-drop' }, jumpServerClient());
    await flushPromises();

    const ids = TerminalPanel.disposeSessionsForBastion('b-drop');

    expect(ids).toEqual(expect.arrayContaining([dropA.getTerminalId(), dropB.getTerminalId()]));
    expect(ids).toHaveLength(2);
    expect(ids).not.toContain(keep.getTerminalId());
    expect(dropHostA.panel.dispose).toHaveBeenCalled();
    expect(dropHostB.panel.dispose).toHaveBeenCalled();
    expect(keepHost.panel.dispose).not.toHaveBeenCalled();
  });

  it('exposes reusable token for active connected session and clears on disconnect', async () => {
    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(host.panel);

    const assetItem = asset('tok-asset');
    const panel = TerminalPanel.open(extensionContext(), assetItem, jumpServerClient());
    await flushPromises();
    sessionEvents.at(-1)!.status('Connected', 'connected');

    const lastInput = sessionInputs[sessionInputs.length - 1] as any;
    expect(lastInput.onTokenReady).toBeDefined();
    lastInput.onTokenReady('tok-active-1', { reusable: true, kind: 'ssh' });

    await flushPromises();

    // Query by terminalId
    expect(TerminalPanel.getReusableToken(panel.getTerminalId())).toBe('tok-active-1');
    // Query by asset
    expect(TerminalPanel.getReusableToken(undefined, assetItem)).toBe('tok-active-1');
    // Query by asset.id
    expect(TerminalPanel.getReusableToken(assetItem.id)).toBe('tok-active-1');
    // Unknown id
    expect(TerminalPanel.getReusableToken('unknown-id')).toBeUndefined();

    // Disconnect clears token
    panel.disconnect();
    expect(TerminalPanel.getReusableToken(panel.getTerminalId())).toBeUndefined();
    expect(TerminalPanel.getReusableToken(undefined, assetItem)).toBeUndefined();
  });

  it('carries the last viewport dimensions into the recreated session on reconnect', async () => {
    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host.panel);
    const panel = TerminalPanel.open(extensionContext(), asset(), jumpServerClient());
    await flushPromises();

    host.sendMessage({ type: 'ready', rows: 42, cols: 132 });
    resize.mockClear();

    await panel.reconnect();

    expect(resize).toHaveBeenCalledWith(42, 132);
  });

  it('renders asset host and protocol label plus reconnect button in the status bar', () => {
    const body = renderTerminalBody(
      {
        scrollback: 5000,
        fontSize: 14,
        fontFamily: 'Menlo',
        semanticHighlight: true,
        idleDisconnectMinutes: 60
      },
      '10.0.0.10 · SSH'
    );

    expect(body).toContain('10.0.0.10 · SSH');
    expect(body).toContain('id="reconnect-btn"');
    expect(body).toContain('Reconnect');

    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host.panel);
    TerminalPanel.open(extensionContext(), asset('web-1'), jumpServerClient());

    expect(host.panel.webview.html).toContain('web-1.example.com · SSH');
    expect(host.panel.webview.html).not.toContain('>xterm.js<');
  });

  it('sends structured connecting/connected/disconnected status states and reconnects on button click', async () => {
    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host.panel);
    const panel = TerminalPanel.open(extensionContext(), asset('web-1'), jumpServerClient());
    await flushPromises();

    sessionEvents.at(-1)!.status('Connected', 'connected');
    expect(host.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'status',
      state: 'connected',
      payload: 'Connected'
    });

    panel.disconnect();
    expect(host.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'status',
      state: 'disconnected',
      payload: 'Disconnected'
    });

    vi.mocked(host.panel.webview.postMessage).mockClear();
    connect.mockClear();
    host.sendMessage({ type: 'reconnect' });
    await flushPromises();

    expect(host.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'status',
      state: 'connecting',
      payload: 'Reconnecting...'
    });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('pushes updated terminal settings to open panels when configuration changes', async () => {
    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host.panel);
    TerminalPanel.open(extensionContext(), asset('web-1'), jumpServerClient());
    await flushPromises();
    vi.mocked(host.panel.webview.postMessage).mockClear();

    TerminalPanel.syncConfiguration({
      scrollback: 12000,
      fontSize: 16,
      fontFamily: 'JetBrains Mono',
      semanticHighlight: false,
      idleDisconnectMinutes: 15
    });

    expect(host.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'settings',
      payload: {
        scrollback: 12000,
        fontSize: 16,
        fontFamily: 'JetBrains Mono',
        semanticHighlight: false
      }
    });
  });

  it('remembers and auto-selects preferred accounts unless forceAccountPick is requested', async () => {
    const preferred = new Map<string, string>();
    TerminalPanel.setAccountPreferenceStore({
      getPreferredAccountKey: (bastionId, assetId) => preferred.get(`${bastionId}/${assetId}`),
      setPreferredAccountKey: async (bastionId, assetId, key) => {
        if (key) {
          preferred.set(`${bastionId}/${assetId}`, key);
        } else {
          preferred.delete(`${bastionId}/${assetId}`);
        }
      }
    });

    const accounts = [
      { kind: 'managed' as const, id: 'acc-1', username: 'ubuntu', hasSecret: true },
      { kind: 'managed' as const, id: 'acc-2', username: 'root', hasSecret: true }
    ];
    vi.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => {
      const list = items as unknown as Array<{ label: string; account: unknown }>;
      return list[1] as never;
    });

    const host1 = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host1.panel);
    TerminalPanel.open(extensionContext(), asset('web-1'), jumpServerClient());
    const input1 = sessionInputs.at(-1) as {
      selectAccount?: (list: typeof accounts, target: CachedJumpServerAsset) => Promise<unknown>;
    };
    const chosen1 = await input1.selectAccount?.(accounts, asset('web-1'));
    expect(chosen1).toEqual(accounts[1]);
    expect(preferred.get('b1/web-1')).toBe('managed:acc-2');

    // Second open without forceAccountPick reuses remembered account without QuickPick
    vi.mocked(vscode.window.showQuickPick).mockClear();
    const host2 = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host2.panel);
    TerminalPanel.open(extensionContext(), asset('web-1'), jumpServerClient());
    const input2 = sessionInputs.at(-1) as {
      selectAccount?: (list: typeof accounts, target: CachedJumpServerAsset) => Promise<unknown>;
    };
    const chosen2 = await input2.selectAccount?.(accounts, asset('web-1'));
    expect(chosen2).toEqual(accounts[1]);
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();

    // forceAccountPick prompts again and marks remembered entry
    vi.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => {
      const list = items as unknown as Array<{ label: string; description?: string; account: unknown }>;
      expect(list[1].description).toContain('Last used');
      return list[0] as never;
    });
    const host3 = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host3.panel);
    TerminalPanel.open(extensionContext(), asset('web-1'), jumpServerClient(), undefined, { forceAccountPick: true });
    const input3 = sessionInputs.at(-1) as {
      selectAccount?: (list: typeof accounts, target: CachedJumpServerAsset) => Promise<unknown>;
    };
    const chosen3 = await input3.selectAccount?.(accounts, asset('web-1'));
    expect(chosen3).toEqual(accounts[0]);
    expect(preferred.get('b1/web-1')).toBe('managed:acc-1');
  });

  it('passes localized @INPUT prompts with asset and username context', async () => {
    const host = createPanel();
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(host.panel);
    TerminalPanel.open(extensionContext(), asset('db-prod'), jumpServerClient());
    const lastInput = sessionInputs.at(-1) as {
      resolveInputAccount?: (target: CachedJumpServerAsset) => Promise<{ username: string; password?: string } | undefined>;
    };
    vi.mocked(vscode.window.showInputBox)
      .mockResolvedValueOnce('ops-admin')
      .mockResolvedValueOnce('s3cr3t');

    const creds = await lastInput.resolveInputAccount?.(asset('db-prod'));

    expect(creds).toEqual({ username: 'ops-admin', password: 's3cr3t' });
    expect(vscode.window.showInputBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
      prompt: 'Enter username for @INPUT account on db-prod'
    }));
    expect(vscode.window.showInputBox).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: 'Enter password for ops-admin on db-prod',
      password: true
    }));
  });
});

