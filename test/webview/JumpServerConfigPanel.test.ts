import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { parseJumpServerBastion } from '../../src/config/schema';
import {
  clearKokoCapabilityCache,
  detectKokoCapabilities,
  isKokoCookieLess
} from '../../src/jumpserver/kokoCapability';
import {
  createConfigAssets,
  JumpServerConfigPanel,
  renderJumpServerConfigBody
} from '../../src/webview/JumpServerConfigPanel';

const FIXED_BASTION_ID = '11111111-1111-1111-1111-111111111111';

function createPanel() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const panel = {
    webview: {
      html: '',
      asWebviewUri: vi.fn((uri: vscode.Uri) => uri),
      onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
        messageListeners.push(listener);
        return { dispose: vi.fn() };
      }),
      postMessage: vi.fn()
    },
    dispose: vi.fn(),
    onDidDispose: vi.fn()
  } as unknown as vscode.WebviewPanel;

  return {
    panel,
    async fireMessage(message: unknown) {
      for (const listener of messageListeners) {
        await listener(message);
      }
    }
  };
}

function extensionContext(): vscode.ExtensionContext {
  return {
    extensionUri: vscode.Uri.file('extension-root')
  } as vscode.ExtensionContext;
}

function idFactory() {
  return FIXED_BASTION_ID;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('JumpServerConfigPanel', () => {
  it('renders configuration fields without including stored password', () => {
    const body = renderJumpServerConfigBody({
      id: FIXED_BASTION_ID,
      name: 'prod',
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'org-1',
      username: 'alan',
      verifyTls: true,
      updatedAt: 1
    });

    expect(body).toContain('name="displayName"');
    expect(body).toContain('value="prod"');
    expect(body).toContain('name="baseUrl"');
    expect(body).toContain('value="https://jumpserver.example.com"');
    expect(body).toContain('name="password"');
    expect(body).not.toContain('connectTimeout');
    expect(body).not.toContain('Connect Timeout');
    expect(body).not.toContain('super-secret');
  });

  it('renders authentication mode and Access Key fields', () => {
    const body = renderJumpServerConfigBody({
      id: FIXED_BASTION_ID,
      name: 'prod',
      baseUrl: 'https://jumpserver.example.com',
      orgId: 'org-1',
      username: 'alan',
      verifyTls: true,
      authMode: 'accessKey',
      accessKeyId: 'ak-123',
      updatedAt: 1
    });

    expect(body).toContain('name="authMode"');
    expect(body).toContain('value="accessKey"');
    expect(body).toContain('name="accessKeyId"');
    expect(body).toContain('value="ak-123"');
    expect(body).toContain('name="accessKeySecret"');
    expect(body).toContain('data-auth-field="password"');
    expect(body).toContain('data-auth-field="accessKey"');
  });

  it('omits hidden bastionId when adding and includes it when editing', () => {
    expect(renderJumpServerConfigBody()).not.toContain('name="bastionId"');
    expect(renderJumpServerConfigBody()).toContain('name="displayName"');

    const body = renderJumpServerConfigBody({
      id: FIXED_BASTION_ID,
      name: '生产',
      baseUrl: 'https://jms.prod.example.com',
      orgId: 'org-1',
      username: 'alan',
      verifyTls: false,
      updatedAt: 1
    });
    expect(body).toContain('name="bastionId"');
    expect(body).toContain(`value="${FIXED_BASTION_ID}"`);
    expect(body).toContain('value="生产"');
    expect(body).toContain('value="https://jms.prod.example.com"');
    expect(body).toContain('value="alan"');
    expect(body).toContain('value="org-1"');
    expect(body).not.toContain('name="verifyTls" type="checkbox" checked');
  });

  it('resolves bundled config webview assets', () => {
    const assets = createConfigAssets(vscode.Uri.file('extension-root'));

    expect(assets.script.fsPath).toBe('extension-root/dist/webview/jumpserver-config.js');
    expect(assets.style?.fsPath).toBe('extension-root/dist/webview/jumpserver-config.css');
  });

  it('opens a webview panel for configuration', async () => {
    const panelHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      {
        getBastion: async () => undefined,
        saveBastion: async () => undefined
      },
      { mode: 'add' },
      idFactory
    );

    expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
      'jumpserverConfig',
      'Configure JumpServer',
      vscode.ViewColumn.Active,
      expect.objectContaining({ enableScripts: true })
    );
    expect(panelHost.panel.webview.html).toContain('name="baseUrl"');
    expect(panelHost.panel.webview.html).toContain('name="displayName"');
  });

  it('saves a new bastion with a generated id and hostname display name', async () => {
    const panelHost = createPanel();
    const saveBastion = vi.fn();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion: async () => undefined, saveBastion },
      { mode: 'add' },
      idFactory
    );
    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: '',
        bastionId: '',
        baseUrl: 'https://jms.prod.example.com/',
        orgId: '',
        username: 'alan',
        password: 'secret',
        verifyTls: true
      }
    });

    expect(saveBastion).toHaveBeenCalledWith(
      expect.objectContaining({
        id: FIXED_BASTION_ID,
        name: 'jms.prod.example.com',
        baseUrl: 'https://jms.prod.example.com/',
        username: 'alan'
      }),
      'secret'
    );
    expect(panelHost.panel.dispose).toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('JumpServer configuration saved.');
  });

  it('rejects Access Key saves that have no key id or secret', async () => {
    const panelHost = createPanel();
    const saveBastion = vi.fn();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion: async () => undefined, saveBastion },
      { mode: 'add' },
      idFactory
    );
    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: '',
        bastionId: '',
        baseUrl: 'https://jms.prod.example.com/',
        orgId: '',
        username: 'alan',
        password: '',
        verifyTls: true,
        authMode: 'accessKey',
        accessKeyId: '',
        accessKeySecret: ''
      }
    });

    expect(saveBastion).not.toHaveBeenCalled();
    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'saveError', message: expect.stringContaining('Access Key ID') })
    );
  });

  it('prefills an existing bastion and saves under that id', async () => {
    const panelHost = createPanel();
    const saveBastion = vi.fn();
    const getBastion = vi.fn(async () => ({
      id: FIXED_BASTION_ID,
      name: '生产',
      baseUrl: 'https://jms.prod.example.com',
      orgId: 'org-1',
      username: 'alan',
      verifyTls: true,
      authMode: 'password' as const,
      accessKeyId: '',
      updatedAt: 1
    }));
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion, saveBastion },
      { mode: 'edit', bastionId: FIXED_BASTION_ID },
      () => '22222222-2222-2222-2222-222222222222'
    );

    expect(getBastion).toHaveBeenCalledWith(FIXED_BASTION_ID);
    expect(panelHost.panel.webview.html).toContain('name="displayName"');
    expect(panelHost.panel.webview.html).toContain('value="生产"');
    expect(panelHost.panel.webview.html).toContain('name="bastionId"');
    expect(panelHost.panel.webview.html).toContain(`value="${FIXED_BASTION_ID}"`);
    expect(panelHost.panel.webview.html).toContain('value="https://jms.prod.example.com"');
    expect(panelHost.panel.webview.html).toContain('value="alan"');
    expect(panelHost.panel.webview.html).toContain('value="org-1"');

    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: '生产',
        bastionId: FIXED_BASTION_ID,
        baseUrl: 'https://jms.prod.example.com/',
        orgId: 'org-1',
        username: 'alan',
        password: 'secret',
        verifyTls: true
      }
    });

    expect(saveBastion).toHaveBeenCalledWith(
      expect.objectContaining({
        id: FIXED_BASTION_ID,
        name: '生产',
        baseUrl: 'https://jms.prod.example.com/',
        orgId: 'org-1',
        username: 'alan'
      }),
      'secret'
    );
  });

  /**
   * `parseJumpServerBastion` runs inside `saveBastion`, and its ZodError used
   * to escape an async listener nobody awaits: the panel stayed open, nothing
   * was written, and the user was told none of it.
   */
  it('names the field that failed validation instead of failing silently', async () => {
    const panelHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      {
        getBastion: async () => undefined,
        saveBastion: async (bastion) => {
          parseJumpServerBastion(bastion);
        }
      },
      { mode: 'add' },
      idFactory
    );
    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: '',
        bastionId: '',
        baseUrl: 'jumpserver.example.com',
        orgId: 'org-1',
        username: 'alan',
        password: 'super-secret',
        verifyTls: true
      }
    });

    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('baseUrl'));
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('http://'));
    // The form has to stay open on the value the user still needs to correct.
    expect(panelHost.panel.dispose).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('reports a save message that arrived without a payload', async () => {
    const panelHost = createPanel();
    const saveBastion = vi.fn();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion: async () => undefined, saveBastion },
      { mode: 'add' },
      idFactory
    );
    await expect(panelHost.fireMessage({ type: 'save' })).resolves.toBeUndefined();

    expect(saveBastion).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).toHaveBeenCalled();
    expect(panelHost.panel.dispose).not.toHaveBeenCalled();
  });

  it('syncs JumpServer assets every time configuration is saved', async () => {
    const panelHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      {
        getBastion: async () => undefined,
        saveBastion: async () => undefined
      },
      { mode: 'add' },
      idFactory
    );
    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: '',
        bastionId: '',
        baseUrl: 'https://jumpserver.example.com/',
        orgId: 'org-1',
        username: 'alan',
        password: 'super-secret',
        verifyTls: true
      }
    });

    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('jumpserverManager.refreshBastion', FIXED_BASTION_ID);
  });

  /**
   * The refresh pulls every asset page and used to be awaited before dispose,
   * holding the form open (and a modal toast) until the whole sync finished.
   * Save must await only saveBastion; the panel closes immediately and the
   * refresh + toast are fire-and-forget.
   */
  it('closes the panel immediately instead of blocking on the refresh or the toast', async () => {
    const panelHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);
    const hangs = new Promise<never>(() => {});
    vi.mocked(vscode.commands.executeCommand).mockReturnValueOnce(hangs as never);
    vi.mocked(vscode.window.showInformationMessage).mockReturnValueOnce(hangs as never);
    const saveBastion = vi.fn(async () => undefined);

    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion: async () => undefined, saveBastion },
      { mode: 'add' },
      idFactory
    );
    // Resolving here proves the listener never awaited the hanging refresh/toast.
    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: '',
        bastionId: '',
        baseUrl: 'https://jms.prod.example.com/',
        orgId: '',
        username: 'alan',
        password: 'secret',
        verifyTls: true
      }
    });

    expect(saveBastion).toHaveBeenCalledTimes(1);
    expect(panelHost.panel.dispose).toHaveBeenCalledTimes(1);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('jumpserverManager.refreshBastion', FIXED_BASTION_ID);
    const disposeOrder = vi.mocked(panelHost.panel.dispose).mock.invocationCallOrder[0];
    const refreshOrder = vi.mocked(vscode.commands.executeCommand).mock.invocationCallOrder[0];
    expect(disposeOrder).toBeLessThan(refreshOrder);
  });

  it('clears the cached KoKo capability for the saved bastion after editing', async () => {
    clearKokoCapabilityCache();
    await detectKokoCapabilities(
      { getClientVersions: async () => ['5.0.0'] },
      FIXED_BASTION_ID
    );
    expect(isKokoCookieLess(FIXED_BASTION_ID)).toBe(true);

    const panelHost = createPanel();
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);
    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion: async () => undefined, saveBastion: async () => undefined },
      { mode: 'edit', bastionId: FIXED_BASTION_ID },
      idFactory
    );

    await panelHost.fireMessage({
      type: 'save',
      payload: {
        displayName: 'prod',
        bastionId: FIXED_BASTION_ID,
        baseUrl: 'https://legacy.example.com/',
        orgId: '',
        username: 'alan',
        password: '',
        verifyTls: true
      }
    });

    expect(isKokoCookieLess(FIXED_BASTION_ID)).toBeUndefined();
  });

  it('shows password keep-blank hint only in edit mode and renders Test Connection button', () => {
    const addHtml = renderJumpServerConfigBody();
    expect(addHtml).not.toContain('Leave blank to keep current password');
    expect(addHtml).toContain('id="testBtn"');
    expect(addHtml).toContain('Test Connection');

    const editHtml = renderJumpServerConfigBody({
      id: FIXED_BASTION_ID,
      name: 'prod',
      baseUrl: 'https://jumpserver.example.com',
      orgId: '',
      username: 'alan',
      verifyTls: true,
      updatedAt: 1
    });
    expect(editHtml).toContain('Leave blank to keep current password');
  });

  it('tests connection without saving or closing the panel and detects accessible orgs', async () => {
    const panelHost = createPanel();
    const saveBastion = vi.fn();
    const client = {
      healthCheck: vi.fn(async () => ({ ok: true })),
      ensureAuthToken: vi.fn(async () => 'token-1'),
      getUserProfile: vi.fn(async () => ({ username: 'alan' })),
      listAccessibleOrgs: vi.fn(async () => [{ id: 'org-1', name: 'Default' }, { id: 'org-2', name: 'Prod' }]),
      dispose: vi.fn()
    };
    const clientFactory = vi.fn(() => client);
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      { getBastion: async () => undefined, saveBastion },
      { mode: 'add' },
      idFactory,
      clientFactory
    );

    await panelHost.fireMessage({
      type: 'test',
      payload: {
        displayName: 'Prod',
        bastionId: '',
        baseUrl: 'https://jms.prod.example.com',
        orgId: '',
        username: 'alan',
        password: 'secret',
        verifyTls: true
      }
    });

    expect(clientFactory).toHaveBeenCalledWith({
      baseUrl: 'https://jms.prod.example.com',
      orgId: '',
      username: 'alan',
      password: 'secret',
      verifyTls: true
    });
    expect(client.healthCheck).toHaveBeenCalledTimes(1);
    expect(client.ensureAuthToken).toHaveBeenCalledTimes(1);
    expect(client.getUserProfile).toHaveBeenCalledTimes(1);
    expect(client.listAccessibleOrgs).toHaveBeenCalledTimes(1);
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(saveBastion).not.toHaveBeenCalled();
    expect(panelHost.panel.dispose).not.toHaveBeenCalled();
    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'testResult',
      ok: true,
      message: 'Connection succeeded as alan. Accessible organizations: Default, Prod.'
    });
  });

  it('reuses stored password during edit-mode connection test and reports auth failures inline', async () => {
    const panelHost = createPanel();
    const getPassword = vi.fn(async () => 'stored-secret');
    const client = {
      healthCheck: vi.fn(async () => ({ ok: true })),
      ensureAuthToken: vi.fn(async () => {
        throw new Error('401 Invalid credentials');
      }),
      getUserProfile: vi.fn(),
      listAccessibleOrgs: vi.fn(),
      dispose: vi.fn()
    };
    const clientFactory = vi.fn(() => client);
    vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panelHost.panel);

    await JumpServerConfigPanel.open(
      extensionContext(),
      {
        getBastion: async () => ({
          id: FIXED_BASTION_ID,
          name: 'Prod',
          baseUrl: 'https://jms.prod.example.com',
          orgId: 'org-1',
          username: 'alan',
          verifyTls: true,
          authMode: 'password' as const,
          accessKeyId: '',
          updatedAt: 1
        }),
        saveBastion: async () => undefined,
        getPassword
      },
      { mode: 'edit', bastionId: FIXED_BASTION_ID },
      idFactory,
      clientFactory
    );

    await panelHost.fireMessage({
      type: 'test',
      payload: {
        displayName: 'Prod',
        bastionId: FIXED_BASTION_ID,
        baseUrl: 'https://jms.prod.example.com',
        orgId: 'org-1',
        username: 'alan',
        password: '',
        verifyTls: true
      }
    });

    expect(getPassword).toHaveBeenCalledWith(FIXED_BASTION_ID);
    expect(clientFactory).toHaveBeenCalledWith(expect.objectContaining({ password: 'stored-secret' }));
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(panelHost.panel.dispose).not.toHaveBeenCalled();
    expect(panelHost.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'testResult',
      ok: false,
      message: expect.stringContaining('401 Invalid credentials')
    });
  });
});
