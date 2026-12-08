import { describe, expect, it, vi } from 'vitest';
import { AT_SERIES_TOKEN_HEADER } from '@at-series/mcp-hub';
import {
  createBridgeNodeListener,
  createBridgeRequestHandler,
  readLimitedBody,
  TOOLS_RESPONSE_JSON,
  type BridgeNodeRequest,
  type BridgeNodeResponse
} from '../../src/mcp/BridgeServer';
import { BRIDGE_MAX_BODY_BYTES, BRIDGE_TOKEN_HEADER } from '../../src/mcp/BridgeProtocol';
import { AT_JUMPSERVER_PLUGIN_ID, AT_JUMPSERVER_TOOL_CATALOG } from '../../src/mcp/toolCatalog';

async function call(
  handler: ReturnType<typeof createBridgeRequestHandler>,
  options: {
    path: string;
    method?: string;
    token?: string;
    tokenHeader?: string;
    body?: unknown;
  }
) {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers[options.tokenHeader ?? AT_SERIES_TOKEN_HEADER] = options.token;
  }
  return handler({
    method: options.method ?? 'GET',
    path: options.path,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
}

function createHandler(
  overrides: {
    token?: string;
    service?: Record<string, unknown>;
    hostApp?: string;
    bridgeId?: string;
    pluginVersion?: string;
  } = {}
) {
  return createBridgeRequestHandler({
    token: overrides.token ?? 'secret',
    bridgeId: overrides.bridgeId ?? 'bridge-1',
    hostApp: (overrides.hostApp ?? 'cursor') as 'cursor',
    pluginVersion: overrides.pluginVersion ?? '0.3.0',
    service: {
      listAssets: async () => ({ assets: [] }),
      getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] }),
      sendTerminalInput: vi.fn(),
      runTerminalCommand: vi.fn(),
      sftpListDirectory: vi.fn(),
      sftpStatPath: vi.fn(),
      sftpReadFile: vi.fn(),
      sftpWriteFile: vi.fn(),
      sftpCreateFile: vi.fn(),
      sftpCreateDirectory: vi.fn(),
      sftpRename: vi.fn(),
      sftpDelete: vi.fn(),
      mysqlExecuteSql: vi.fn(),
      redisExecuteCommand: vi.fn(),
      ...overrides.service
    } as never
  });
}

describe('createBridgeRequestHandler', () => {
  it('rejects requests without a valid series token', async () => {
    const handler = createHandler();

    await expect(call(handler, { path: '/health' })).resolves.toMatchObject({
      status: 401,
      body: { error: { code: 'UNAUTHORIZED' } }
    });
    await expect(
      call(handler, { path: '/health', token: 'wrong', tokenHeader: AT_SERIES_TOKEN_HEADER })
    ).resolves.toMatchObject({
      status: 401,
      body: { error: { code: 'UNAUTHORIZED' } }
    });
  });

  it('accepts legacy x-at-jumpserver-terminal-token during migration', async () => {
    const handler = createHandler();

    await expect(
      call(handler, {
        path: '/health',
        token: 'secret',
        tokenHeader: BRIDGE_TOKEN_HEADER
      })
    ).resolves.toMatchObject({
      status: 200,
      body: { ok: true, protocolVersion: 1 }
    });
  });

  it('returns rich health shape with protocolVersion and pluginId', async () => {
    const handler = createHandler({
      service: {
        getTerminalContext: async () => ({
          connectedTerminals: [{ terminalId: 't1' }, { terminalId: 't2' }],
          knownTerminals: []
        })
      }
    });

    await expect(
      call(handler, { path: '/health', token: 'secret', tokenHeader: AT_SERIES_TOKEN_HEADER })
    ).resolves.toEqual({
      status: 200,
      body: {
        ok: true,
        protocolVersion: 1,
        bridgeId: 'bridge-1',
        pluginId: AT_JUMPSERVER_PLUGIN_ID,
        pluginDisplayName: 'AT JumpServer Terminal',
        pluginVersion: '0.3.0',
        hostApp: 'cursor',
        pid: process.pid,
        updatedAt: expect.any(Number),
        connectedTargets: 2,
        toolCount: AT_JUMPSERVER_TOOL_CATALOG.length,
        targets: [
          { id: 't1', name: 't1', kind: 'ssh', state: 'connected' },
          { id: 't2', name: 't2', kind: 'ssh', state: 'connected' }
        ]
      }
    });
  });

  it('reports rich mysql/ssh targets with active flag in /health', async () => {
    const handler = createHandler({
      service: {
        getTerminalContext: async () => ({
          activeTerminal: {
            terminalId: 'term-ro',
            assetId: 'asset-ro',
            assetName: 'PROD-mysql-从',
            address: 'prod-mysql.cluster-ro.rds.amazonaws.com',
            connectionKind: 'mysql',
            connected: true
          },
          connectedTerminals: [
            {
              terminalId: 'term-ro',
              assetId: 'asset-ro',
              assetName: 'PROD-mysql-从',
              address: 'prod-mysql.cluster-ro.rds.amazonaws.com',
              connectionKind: 'mysql',
              connected: true
            }
          ],
          knownTerminals: []
        })
      }
    });

    const response = await call(handler, {
      path: '/health',
      token: 'secret',
      tokenHeader: AT_SERIES_TOKEN_HEADER
    });
    expect(response.status).toBe(200);
    expect((response.body as { targets: unknown }).targets).toEqual([
      {
        id: 'term-ro',
        name: 'PROD-mysql-从',
        kind: 'mysql',
        state: 'connected',
        endpoint: 'prod-mysql.cluster-ro.rds.amazonaws.com',
        active: true,
        meta: { assetId: 'asset-ro' }
      }
    ]);
  });

  it('lists tools with risk fields', async () => {
    const handler = createHandler();

    const response = await call(handler, {
      path: '/tools',
      token: 'secret',
      tokenHeader: AT_SERIES_TOKEN_HEADER
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ protocolVersion: 1 });
    const tools = (response.body as { tools: Array<{ name: string; risk: string }> }).tools;
    expect(tools).toEqual(AT_JUMPSERVER_TOOL_CATALOG);
    expect(tools.every((tool) => typeof tool.risk === 'string')).toBe(true);
    expect(tools.find((tool) => tool.name === 'jumpserver_list_assets')?.risk).toBe('read');
    expect(tools.find((tool) => tool.name === 'jumpserver_run_terminal_command')?.risk).toBe('exec');
  });

  it('serves /tools from the pre-serialized constant with identical content', async () => {
    const handler = createHandler();

    const response = await call(handler, {
      path: '/tools',
      token: 'secret',
      tokenHeader: AT_SERIES_TOKEN_HEADER
    });

    expect(response.serializedBody).toBe(TOOLS_RESPONSE_JSON);
    expect(JSON.parse(response.serializedBody!)).toEqual(response.body);
  });

  it('ends the HTTP response with the pre-serialized /tools constant', async () => {
    const listener = createBridgeNodeListener({
      token: 'secret',
      bridgeId: 'bridge-1',
      hostApp: 'cursor',
      pluginVersion: '0.3.0',
      service: {
        getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] })
      } as never
    });
    const request: BridgeNodeRequest = {
      method: 'GET',
      url: '/tools',
      headers: { [AT_SERIES_TOKEN_HEADER]: 'secret' },
      async *[Symbol.asyncIterator]() {}
    };
    let ended: string | undefined;
    const response: BridgeNodeResponse = {
      statusCode: 0,
      setHeader: () => undefined,
      end: (chunk?: string) => {
        ended = chunk;
      }
    };

    listener(request, response);
    await vi.waitFor(() => expect(response.statusCode).toBe(200));

    expect(ended).toBe(TOOLS_RESPONSE_JSON);
    expect(JSON.parse(ended!)).toMatchObject({ protocolVersion: 1 });
  });

  it('invokes jumpserver_list_assets through POST /invoke', async () => {
    const service = {
      listAssets: vi.fn(async () => ({
        assets: [{ id: 'asset-1', name: 'Production', host: '10.0.0.1' }]
      })),
      getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] })
    };
    const handler = createHandler({ service });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        tokenHeader: AT_SERIES_TOKEN_HEADER,
        body: { name: 'jumpserver_list_assets', arguments: {} }
      })
    ).resolves.toEqual({
      status: 200,
      body: {
        ok: true,
        name: 'jumpserver_list_assets',
        result: {
          assets: [{ id: 'asset-1', name: 'Production', host: '10.0.0.1' }]
        }
      }
    });
    expect(service.listAssets).toHaveBeenCalledOnce();
  });

  it('forwards bastionId on jumpserver_list_assets invoke', async () => {
    const service = {
      listAssets: vi.fn(async () => ({ assets: [] })),
      getTerminalContext: async () => ({ connectedTerminals: [], knownTerminals: [] })
    };
    const handler = createHandler({ service });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        tokenHeader: AT_SERIES_TOKEN_HEADER,
        body: { name: 'jumpserver_list_assets', arguments: { bastionId: 'b2' } }
      })
    ).resolves.toMatchObject({
      status: 200,
      body: { ok: true, name: 'jumpserver_list_assets' }
    });
    expect(service.listAssets).toHaveBeenCalledWith({ bastionId: 'b2' });
  });

  it('invokes jumpserver_redis_execute_command through POST /invoke', async () => {
    const redisExecuteCommand = vi.fn(async () => ({
      stdout: 'PONG',
      stderr: '',
      exitCode: 0,
      truncated: false,
      timedOut: false
    }));
    const handler = createHandler({ service: { redisExecuteCommand } });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        tokenHeader: AT_SERIES_TOKEN_HEADER,
        body: {
          name: 'jumpserver_redis_execute_command',
          arguments: { command: 'PING', timeoutMs: 5000 }
        }
      })
    ).resolves.toEqual({
      status: 200,
      body: {
        ok: true,
        name: 'jumpserver_redis_execute_command',
        result: {
          stdout: 'PONG',
          stderr: '',
          exitCode: 0,
          truncated: false,
          timedOut: false
        }
      }
    });
    expect(redisExecuteCommand).toHaveBeenCalledWith({ command: 'PING', timeoutMs: 5000 });
  });

  it('rejects deleted MySQL list/send tools', async () => {
    const handler = createHandler();

    for (const name of ['jumpserver_mysql_get_context', 'jumpserver_mysql_send_input'] as const) {
      await expect(
        call(handler, {
          method: 'POST',
          path: '/invoke',
          token: 'secret',
          body: { name, arguments: {} }
        })
      ).resolves.toMatchObject({
        status: 404,
        body: { error: { code: 'NOT_FOUND' } }
      });
    }
  });

  it('returns 422 VALIDATION_ERROR when invoke args fail schema validation', async () => {
    const handler = createHandler({
      service: {
        sftpStatPath: vi.fn()
      }
    });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'jumpserver_sftp_stat_path', arguments: { path: 123 } }
      })
    ).resolves.toMatchObject({
      status: 422,
      body: { error: { code: 'VALIDATION_ERROR', message: expect.stringMatching(/path|invalid|expected/i) } }
    });
  });

  it('returns USER_CANCELLED when user cancels confirmation', async () => {
    const handler = createHandler({
      service: {
        runTerminalCommand: async () => {
          throw new Error('Terminal command was cancelled.');
        }
      }
    });

    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: {
          name: 'jumpserver_run_terminal_command',
          arguments: { command: 'pwd' }
        }
      })
    ).resolves.toMatchObject({
      status: 499,
      body: { error: { code: 'USER_CANCELLED', message: 'Terminal command was cancelled.' } }
    });
  });

  it('returns 404 NOT_FOUND for unknown tools', async () => {
    const handler = createHandler();
    await expect(
      call(handler, {
        method: 'POST',
        path: '/invoke',
        token: 'secret',
        body: { name: 'does_not_exist', arguments: {} }
      })
    ).resolves.toMatchObject({
      status: 404,
      body: { error: { code: 'NOT_FOUND' } }
    });
  });

  it('returns BAD_REQUEST for invalid JSON body on /invoke', async () => {
    const handler = createHandler();

    await expect(
      handler({
        method: 'POST',
        path: '/invoke',
        headers: { [AT_SERIES_TOKEN_HEADER]: 'secret' },
        body: '{not-json'
      })
    ).resolves.toMatchObject({
      status: 400,
      body: { error: { code: 'BAD_REQUEST', message: 'Invalid JSON body.' } }
    });
  });

  it('returns METHOD_NOT_ALLOWED for unsupported HTTP methods', async () => {
    const handler = createHandler();

    await expect(
      call(handler, {
        path: '/health',
        method: 'DELETE',
        token: 'secret',
        tokenHeader: AT_SERIES_TOKEN_HEADER
      })
    ).resolves.toMatchObject({
      status: 405,
      body: { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' } }
    });
  });
});

describe('readLimitedBody', () => {
  it('rejects bodies larger than BRIDGE_MAX_BODY_BYTES', async () => {
    const big = 'x'.repeat(BRIDGE_MAX_BODY_BYTES + 1);
    const result = await readLimitedBody([Buffer.from(big)], BRIDGE_MAX_BODY_BYTES);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(413);
    }
  });

  it('accepts bodies within the limit', async () => {
    const result = await readLimitedBody([Buffer.from('{"ok":true}')], BRIDGE_MAX_BODY_BYTES);
    expect(result).toEqual({ ok: true, body: '{"ok":true}' });
  });
});
